import { FULL, type Needs } from '../src/pipeline/needs.ts';
import type { Job, JobState, NewJob } from './job-store.ts';

/** The container takes no larger files either. */
const MAX_FILE_BYTES = 25 * 1024 * 1024;

export const fileKey = (id: string) => `files/${id}`;
export const resultKey = (id: string) => `results/${id}`;

/** The job board, as seen from here. */
export interface Board {
  add(job: NewJob): Promise<{ id: string; state: JobState }>;
  find(id: string, app: string): Promise<Pick<Job, 'state' | 'error'> | null>;
  remove(id: string, app: string): Promise<boolean>;
}

/**
 * POST   /jobs         the file itself                  → 202 { job, state }
 * POST   /jobs/object  { bucket, key } of a file in R2  → 202 { job, state }
 * GET    /jobs/<id>    { job, state } and, at the end, `result` or `error`
 * DELETE /jobs/<id>    forgets the job, its file and its result
 *
 * An app only ever sees its own jobs. Sending the same thing with the same needs again within a day
 * gives the same job; an `Idempotency-Key` header decides what is the same, or else the content of the file.
 */
export async function jobApi(request: Request, app: string, needs: Needs, board: Board, files: R2Bucket): Promise<Response> {
  const path = new URL(request.url).pathname.slice('/jobs'.length);
  if (request.method === 'POST' && (path === '' || path === '/object')) {
    const key = request.headers.get('Idempotency-Key');
    if (key !== null && !/^[\x21-\x7e]{1,200}$/.test(key)) return refuse('bad_request', 400);
    return path === '' ? addFile(request, app, needs, key, board, files) : addObject(request, app, needs, key, board);
  }
  const id = path.slice(1);
  if (!/^[0-9a-f-]{36}$/.test(id)) return refuse('not_found', 404);
  if (request.method === 'GET') return show(id, app, board, files);
  if (request.method === 'DELETE') return (await board.remove(id, app)) ? new Response(null, { status: 204 }) : refuse('not_found', 404);
  return refuse('not_found', 404);
}

/** Reading a file for something else is another job. */
const suffix = ({ explain, extract }: Needs) => (explain === FULL.explain && extract === FULL.extract ? '' : `|${explain}|${extract}`);

async function addFile(request: Request, app: string, needs: Needs, key: string | null, board: Board, files: R2Bucket): Promise<Response> {
  const length = request.headers.get('Content-Length');
  if (Number(length) > MAX_FILE_BYTES) return refuse('too_large', 413);
  // R2 can only take a stream whose length is known; anything else is collected first.
  const body = length && request.body ? request.body : await request.arrayBuffer();
  if (length === '0' || (body instanceof ArrayBuffer && body.byteLength === 0)) return refuse('empty', 400);
  if (body instanceof ArrayBuffer && body.byteLength > MAX_FILE_BYTES) return refuse('too_large', 413);

  const id = crypto.randomUUID();
  const { etag } = (await files.put(fileKey(id), body))!; // the etag is a hash of the content
  let added;
  try {
    added = await board.add({ id, app, dedupe: key ? `key:${key}` : `file:${etag}${suffix(needs)}`, source: null, needs: JSON.stringify(needs) });
  } catch (err) {
    await files.delete(fileKey(id));
    throw err;
  }
  if (added.id !== id) await files.delete(fileKey(id));
  return accepted(added);
}

async function addObject(request: Request, app: string, needs: Needs, key: string | null, board: Board): Promise<Response> {
  const ref = await request.json<{ bucket?: unknown; key?: unknown }>().catch(() => null);
  if (typeof ref?.bucket !== 'string' || typeof ref.key !== 'string' || !ref.bucket || !ref.key || ref.key.length > 1024) return refuse('bad_request', 400);
  const source = JSON.stringify({ bucket: ref.bucket, key: ref.key });
  return accepted(await board.add({ id: crypto.randomUUID(), app, dedupe: key ? `key:${key}` : `object:${source}${suffix(needs)}`, source, needs: JSON.stringify(needs) }));
}

async function show(id: string, app: string, board: Board, files: R2Bucket): Promise<Response> {
  const job = await board.find(id, app);
  if (!job) return refuse('not_found', 404);
  if (job.state === 'failed') return Response.json({ job: id, state: job.state, error: job.error });
  if (job.state !== 'done') return Response.json({ job: id, state: job.state });
  const result = await files.get(resultKey(id));
  if (!result) return refuse('not_found', 404); // deleted a moment ago
  return new Response(`{"job":"${id}","state":"done","result":${await result.text()}}`, { headers: { 'Content-Type': 'application/json' } });
}

const accepted = ({ id, state }: { id: string; state: JobState }) => Response.json({ job: id, state }, { status: 202 });
const refuse = (error: string, status: number) => Response.json({ error }, { status });
