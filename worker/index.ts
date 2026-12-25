/**
 * Runs one container of this service, only while there is work. A cron trigger
 * checks the queue every minute: it starts the container when messages are
 * waiting and stops it after five quiet minutes. Other Workers in this account
 * can also send a file, or name one in R2, through the Analyzer entrypoint.
 */
import { DurableObject, WorkerEntrypoint } from 'cloudflare:workers';
import { decide, queueDepth } from './queue-gate.ts';

const PORT = 8090;
const INSTANCE_NAME = 'consumer';
const SIGTERM = 15;
const INSTANCE = { vcpu: 0.25, memoryMib: 500, diskMb: 4000 };
const START_TIMEOUT_MS = 2 * 60 * 1000;
const ANALYZE_TIMEOUT_MS = 12 * 60 * 1000; // within the 15 minutes a queue consumer may run
const INACTIVITY_MS = 6 * 60 * 60 * 1000; // the platform maximum; renewed by every cron run

/** What other Workers may call, and the body each one takes. */
const ANALYZE_ROUTES: Record<string, string | undefined> = {
  '/analyze': 'application/octet-stream', // the file itself
  '/analyze/object': 'application/json', // { bucket, key } of a file in R2
};

/** Worker vars and secrets handed to the container as environment variables. */
const FORWARDED = [
  'CLOUDFLARE_ACCOUNT_ID', 'CLOUDFLARE_API_TOKEN',
  'R2_ACCOUNT_ID', 'R2_ACCESS_KEY_ID', 'R2_SECRET_ACCESS_KEY', 'R2_BUCKET',
  'AWS_REGION', 'AWS_ACCESS_KEY_ID', 'AWS_SECRET_ACCESS_KEY', 'SQS_QUEUE_URL',
  'MONGO_URI', 'MONGO_DB_NAME',
  'ATTACHMENT_STORE', 'RENDER_SCALE', 'MIN_CONFIDENCE', 'NEW_DOCUMENT_THRESHOLD', 'MAX_PAGES', 'EXTRACT', 'COMPARE', 'INSIGHTS', 'MATCH_MODEL', 'ANALYZE_BUCKETS',
] as const;

const REQUIRED = [
  'CLOUDFLARE_ACCOUNT_ID', 'CLOUDFLARE_API_TOKEN', 'R2_ACCOUNT_ID', 'R2_ACCESS_KEY_ID',
  'R2_SECRET_ACCESS_KEY', 'AWS_ACCESS_KEY_ID', 'AWS_SECRET_ACCESS_KEY', 'SQS_QUEUE_URL', 'MONGO_URI',
] as const;

type Env = { CONSUMER: DurableObjectNamespace<ConsumerHost> } & Partial<Record<(typeof FORWARDED)[number], string>>;

export class ConsumerHost extends DurableObject<Env> {
  private watching = false;
  private stopping = false;
  private starting?: Promise<void>;
  private analyzing = 0;

  /** Runs the container while the queue has work, and stops it after a quiet spell. */
  async tick(): Promise<void> {
    const container = this.ctx.container!;
    this.requireSettings();
    const queued = await queueDepth({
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
        headers: { 'Content-Type': contentType },
        body: await request.arrayBuffer(),
        signal: AbortSignal.timeout(ANALYZE_TIMEOUT_MS),
      });
      return new Response(await res.arrayBuffer(), { status: res.status, headers: { 'Content-Type': 'application/json' } });
    } catch (err) {
      console.error(`analyze: ${(err as Error).message}`);
      return Response.json({ error: 'unavailable' }, { status: 503 });
    } finally {
      this.analyzing--;
      await this.ctx.storage.put('idle-since', null);
    }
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
    const missing = REQUIRED.filter((key) => !this.env[key]);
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
      const env: Record<string, string> = { QUEUE_ENABLED: 'true', PORT: String(PORT) };
      for (const key of FORWARDED) if (this.env[key]) env[key] = this.env[key]!;
      this.watching = false;
      this.stopping = false;
      // enableInternet: MongoDB is plain TCP, which is blocked without it.
      container.start({ image: container.images.base, instance: INSTANCE, enableInternet: true, env });
      await this.ctx.storage.put('settings', settings);
      console.log('container started');
    }
    await container.setInactivityTimeout(INACTIVITY_MS);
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

/** A hash only: secret values are never written to storage. */
async function fingerprint(values: string[]): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(JSON.stringify(values)));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

/**
 * For service bindings only. It is not the default entrypoint, so it stays
 * private even if this Worker is ever given a public address.
 */
export class Analyzer extends WorkerEntrypoint<Env> {
  override fetch(request: Request): Promise<Response> {
    return this.env.CONSUMER.getByName(INSTANCE_NAME).fetch(request);
  }
}

export default {
  async scheduled(_event: ScheduledController, env: Env): Promise<void> {
    await env.CONSUMER.getByName(INSTANCE_NAME).tick();
  },
  async fetch(request: Request, env: Env): Promise<Response> {
    if (new URL(request.url).pathname !== '/health') return new Response('not found', { status: 404 });
    return env.CONSUMER.getByName(INSTANCE_NAME).health();
  },
} satisfies ExportedHandler<Env>;
