import { Inject, Injectable, Logger } from '@nestjs/common';
import { APP_CONFIG, type AppConfig } from '../config/config';

/** The daily free neuron allocation is used up; retrying before 00:00 UTC is pointless. */
export class QuotaExhaustedError extends Error {}

const MAX_ATTEMPTS = 3;
const TIMEOUT_MS = 120_000;

@Injectable()
export class WorkersAiClient {
  private readonly log = new Logger(WorkersAiClient.name);

  constructor(@Inject(APP_CONFIG) private readonly config: AppConfig) {}

  async run<T>(model: string, input: Record<string, unknown>): Promise<T> {
    const url = `https://api.cloudflare.com/client/v4/accounts/${this.config.CLOUDFLARE_ACCOUNT_ID}/ai/run/${model}`;
    for (let attempt = 1; ; attempt++) {
      let status = 0;
      let detail: string;
      try {
        const res = await fetch(url, {
          method: 'POST',
          headers: { Authorization: `Bearer ${this.config.CLOUDFLARE_API_TOKEN}`, 'Content-Type': 'application/json' },
          body: JSON.stringify(input),
          signal: AbortSignal.timeout(TIMEOUT_MS),
        });
        status = res.status;
        const body = (await res.json().catch(() => undefined)) as
          | { success?: boolean; result?: T; errors?: { code?: number; message?: string }[] }
          | undefined;
        if (res.ok && body?.success !== false && body?.result !== undefined) return body.result;
        detail = body?.errors?.map((e) => `${e.code}: ${e.message}`).join('; ') || res.statusText;
      } catch (err) {
        detail = (err as Error).message;
      }
      if (status === 429 && /neurons|daily free allocation/i.test(detail)) {
        throw new QuotaExhaustedError(detail);
      }
      const retryable = status === 0 || status === 408 || status === 429 || status >= 500;
      if (!retryable || attempt >= MAX_ATTEMPTS) {
        throw new Error(`Workers AI ${model} failed (HTTP ${status || 'no response'}): ${detail}`);
      }
      this.log.warn(`${model} attempt ${attempt} failed (HTTP ${status}), retrying`);
      await new Promise((r) => setTimeout(r, 1000 * 2 ** (attempt - 1)));
    }
  }
}
