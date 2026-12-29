import { CallBook, type BookOptions } from './call-book';

const ANSWER_MS = 5_000;

interface Options extends BookOptions {
  /** Where the Worker counts the calls of all containers. Without it, this process counts its own. */
  url?: string;
  onError?: (message: string) => void;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

/** Makes calls wait for their turn, so a busy moment costs time and not results. */
export class RateLimit {
  private readonly book: CallBook;
  private readonly now: () => number;
  private readonly sleep: (ms: number) => Promise<void>;
  /** A refusal seen here also holds back the calls that already have a time. */
  private readonly notBefore = new Map<string, number>();

  constructor(private readonly options: Options = {}) {
    // The own count is only for when the shared one does not answer: then a fair share is safe.
    this.book = new CallBook(options);
    this.now = options.now ?? Date.now;
    this.sleep = options.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
  }

  /** Resolves when one more call to this model is allowed. */
  async turn(model: string): Promise<void> {
    let wait = (await this.ask({ model })) ?? this.book.reserve(model, this.now()) - this.now();
    while (wait > 0) {
      await this.sleep(wait);
      wait = (this.notBefore.get(model) ?? 0) - this.now();
    }
  }

  /** Cloudflare refused a call to this model: nobody calls it for a while. */
  pause(model: string, ms: number): void {
    const until = this.now() + ms;
    this.notBefore.set(model, Math.max(this.notBefore.get(model) ?? 0, until));
    this.book.pause(model, until);
    void this.ask({ model, pauseMs: ms });
  }

  /** The time to wait in milliseconds, or null without an answer. */
  private async ask(body: { model: string; pauseMs?: number }): Promise<number | null> {
    if (!this.options.url) return null;
    try {
      const res = await fetch(this.options.url, { method: 'POST', body: JSON.stringify(body), signal: AbortSignal.timeout(ANSWER_MS) });
      const { waitMs } = (await res.json()) as { waitMs?: unknown };
      if (!res.ok || typeof waitMs !== 'number') throw new Error(`HTTP ${res.status}`);
      return waitMs;
    } catch (err) {
      this.options.onError?.(`shared call count not reached, using a share of the limit: ${(err as Error).message}`);
      return null;
    }
  }
}
