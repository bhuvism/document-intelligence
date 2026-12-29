/**
 * Runs the containers of this service, each only while there is work. A cron trigger
 * checks the queue every minute: it starts the first container when messages are
 * waiting, and stops each one after five quiet minutes. Other Workers in this account
 * can also send a file, or name one in R2, through the Analyzer entrypoint: as a job
 * with an ID (job-api.ts, job-board.ts), or over one connection that stays open.
 */
import { DurableObject, WorkerEntrypoint } from 'cloudflare:workers';
import { parseNeeds } from '../src/pipeline/needs.ts';
import type { UsageRecord } from '../src/usage/record.ts';
import { AiLimits, LIMITS_ADDRESS, LimitsDoor } from './ai-limits.ts';
import { FIRST_HOST, hostCount, hostName, INSTANCE } from './instance.ts';
import { jobApi } from './job-api.ts';
import { JobBoard } from './job-board.ts';
import { decide, queueDepth } from './queue-gate.ts';
import { deleteOldUsage, saveUsage } from './usage-store.ts';

export { AiLimits, JobBoard, LimitsDoor };

const PORT = 8090;
const BOARD_NAME = 'board';
const SIGTERM = 15;
/** Batches of 200 usage records a minute at most; the rest waits for the next minute. */
const USAGE_BATCHES = 10;
const DAY_MS = 24 * 60 * 60 * 1000;
const START_TIMEOUT_MS = 2 * 60 * 1000;
const ANALYZE_TIMEOUT_MS = 12 * 60 * 1000; // within the 15 minutes a queue consumer may run
const INACTIVITY_MS = 6 * 60 * 60 * 1000; // the platform maximum; renewed by every cron run
/** An extra container that cron no longer visits, because CONTAINERS was lowered, stops by itself. */
const EXTRA_INACTIVITY_MS = 10 * 60 * 1000;

/** What other Workers may call, and the body each one takes. */
const ANALYZE_ROUTES: Record<string, string | undefined> = {
  '/analyze': 'application/octet-stream', // the file itself
  '/analyze/read': 'application/octet-stream', // the file itself; only copies out its pages
  '/analyze/object': 'application/json', // { bucket, key } of a file in R2
  '/claims/match': 'application/json', // bill lines and agreed items; no names, no amounts
  '/claims/fields': 'application/json', // printed amounts with their labels
};

/** Worker vars and secrets handed to the container as environment variables. */
const FORWARDED = [
  'CLOUDFLARE_ACCOUNT_ID', 'CLOUDFLARE_API_TOKEN',
  'R2_ACCOUNT_ID', 'R2_ACCESS_KEY_ID', 'R2_SECRET_ACCESS_KEY', 'R2_BUCKET',
  'AWS_REGION', 'AWS_ACCESS_KEY_ID', 'AWS_SECRET_ACCESS_KEY', 'SQS_QUEUE_URL',
  'MONGO_URI', 'MONGO_DB_NAME',
  'ATTACHMENT_STORE', 'RENDER_SCALE', 'MIN_CONFIDENCE', 'NEW_DOCUMENT_THRESHOLD', 'MAX_PAGES', 'FILES_AT_ONCE', 'CONTAINERS', 'PAID_MODEL_CALLS', 'EXTRACT', 'COMPARE', 'INSIGHTS', 'MATCH_MODEL', 'CLAIM_MODEL', 'ANALYZE_BUCKETS', 'FAKE_AI',
] as const;

const REQUIRED = ['CLOUDFLARE_ACCOUNT_ID', 'CLOUDFLARE_API_TOKEN', 'MONGO_URI'] as const;
const REQUIRED_FOR_QUEUE = [
  'R2_ACCOUNT_ID', 'R2_ACCESS_KEY_ID', 'R2_SECRET_ACCESS_KEY', 'AWS_ACCESS_KEY_ID', 'AWS_SECRET_ACCESS_KEY', 'SQS_QUEUE_URL',
] as const;

export type Env = { CONSUMER: DurableObjectNamespace<ConsumerHost>; JOBS: DurableObjectNamespace<JobBoard>; AI_LIMITS: DurableObjectNamespace<AiLimits>; JOB_FILES: R2Bucket; USAGE_DB: D1Database; QUEUE_ENABLED?: string } & Partial<Record<(typeof FORWARDED)[number], string>>;

export class ConsumerHost extends DurableObject<Env> {
  private watching = false;
  private stopping = false;
  private starting?: Promise<void>;
  private analyzing = 0;
  private unsaved: UsageRecord[] = [];

  private get isFirst(): boolean {
    return this.ctx.id.name === FIRST_HOST;
  }

  /** Off in the test copy (wrangler.test.jsonc), so that it never takes a real email. */
  private get readsQueue(): boolean {
    return this.isFirst && this.env.QUEUE_ENABLED !== 'false';
  }

