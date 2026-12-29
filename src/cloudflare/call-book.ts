const MINUTE = 60_000;

/**
 * Calls a minute that Workers AI allows this account, less a tenth for local tests:
 * https://developers.cloudflare.com/workers-ai/platform/limits/
 */
const CALLS_PER_MINUTE: Record<string, number> = {
  // clef-2 and clairic may share their 500, so together they stay below it.
  '@cf/cloudflare/clef-2': 300,
  '@cf/cloudflare/clairic': 150,
  '@cf/mistralai/mistral-small-3.1-24b-instruct': 270,
};
/** Each model that needs Workers Paid, such as DeepSeek and GLM: 20 a minute. */
const PAID_MODEL_CALLS = 18;

export interface BookOptions {
  /** Another number for the models that need Workers Paid, once Cloudflare allows more. */
  paidModelCalls?: number;
  /** The part of every limit that may be used, such as 0.5 for one of two containers. */
  share?: number;
}

/**
 * Gives every AI call a time at which it may start, so that no minute has more calls to a
 * model than allowed. Used by the Worker for all containers together (worker/ai-limits.ts),
 * and by a container on its own where there is no Worker.
 */
export class CallBook {
  private readonly models: Map<string, { starts: number[]; notBefore: number }> = new Map();

  private readonly options: BookOptions;

  constructor(options: BookOptions = {}) {
    this.options = options;
  }

  /** Books the next free moment for this model, now or later. */
  reserve(model: string, now: number): number {
    const m = this.of(model);
    const limit = this.limitOf(model);
    const free = m.starts.length < limit ? now : m.starts[m.starts.length - limit]! + MINUTE;
    const start = Math.max(now, free, m.notBefore);
    m.starts.push(start);
    if (m.starts.length > limit) m.starts.shift(); // older ones no longer matter
    return start;
  }

  /** Cloudflare refused a call to this model: nothing more is booked before this time. */
  pause(model: string, until: number): void {
    const m = this.of(model);
    m.notBefore = Math.max(m.notBefore, until);
  }

  private limitOf(model: string): number {
    const { paidModelCalls = PAID_MODEL_CALLS, share = 1 } = this.options;
    return Math.max(1, Math.floor((CALLS_PER_MINUTE[model] ?? paidModelCalls) * share));
  }

  private of(model: string) {
    let m = this.models.get(model);
    if (!m) this.models.set(model, (m = { starts: [], notBefore: 0 }));
    return m;
  }
}
