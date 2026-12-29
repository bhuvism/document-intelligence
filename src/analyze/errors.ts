import { HttpException, type Logger } from '@nestjs/common';
import { QuotaExhaustedError } from '../cloudflare/workers-ai.client';
import { unreadableReason } from '../pdf/pdf';

/** Runs the work; an error becomes a code, not a message: the caller decides what its users are told. */
export async function orCode<T>(log: Logger, work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (err) {
    const { name, message } = err as Error;
    const reason = unreadableReason(err);
    if (reason) throw new HttpException({ error: reason }, 422);
    if (err instanceof QuotaExhaustedError) throw new HttpException({ error: 'quota' }, 429);
    if (name === 'NoSuchKey') throw new HttpException({ error: 'not_found' }, 404);
    log.error(`analysis failed: ${name}: ${message}`);
    throw new HttpException({ error: name === 'AccessDenied' ? 'storage_access_denied' : 'failed' }, 500);
  }
}

/** Who is calling, as our Worker says: it takes the name from the service binding, never from the request. */
export const appFrom = (header?: string): string => (header && /^[\w.-]{1,64}$/.test(header) ? header : 'unknown');

/** The job this work belongs to and how long it has waited, also told by our Worker. Without a job, work gets an id of its own. */
export function jobFrom(id?: string, waitedMs?: string): { id?: string; waitedMs?: number } {
  if (!id || !/^[0-9a-f-]{36}$/.test(id)) return {};
  const waited = Number(waitedMs);
  return { id, waitedMs: Number.isFinite(waited) && waited > 0 ? waited : 0 };
}
