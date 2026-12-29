interface Env { FILES: Fetcher; APP_A: Fetcher; APP_B: Fetcher; LOAD_TEST_KEY?: string }

const JOBS = 'https://document-intelligence/jobs';

/**
 * POST /run?file=clear-6&app=a sends one made-up file and answers at once: { job, state }.
 * &explain= and &extract= go along too: what this file is needed for.
 * The caller's Idempotency-Key goes along, so a repeated request does not send the file twice.
 * GET /run?job=<id>&app=a says how the job is doing: { state, pages, seconds, waitSeconds, ai, error }.
 * It never passes on what the file says.
 * POST /crash ends all containers of the test copy: [{ container, files }], the files being those in progress.
 */
export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    if (!(await allowed(request, env))) return Response.json({ error: 'wrong or missing key' }, { status: 401 });
    const url = new URL(request.url);
    if (url.pathname === '/crash' && request.method === 'POST') return env.APP_A.fetch('https://document-intelligence/test/crash', { method: 'POST' });
    if (url.pathname !== '/run') return Response.json({ error: 'not_found' }, { status: 404 });
    const app = url.searchParams.get('app') === 'b' ? env.APP_B : env.APP_A;
    try {
      if (request.method === 'GET') return await show(app, url.searchParams.get('job') ?? '');
      if (request.method !== 'POST') return Response.json({ error: 'not_found' }, { status: 404 });
      const name = url.searchParams.get('file') ?? '';
      const file = /^(clear|scan)-\d+$/.test(name) ? await env.FILES.fetch(new URL(`/${name}.pdf`, url)) : null;
      if (!file?.ok) return Response.json({ error: `no file "${name}"` }, { status: 400 });
      const needs = new URLSearchParams(['explain', 'extract'].flatMap((n) => (url.searchParams.has(n) ? [[n, url.searchParams.get(n)!]] : [])));
      return await app.fetch(`${JOBS}?${needs}`, { method: 'POST', body: file.body, headers: { 'Idempotency-Key': request.headers.get('Idempotency-Key') ?? crypto.randomUUID() } });
    } catch (err) {
      return Response.json({ error: (err as Error).message }, { status: 502 });
    }
  },
} satisfies ExportedHandler<Env>;

interface Reply { state?: string; error?: string; result?: { pageCount: number; usage: { seconds: number; waitSeconds: number; models: { model: string }[] } } }

async function show(app: Fetcher, job: string): Promise<Response> {
  const res = await app.fetch(`${JOBS}/${encodeURIComponent(job)}`);
  const { state, error, result } = await res.json<Reply>();
  return Response.json({
    state, error,
    ...(result && {
      pages: result.pageCount, seconds: result.usage.seconds, waitSeconds: result.usage.waitSeconds,
      ai: result.usage.models.some((m) => !m.model.startsWith('fake/')) ? 'real' : 'fake',
    }),
  }, { status: res.status });
}

/** Without a key set, nobody gets in. */
async function allowed(request: Request, env: Env): Promise<boolean> {
  if (!env.LOAD_TEST_KEY) return false;
  const hash = (text: string) => crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  const [given, expected] = await Promise.all([hash(request.headers.get('Authorization') ?? ''), hash(`Bearer ${env.LOAD_TEST_KEY}`)]);
  return crypto.subtle.timingSafeEqual(given, expected);
}
