// What the live service used and cost: npm run usage [-- days | -- job <id>] [--test] [--local]
// Reads the D1 database with your `wrangler login`. Wrangler would otherwise take the token in
// .env, which is only for Workers AI; --env-file /dev/null keeps it from reading that file.
import { spawnSync } from 'node:child_process';
import { IDLE_MS } from '../worker/queue-gate.ts';
import { aiCost, idleCost, idleSeconds, withCost } from './cost.mjs';

const args = process.argv.slice(2);
const where = args.includes('--local') ? '--local' : '--remote';
const config = args.includes('--test') ? ['-c', 'wrangler.test.jsonc'] : []; // the load tests' own records
const [first = '1', id] = args.filter((a) => !a.startsWith('--'));
const JOBS = 'SELECT j.*, (SELECT SUM(neurons) FROM calls WHERE job = j.id) AS neurons FROM jobs j';
const NOTE = 'USD at list prices, before the amounts included in Workers Paid. container_usd is the most it can be: it takes the processor as fully used.';

if (first === 'job') {
  if (!/^[0-9a-f-]{36}$/.test(id ?? '')) fail('Give the job id from the reply or the log: npm run usage -- job <id>');
  const [together, perPage, details, calls] = query([
    // The job and every other job that ran at the same time, because they shared the container.
    `${JOBS}, (SELECT at - ms AS t0, at AS t1 FROM jobs WHERE id = '${id}') x WHERE j.at >= x.t0 AND j.at - j.ms <= x.t1`,
    `SELECT page, SUM(neurons) AS neurons FROM page_usage WHERE job = '${id}' GROUP BY page ORDER BY page`,
    `SELECT page, model, task, ROUND(tokens_in) AS tokens_in, ROUND(tokens_out) AS tokens_out, ROUND(neurons, 1) AS neurons,
      CASE shared WHEN 1 THEN 'estimate' ELSE '' END AS shared FROM page_usage WHERE job = '${id}' ORDER BY page, at`,
    `SELECT n, pages, model, task, tokens_in, tokens_out, ROUND(neurons, 1) AS neurons, ms, wait_ms, retries, result FROM calls WHERE job = '${id}' ORDER BY n`,
  ]);
  const job = withCost(together).find((j) => j.id === id);
  if (!job) fail('No such job. It takes about a minute until a finished job is stored.');
  const containerPerPage = job.container / (job.page_count || perPage.length || 1);
  show('Cost of this job', [{ app: job.app, result: job.result, pages: job.page_count, seconds: job.ms / 1000, ...cost(job) }]);
  show('Cost of each page (the container is divided equally among the pages)', perPage.map((p) => {
    const ai = aiCost(p.neurons);
    return { page: p.page, neurons: Math.round(p.neurons), ai_usd: usd(ai), container_usd: usd(containerPerPage), total_usd: usd(ai + containerPerPage) };
  }));
  show('AI calls of each page (a call about several pages is divided equally among them)', details);
  show('AI calls in order', calls);
  console.log(`\n${NOTE}`);
} else {
  const days = Number(first);
  if (!Number.isInteger(days) || days < 1 || days > 90) fail('Give a number of days from 1 to 90');
  const now = Date.now();
  const since = now - days * 86_400_000;
  const [models, rows] = query([
    `SELECT model, task, COUNT(*) AS calls, SUM(tokens_in) AS tokens_in, SUM(tokens_out) AS tokens_out, ROUND(SUM(neurons)) AS neurons,
      SUM(neurons) AS exact, ROUND(AVG(ms)) AS avg_ms, ROUND(AVG(wait_ms)) AS avg_wait_ms, SUM(retries) AS retries
      FROM calls WHERE at > ${since} GROUP BY model, task ORDER BY exact DESC`,
    `${JOBS} WHERE j.at > ${since} ORDER BY j.at DESC`,
  ]);
  const jobs = withCost(rows);
  show(`Models, last ${days} day(s)`, models.map(({ exact, ...m }) => ({ ...m, ai_usd: usd(aiCost(exact)) })));

  const groups = Map.groupBy(jobs, (j) => `${j.app} ${j.route} ${j.result}`);
  show('Apps: average cost and time', [...groups.values()].map((g) => {
    const sum = (key) => g.reduce((n, j) => n + j[key], 0);
    const pages = sum('page_count');
    return {
      app: g[0].app, route: g[0].route, result: g[0].result, jobs: g.length, pages, total_usd: usd(sum('total')),
      usd_per_job: usd(sum('total') / g.length), usd_per_page: pages ? usd(sum('total') / pages) : null,
      avg_ms: Math.round(sum('ms') / g.length), slowest_ms: g.reduce((n, j) => Math.max(n, j.ms), 0), avg_wait_ms: Math.round(sum('wait_ms') / g.length),
    };
  }));
  show('Latest jobs', jobs.slice(0, 20).map((j) => ({
    ended_utc: new Date(j.at).toISOString().slice(0, 19).replace('T', ' '), app: j.app, result: j.result, pages: j.page_count, ms: j.ms, wait_ms: j.wait_ms, ...cost(j), container: j.host, job: j.id,
  })));

  const idle = idleSeconds(jobs, IDLE_MS, now);
  const total = (key) => jobs.reduce((n, j) => n + j[key], 0);
  show('Everything together', [
    { what: 'AI calls', usd: usd(total('ai')) },
    { what: 'Containers, working on jobs', usd: usd(total('container')) },
    { what: `Containers, on but without a job (about ${Math.round(idle / 60)} min)`, usd: usd(idleCost(idle)) },
    { what: 'Total', usd: usd(total('total') + idleCost(idle)) },
  ]);
  console.log(`\n${NOTE}`);
}

function cost(job) {
  return { ai_usd: usd(job.ai), container_usd: usd(job.container), total_usd: usd(job.total), usd_per_page: job.page_count ? usd(job.total / job.page_count) : null };
}

function usd(amount) {
  return Number(amount.toFixed(5));
}

/** The rows of each query. */
function query(queries) {
  const command = queries.map((sql) => sql.replace(/\s+/g, ' ')).join('; ');
  const run = spawnSync('npx', ['wrangler', 'd1', 'execute', 'USAGE_DB', where, ...config, '--env-file', '/dev/null', '--json', '--command', command], { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 });
  let results;
  try {
    results = JSON.parse(run.stdout);
  } catch {}
  if (run.status !== 0 || !Array.isArray(results)) fail(`${run.stdout}\n${run.stderr}`.trim());
  return results.map((r) => r.results);
}

function show(title, rows) {
  console.log(`\n${title}`);
  if (rows.length === 0) console.log('  nothing recorded');
  else console.table(rows);
}

function fail(message) {
  console.error(message);
  process.exit(1);
}
