import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import { Injectable, Logger } from '@nestjs/common';
import { QuotaExhaustedError } from '../cloudflare/errors';
import { unreadableReason } from '../pdf/pdf';
import { USD_PER_NEURON } from './prices';
import type { CallRecord, JobRecord, UsageRecord } from './record';

/** Enough for hours of work; only reached if nobody collects, as in a local run. */
const MAX_KEPT = 20_000;

interface Tokens { calls: number; tokensIn: number; tokensOut: number; neurons: number }

export interface UsageReport {
  /** Finds the same job in the stored records. */
  job: string;
  seconds: number;
  /** Waiting for a free place before the work began. */
  waitSeconds: number;
  neurons: number;
  /** The AI calls only. `npm run usage` adds the container. */
  usd: number;
  models: (Tokens & { model: string; tasks: string[] })[];
  /** `shared`: part of a call about several pages, divided equally among them, so an estimate. */
  pages: { page: number; neurons: number; models: { model: string; task: string; tokensIn: number; tokensOut: number; neurons: number; shared?: true }[] }[];
}

interface Job { calls: Omit<CallRecord, 'n' | 'job' | 'app' | 'route'>[]; asked: number; started?: number }
interface Scope { job: Job; task: string; pages: number[] }

// Follows each job through its awaits, so jobs that overlap never mix their numbers.
const scope = new AsyncLocalStorage<Scope>();

/** Says what the AI calls inside `work` are for, and which pages they are about. */
export function forTask<T>(task: string, pages: number[], work: () => Promise<T>): Promise<T> {
  const outer = scope.getStore();
  return outer ? scope.run({ job: outer.job, task, pages }, work) : work();
}

export const pagesOf = ([first, last]: [number, number]): number[] => Array.from({ length: last - first + 1 }, (_, i) => first + i);

/** The job has its place: what came before was waiting. */
export function workStarted(): void {
  const job = scope.getStore()?.job;
  if (job) job.started ??= Date.now();
}

/** Called for every AI call. Outside a job it does nothing. */
export function recordCall(call: Pick<CallRecord, 'model' | 'result' | 'neurons' | 'tokensIn' | 'tokensOut' | 'ms' | 'waitMs' | 'retries'>): void {
  const now = scope.getStore();
  now?.job.calls.push({ kind: 'call', at: Date.now(), task: now.task, pages: now.pages, ...call });
}

/** Measures jobs, and keeps the records until the Worker collects them. */
@Injectable()
export class UsageLog {
  private readonly log = new Logger(UsageLog.name);
  private kept: UsageRecord[] = [];

  /** Runs one job. It is recorded even if it fails, because its calls were paid for. */
  async track<T>({ app, route, pageCount, id = randomUUID(), waitedMs = 0 }: { app: string; route: string; pageCount?: (result: T) => number; id?: string; waitedMs?: number }, work: () => Promise<T>): Promise<{ result: T; usage: UsageReport }> {
    const job: Job = { calls: [], asked: Date.now() - waitedMs };
    const finish = (outcome: string, pages: number): UsageReport => {
      const at = Date.now();
      const started = job.started ?? (outcome === 'ok' ? job.asked : at);
      const common = { job: id, app, route };
      const record: JobRecord = {
        kind: 'job', ...common, at, result: outcome, pageCount: pages,
        ms: at - started, waitMs: started - job.asked,
      };
      this.keep([...job.calls.map((c, i) => ({ ...c, ...common, n: i + 1 })), record]);
      return report(id, job.calls, record);
    };
    try {
      const result = await scope.run({ job, task: 'other', pages: [] }, work);
      return { result, usage: finish('ok', pageCount?.(result) ?? 0) };
    } catch (err) {
      finish(err instanceof QuotaExhaustedError ? 'quota' : unreadableReason(err) ? 'unreadable' : 'failed', 0);
      throw err;
    }
  }

  /** Hands over the oldest records and forgets them. */
  collect(max: number): { records: UsageRecord[]; more: boolean } {
    const records = this.kept.splice(0, max);
    return { records, more: this.kept.length > 0 };
  }

  private keep(records: UsageRecord[]): void {
    this.kept.push(...records);
    const over = this.kept.length - MAX_KEPT;
    if (over <= 0) return;
    this.kept.splice(0, over);
    this.log.warn(`nobody collects the usage records: dropped the oldest ${over}`);
  }
}

function sum(calls: Pick<CallRecord, 'tokensIn' | 'tokensOut' | 'neurons'>[]): Tokens {
  const add = (key: 'tokensIn' | 'tokensOut' | 'neurons') => calls.reduce((n, c) => n + c[key], 0);
  return { calls: calls.length, tokensIn: add('tokensIn'), tokensOut: add('tokensOut'), neurons: add('neurons') };
}

const tenth = (n: number) => Math.round(n * 10) / 10;

function report(job: string, calls: Job['calls'], record: JobRecord): UsageReport {
  const { neurons } = sum(calls);
  const pages = new Map<number, UsageReport['pages'][number]>();
  for (const c of calls) {
    for (const page of c.pages) {
      const n = c.pages.length;
      const entry = pages.get(page) ?? { page, neurons: 0, models: [] };
      entry.neurons += c.neurons / n;
      entry.models.push({
        model: c.model, task: c.task, tokensIn: Math.round(c.tokensIn / n), tokensOut: Math.round(c.tokensOut / n), neurons: tenth(c.neurons / n),
        ...(n > 1 ? { shared: true as const } : {}),
      });
      pages.set(page, entry);
    }
  }
  return {
    job,
    seconds: tenth(record.ms / 1000),
    waitSeconds: tenth(record.waitMs / 1000),
    neurons: tenth(neurons),
    usd: Number((neurons * USD_PER_NEURON).toFixed(5)),
    models: [...new Set(calls.map((c) => c.model))].map((model) => {
      const own = calls.filter((c) => c.model === model);
      const total = sum(own);
      return { model, tasks: [...new Set(own.map((c) => c.task))], ...total, neurons: tenth(total.neurons) };
    }),
    pages: [...pages.values()].sort((a, b) => a.page - b.page).map((p) => ({ ...p, neurons: tenth(p.neurons) })),
  };
}