  /** Runs the container while the queue has work, and stops it after a quiet spell. */
  async tick(): Promise<void> {
    const container = this.ctx.container!;
    this.requireSettings();
    const queued = !this.readsQueue ? 0 : await queueDepth({
      url: this.env.SQS_QUEUE_URL!, region: this.env.AWS_REGION ?? 'ap-south-1',
      accessKeyId: this.env.AWS_ACCESS_KEY_ID!, secretAccessKey: this.env.AWS_SECRET_ACCESS_KEY!,
    }).catch((err: Error) => {
      console.error(err.message);
      return null;
    });
    const before = (await this.ctx.storage.get<number>('idle-since')) ?? null;
    const { action, idleSince } = decide({ running: container.running, depth: queued === null ? null : queued + this.analyzing, idleSince: before, now: Date.now() });
    if (idleSince !== before) await this.ctx.storage.put('idle-since', idleSince);

    if (action === 'stop') {
      if (this.analyzing > 0) return; // a file arrived while the queue was being checked
      console.log('queue empty, stopping container');
      this.watch();
      this.stopping = true;
      container.signal(SIGTERM);
    } else if (action === 'start' || container.running) {
      await this.ensureRunning();
    }
  }

  /** Passes an analysis request to the container, starting it first if needed. */
  async fetch(request: Request): Promise<Response> {
    const { pathname } = new URL(request.url);
    const contentType = ANALYZE_ROUTES[pathname];
    if (request.method !== 'POST' || !contentType) return Response.json({ error: 'not_found' }, { status: 404 });
    this.analyzing++;
    try {
      this.requireSettings();
      await this.waitUntilReady();
      const res = await this.ctx.container!.getTcpPort(PORT).fetch(`http://container${pathname}`, {
        method: 'POST',
        headers: { 'Content-Type': contentType, ...ours(request.headers) },
        body: await request.arrayBuffer(),
        signal: AbortSignal.timeout(ANALYZE_TIMEOUT_MS),
      });
      return new Response(await res.arrayBuffer(), { status: res.status, headers: { 'Content-Type': 'application/json' } });
    } catch (err) {
      console.error(`analyze: ${(err as Error).message}`);
      if ((err as Error).name === 'TimeoutError') return Response.json({ error: 'timeout' }, { status: 504 }); // would only take as long again
      return Response.json({ error: 'unavailable' }, { status: 503 });
    } finally {
      this.analyzing--;
      await this.ctx.storage.put('idle-since', null);
    }
  }

  /**
   * Moves one batch of usage records from the container to the database, and says whether there
   * is more. A batch that could not be saved is kept here and tried again. What the container
   * still holds when it crashes or is replaced is lost: at most about a minute's worth.
   */
  async storeUsage(): Promise<boolean> {
    let more = true;
    if (this.unsaved.length === 0) {
      if (!this.ctx.container!.running) return false;
      const res = await this.ctx.container!.getTcpPort(PORT).fetch('http://container/usage/collect', { method: 'POST', signal: AbortSignal.timeout(10_000) });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      ({ records: this.unsaved, more } = await res.json<{ records: UsageRecord[]; more: boolean }>());
    }
    await saveUsage(this.env.USAGE_DB, this.unsaved, this.ctx.id.name!);
    this.unsaved = [];
    return more;
  }

  /** For the load tests: ends the container at once, as a crash would, and says how many files it was working on. */
  async crash(): Promise<number> {
    const files = this.ctx.container!.running ? this.analyzing : 0;
    await this.ctx.container!.destroy();
    return files;
  }

  private async waitUntilReady(): Promise<void> {
    const deadline = Date.now() + START_TIMEOUT_MS;
    while (Date.now() < deadline) {
      // One that is shutting down has to exit before it can be started again.
      if (!(this.stopping && this.ctx.container!.running)) {
        await this.ensureRunning();
        if ((await this.health()).ok) return;
      }
      await new Promise((resolve) => setTimeout(resolve, 1000));
    }
    throw new Error('container did not become ready');
  }

  private requireSettings(): void {
    const missing = [...REQUIRED, ...(this.readsQueue ? REQUIRED_FOR_QUEUE : [])].filter((key) => !this.env[key]);
    if (missing.length > 0) throw new Error(`not starting, missing secrets/vars: ${missing.join(', ')}`);
  }

  /** Shared by callers that overlap, so the container is never started twice. */
  private ensureRunning(): Promise<void> {
    return (this.starting ??= this.startOrRestart().finally(() => (this.starting = undefined)));
  }

