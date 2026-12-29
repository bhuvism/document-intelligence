import { DurableObject } from 'cloudflare:workers';
import { FULL, type Needs } from '../src/pipeline/needs.ts';
import type { Env } from './index.ts';
import { hostCount, hostName } from './instance.ts';
import { fileKey, resultKey } from './job-api.ts';
import { JobStore, type Job, type JobState, type NewJob } from './job-store.ts';

/** While there is work, the board looks at its list this often, whatever else happens. */
const CHECK_MS = 30_000;
const DELETE_AT_ONCE = 100;

/**
 * Hands the jobs to the containers and keeps their results. The list lives in this object's
 * database and the files in R2, so a lost connection, a crashed container or a new version
 * loses no job. What was in progress is done again, and its AI calls are paid for again.
 */
export class JobBoard extends DurableObject<Env> {
  private readonly store: JobStore;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.store = new JobStore(ctx.storage.sql as unknown as ConstructorParameters<typeof JobStore>[0]);
    this.store.recover(Date.now()); // this object has just started, so nobody is working on anything
  }

  async add(job: NewJob): Promise<{ id: string; state: JobState }> {
    const added = this.store.add(job, Date.now());
    await this.handOut();
    return added;
  }

  async find(id: string, app: string): Promise<Pick<Job, 'state' | 'error'> | null> {
    const job = this.store.find(id, app);
    return job && { state: job.state, error: job.error };
  }

  /** A job in progress is finished, but its result is thrown away. */
  async remove(id: string, app: string): Promise<boolean> {
    if (!this.store.find(id, app)) return false;
    await this.env.JOB_FILES.delete([fileKey(id), resultKey(id)]);
    this.store.delete(id);
    return true;
  }

  override async alarm(): Promise<void> {
    try {
      const old = this.store.expired(Date.now(), DELETE_AT_ONCE);
      if (old.length > 0) {
        await this.env.JOB_FILES.delete(old.flatMap((id) => [fileKey(id), resultKey(id)]));
        for (const id of old) this.store.delete(id);
      }
    } catch (err) {
      console.error(`old jobs not deleted: ${(err as Error).message}`); // next time
    }
    await this.handOut();
  }

  private async handOut(): Promise<void> {
    const places = Number(this.env.FILES_AT_ONCE) || 4;
    const hosts = hostCount(this.env.CONTAINERS);
    for (let job; (job = this.store.claim(places, hosts, Date.now())); ) this.ctx.waitUntil(this.work(job));
    const next = this.store.nextCheck(Date.now(), CHECK_MS);
    if (next !== null) await this.ctx.storage.setAlarm(next);
  }

  private async work(job: Job): Promise<void> {
    try {
      const error = await this.analyze(job);
      if (error === 'unavailable') this.again(job, error);
      else if (!this.store.end(job.id, error, Date.now())) await this.env.JOB_FILES.delete(resultKey(job.id)); // deleted meanwhile
      else if (error) console.error(`job ${job.id} failed: ${error}`);
    } catch (err) {
      this.again(job, (err as Error).message);
    }
    if (this.store.find(job.id, job.app)?.state !== 'waiting') {
      await this.env.JOB_FILES.delete(fileKey(job.id)).catch((err: Error) => console.error(`file of job ${job.id} not deleted: ${err.message}`));
    }
    await this.handOut();
  }

  private again(job: Job, why: string): void {
    console.error(`job ${job.id}, try ${job.attempts} interrupted on ${hostName(job.host!)} (${why}): ${this.store.interrupted(job, Date.now())}`);
  }

  /** Null once the result is stored, or else a code that says why there is none. */
  private async analyze(job: Job): Promise<string | null> {
    const body = job.source ?? (await this.env.JOB_FILES.get(fileKey(job.id)))?.body;
    if (!body) return 'not_found';
    const { explain, extract } = job.needs ? (JSON.parse(job.needs) as Needs) : FULL;
    const res = await this.env.CONSUMER.getByName(hostName(job.host!)).fetch(`https://container${job.source ? '/analyze/object' : '/analyze'}`, {
      method: 'POST',
      headers: { 'X-App': job.app, 'X-Job': job.id, 'X-Waited-Ms': String(Date.now() - job.created_at), 'X-Explain': explain, 'X-Extract': extract },
      body,
    });
    if (!res.ok) return (await res.json<{ error?: string }>().catch(() => ({ error: undefined }))).error ?? 'failed';
    await this.env.JOB_FILES.put(resultKey(job.id), await res.arrayBuffer());
    return null;
  }
}
