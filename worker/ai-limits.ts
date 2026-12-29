import { DurableObject, WorkerEntrypoint } from 'cloudflare:workers';
import { CallBook } from '../src/cloudflare/call-book.ts';
import type { Env } from './index.ts';

const NAME = 'all';
/** Inside a container only: an address set aside for documentation, so it can never be a real server. */
export const LIMITS_ADDRESS = '192.0.2.1:80';

/**
 * Counts the AI calls of all containers together, because Cloudflare's limits are per account.
 * The count is kept in memory. If this object restarts, a minute may get too many calls;
 * Cloudflare then refuses some, and they are tried again later.
 */
export class AiLimits extends DurableObject<Env> {
  private readonly book: CallBook;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.book = new CallBook({ paidModelCalls: Number(env.PAID_MODEL_CALLS) || undefined });
  }

  /** How long this call has to wait, in milliseconds. */
  turn(model: string): number {
    const now = Date.now();
    return this.book.reserve(model, now) - now;
  }

  pause(model: string, ms: number): void {
    this.book.pause(model, Date.now() + ms);
  }
}

/** What answers when a container calls LIMITS_ADDRESS. Nothing outside a container can reach it. */
export class LimitsDoor extends WorkerEntrypoint<Env> {
  override async fetch(request: Request): Promise<Response> {
    const { model, pauseMs } = await request.json<{ model?: unknown; pauseMs?: unknown }>();
    if (typeof model !== 'string') return Response.json({ error: 'bad_request' }, { status: 400 });
    const limits = this.env.AI_LIMITS.getByName(NAME);
    if (typeof pauseMs === 'number') {
      await limits.pause(model, pauseMs);
      return Response.json({ waitMs: 0 });
    }
    return Response.json({ waitMs: await limits.turn(model) });
  }
}