  private async startOrRestart(): Promise<void> {
    const container = this.ctx.container!;
    // A container keeps the image and environment it started with, and a deploy
    // does not restart it, so a change to either means replacing it here.
    // Unprocessed messages simply return to the queue.
    const settings = await fingerprint([container.images.base, JSON.stringify(INSTANCE), ...FORWARDED.map((key) => this.env[key] ?? '')]);
    if (container.running && (await this.ctx.storage.get('settings')) !== settings) {
      console.log('image or settings changed, restarting container');
      await container.destroy();
    }
    if (!container.running) {
      const env: Record<string, string> = { QUEUE_ENABLED: String(this.readsQueue), PORT: String(PORT), AI_LIMITS_URL: `http://${LIMITS_ADDRESS}/` };
      for (const key of FORWARDED) if (this.env[key]) env[key] = this.env[key]!;
      this.watching = false;
      this.stopping = false;
      // enableInternet: MongoDB is plain TCP, which is blocked without it.
      container.start({ image: container.images.base, instance: INSTANCE, enableInternet: true, env });
      await container.interceptOutboundHttp(LIMITS_ADDRESS, (this.ctx.exports as unknown as { LimitsDoor: Fetcher }).LimitsDoor);
      await this.ctx.storage.put('settings', settings);
      console.log('container started');
    }
    await container.setInactivityTimeout(this.isFirst ? INACTIVITY_MS : EXTRA_INACTIVITY_MS);
    this.watch();
  }

  private watch(): void {
    if (this.watching) return;
    this.watching = true;
    this.ctx.waitUntil(
      this.ctx.container!
        .monitor()
        .then(() => console.log('container exited'))
        .catch((err: Error) =>
          this.stopping ? console.log('container stopped') : console.error(`container failed: ${err.message}`),
        )
        .finally(() => (this.watching = false)),
    );
  }

  async health(): Promise<Response> {
    const container = this.ctx.container!;
    if (!container.running) return Response.json({ status: 'stopped' }, { status: 503 });
    try {
      return await container.getTcpPort(PORT).fetch('http://container/health');
    } catch {
      return Response.json({ status: 'starting' }, { status: 503 });
    }
  }
}

/** What this Worker tells the container about a request; Analyzer sees to it that callers cannot set these. */
const OUR_HEADERS = ['X-App', 'X-Job', 'X-Waited-Ms', 'X-Explain', 'X-Extract'] as const;

function ours(headers: Headers): Record<string, string> {
  return Object.fromEntries(OUR_HEADERS.flatMap((name) => (headers.has(name) ? [[name, headers.get(name)!]] : [])));
}

/** A hash only: secret values are never written to storage. */
async function fingerprint(values: string[]): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(JSON.stringify(values)));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

/**
 * For service bindings only. It is not the default entrypoint, so it stays
 * private even if this Worker is ever given a public address.
 * A caller names itself with `props: { app }` on its service binding. That is its
 * configuration, so nothing in a request can change it.
 * It can also say what it usually needs: `props: { app, explain: "special", extract: "fields" }`.
 * A request may ask for something else with ?explain= and ?extract=. See src/pipeline/needs.ts.
 */
export class Analyzer extends WorkerEntrypoint<Env, { app?: string; explain?: string; extract?: string }> {
  override async fetch(request: Request): Promise<Response> {
    const app = this.ctx.props?.app ?? 'unknown';
    const { pathname, searchParams } = new URL(request.url);
    const usual = parseNeeds((name) => this.ctx.props?.[name]);
    if (!usual) return Response.json({ error: 'bad_settings' }, { status: 500 }); // in the caller's service binding
    const needs = parseNeeds((name) => searchParams.get(name), usual);
    if (!needs) return Response.json({ error: 'bad_request' }, { status: 400 });
    if (pathname === '/jobs' || pathname.startsWith('/jobs/')) return jobApi(request, app, needs, this.env.JOBS.getByName(BOARD_NAME), this.env.JOB_FILES);
    // FAKE_AI is only on in the test copy, so nobody can do this to the live service.
    if (pathname === '/test/crash' && request.method === 'POST' && this.env.FAKE_AI === 'true') {
      const names = Array.from({ length: hostCount(this.env.CONTAINERS) }, (_, n) => hostName(n));
      return Response.json(await Promise.all(names.map(async (name) => ({ container: name, files: await this.env.CONSUMER.getByName(name).crash() }))));
    }
    const named = new Request(request);
    for (const name of OUR_HEADERS) named.headers.delete(name);
    named.headers.set('X-App', app);
    named.headers.set('X-Explain', needs.explain);
    named.headers.set('X-Extract', needs.extract);
    return this.env.CONSUMER.getByName(FIRST_HOST).fetch(named);
  }
}

export default {
  async scheduled(event: ScheduledController, env: Env): Promise<void> {
    await Promise.all(Array.from({ length: hostCount(env.CONTAINERS) }, async (_, n) => {
      const host = env.CONSUMER.getByName(hostName(n));
      try {
        for (let i = 0; i < USAGE_BATCHES && (await host.storeUsage()); i++);
      } catch (err) {
        console.error(`usage of ${hostName(n)} not stored: ${(err as Error).message}`); // never a reason to hold up the queue
      }
      await host.tick();
    }));
    if (event.scheduledTime % DAY_MS < 60_000) await deleteOldUsage(env.USAGE_DB, event.scheduledTime);
  },
  async fetch(request: Request, env: Env): Promise<Response> {
    if (new URL(request.url).pathname !== '/health') return new Response('not found', { status: 404 });
    return env.CONSUMER.getByName(FIRST_HOST).health();
  },
} satisfies ExportedHandler<Env>;
