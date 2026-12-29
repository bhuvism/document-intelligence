import { Inject, Injectable, Logger } from '@nestjs/common';
import { APP_CONFIG, type AppConfig } from '../config/config';
import { neuronsFor } from '../usage/prices';
import { recordCall } from '../usage/usage';
import { QuotaExhaustedError } from './errors';
import { RateLimit } from './rate-limit';

export { QuotaExhaustedError };

/** Every model reports what it read; those that write also report how much. */
interface Usage { input_tokens?: number; prompt_tokens?: number; completion_tokens?: number }

const MAX_ATTEMPTS = 3;
/** Being told to slow down is no fault of the request, so it gets more tries, further apart. */
const MAX_ATTEMPTS_WHEN_BUSY = 5;
const BUSY_PAUSE_MS = 15_000;
const MAX_PAUSE_MS = 60_000;
const TIMEOUT_MS = 120_000;

@Injectable()
export class WorkersAiClient {
  private readonly log = new Logger(WorkersAiClient.name);

  private readonly limit: RateLimit;

  constructor(@Inject(APP_CONFIG) protected readonly config: AppConfig) {
    this.limit = new RateLimit({
      url: config.AI_LIMITS_URL, paidModelCalls: config.PAID_MODEL_CALLS, share: 1 / (config.CONTAINERS || 1),
      onError: (message) => this.log.warn(message),
    });
  }

  async run<T>(model: string, input: Record<string, unknown>): Promise<T> {
    const request = JSON.stringify(input);
    const recordedModel = this.recordedAs(model);
    const asked = Date.now();
    let waitMs = 0;
    const record = (result: string, attempt: number, usage: Usage = {}) => {
      const tokensIn = usage.input_tokens ?? usage.prompt_tokens ?? 0;
      const tokensOut = usage.completion_tokens ?? 0;
      recordCall({ model: recordedModel, result, tokensIn, tokensOut, neurons: neuronsFor(recordedModel, tokensIn, tokensOut), waitMs, ms: Date.now() - asked - waitMs, retries: attempt - 1 });
    };
    for (let attempt = 1; ; attempt++) {
      let status = 0;
      let detail: string;
      let retryAfter = 0;
      const queued = Date.now();
      await this.limit.turn(model);
      waitMs += Date.now() - queued;
      try {
        const res = await this.send(model, request);
        status = res.status;
        retryAfter = Number(res.headers.get('retry-after')) * 1000 || 0;
        const body = (await res.json().catch(() => undefined)) as
          | { success?: boolean; result?: T; errors?: { code?: number; message?: string }[] }
          | undefined;
        if (res.ok && body?.success !== false && body?.result !== undefined) {
          record('ok', attempt, (body.result as { usage?: Usage } | null)?.usage);
          return body.result;
        }
        detail = body?.errors?.map((e) => `${e.code}: ${e.message}`).join('; ') || res.statusText;
      } catch (err) {
        detail = (err as Error).message;
      }
      if (status === 429 && /neurons|daily free allocation/i.test(detail)) {
        record('quota', attempt);
        throw new QuotaExhaustedError(detail);
      }
      const retryable = status === 0 || status === 408 || status === 429 || status >= 500;
      if (!retryable || attempt >= (status === 429 ? MAX_ATTEMPTS_WHEN_BUSY : MAX_ATTEMPTS)) {
        record('failed', attempt);
        throw new Error(`Workers AI ${model} failed (HTTP ${status || 'no response'}): ${detail}`);
      }
      this.log.warn(`${model} attempt ${attempt} failed (HTTP ${status}), retrying`);
      if (status === 429) this.limit.pause(model, Math.min(retryAfter || BUSY_PAUSE_MS, MAX_PAUSE_MS)); // turn() then waits
      else await new Promise((r) => setTimeout(r, 1000 * 2 ** (attempt - 1)));
    }
  }

  protected recordedAs(model: string): string {
    return model;
  }

  protected send(model: string, body: string): Promise<Response> {
    return fetch(`https://api.cloudflare.com/client/v4/accounts/${this.config.CLOUDFLARE_ACCOUNT_ID}/ai/run/${model}`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${this.config.CLOUDFLARE_API_TOKEN}`, 'Content-Type': 'application/json' },
      body,
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  }
}
