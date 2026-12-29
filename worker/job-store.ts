/** The list of jobs, as rows in the job board's own database. No file name and no document text. */

/** The part of a Durable Object's SQLite that is used here. */
export interface Sql { exec(query: string, ...values: (string | number | null)[]): { toArray(): Record<string, unknown>[] } }

export type JobState = 'waiting' | 'working' | 'done' | 'failed';

export interface NewJob {
  id: string;
  app: string;
  /** Two requests of one app with the same value are the same job. */
  dedupe: string;
  /** `{ bucket, key }` as JSON for a file the caller keeps in R2; null if the file was sent to us. */
  source: string | null;
  /** What the app needs from it (src/pipeline/needs.ts), as JSON; null for a job from before there was a choice. */
  needs: string | null;
}

export interface Job extends NewJob { state: JobState; error: string | null; attempts: number; created_at: number; not_before: number; ended_at: number | null; /** The container that works on it, or did last. */ host: number | null }

/** A result can be fetched, and a repeated request recognised, for this long after the job ended. */
export const KEEP_MS = 24 * 60 * 60 * 1000;
/** Only an interruption is tried again: a container that crashed, restarted or did not start. */
export const MAX_ATTEMPTS = 3;
const RETRY_PAUSE_MS = 5_000;

export class JobStore {
  private readonly sql: Sql;

  constructor(sql: Sql) {
    this.sql = sql;
    sql.exec(`CREATE TABLE IF NOT EXISTS jobs (
      n          INTEGER PRIMARY KEY, -- order of arrival
      id         TEXT NOT NULL UNIQUE,
      app        TEXT NOT NULL,
      dedupe     TEXT NOT NULL,
      source     TEXT,
      state      TEXT NOT NULL DEFAULT 'waiting',
      error      TEXT,
      attempts   INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL,
      not_before INTEGER NOT NULL DEFAULT 0,
      ended_at   INTEGER,
      host       INTEGER, -- the container that works on it, from 0
      needs      TEXT
    )`);
    // A list made by an older version.
    const known = sql.exec('PRAGMA table_info(jobs)').toArray().map((c) => c.name);
    if (!known.includes('host')) sql.exec('ALTER TABLE jobs ADD COLUMN host INTEGER');
    if (!known.includes('needs')) sql.exec('ALTER TABLE jobs ADD COLUMN needs TEXT');
    sql.exec('CREATE INDEX IF NOT EXISTS jobs_state ON jobs (state, app)');
    sql.exec('CREATE INDEX IF NOT EXISTS jobs_dedupe ON jobs (app, dedupe)');
  }

  /** Adds a job, or finds the one that this request repeats. A failed job is not repeated but tried anew. */
  add(job: NewJob, now: number): Pick<Job, 'id' | 'state'> {
    const [same] = this.rows("SELECT id, state FROM jobs WHERE app = ? AND dedupe = ? AND state != 'failed'", job.app, job.dedupe);
    if (same) return { id: same.id, state: same.state };
    this.sql.exec('INSERT INTO jobs (id, app, dedupe, source, needs, created_at) VALUES (?, ?, ?, ?, ?, ?)', job.id, job.app, job.dedupe, job.source, job.needs, now);
    return { id: job.id, state: 'waiting' };
  }

  /** Another app's job looks the same as one that does not exist. */
  find(id: string, app: string): Job | null {
    return this.rows('SELECT * FROM jobs WHERE id = ? AND app = ?', id, app)[0] ?? null;
  }

  /**
   * Takes the next job if a container has a free place. The app with the fewest files in progress
   * goes first, so one that sends hundreds does not hold up the others; then order of arrival.
   * A container is filled before the next one is used, so that no more run than needed.
   * A job interrupted twice may itself be what crashes the container, so its last try runs alone.
   */
  claim(places: number, hosts: number, now: number): Job | null {
    const busy = this.sql.exec("SELECT host, COUNT(*) AS files, MAX(attempts) AS tries FROM jobs WHERE state = 'working' GROUP BY host").toArray() as { host: number; files: number; tries: number }[];
    const load = Array.from({ length: hosts }, (_, n) => busy.find((b) => b.host === n) ?? { files: 0, tries: 0 });
    const [next] = this.rows(`SELECT * FROM jobs j WHERE state = 'waiting' AND not_before <= ?
      ORDER BY (SELECT COUNT(*) FROM jobs w WHERE w.state = 'working' AND w.app = j.app), n LIMIT 1`, now);
    if (!next) return null;
    const alone = next.attempts === MAX_ATTEMPTS - 1;
    const host = load.findIndex((l) => (alone ? l.files === 0 : l.files < places && l.tries < MAX_ATTEMPTS));
    if (host < 0) return null;
    this.sql.exec("UPDATE jobs SET state = 'working', attempts = attempts + 1, host = ? WHERE id = ?", host, next.id);
    return { ...next, state: 'working', attempts: next.attempts + 1, host };
  }

  /** False if the job was deleted in the meantime. */
  end(id: string, error: string | null, now: number): boolean {
    return this.rows('UPDATE jobs SET state = ?, error = ?, ended_at = ? WHERE id = ? RETURNING id', error ? 'failed' : 'done', error, now, id).length > 0;
  }

  /** The work was interrupted: back in line, in its old position, or given up after the last try. */
  interrupted(job: Pick<Job, 'id' | 'attempts'>, now: number): 'waiting' | 'failed' {
    if (job.attempts >= MAX_ATTEMPTS) {
      this.end(job.id, 'unavailable', now);
      return 'failed';
    }
    this.sql.exec("UPDATE jobs SET state = 'waiting', not_before = ? WHERE id = ?", now + RETRY_PAUSE_MS * job.attempts, job.id);
    return 'waiting';
  }

  /** After a restart of the board nobody is waiting for the jobs that were in progress. */
  recover(now: number): void {
    for (const job of this.rows("SELECT * FROM jobs WHERE state = 'working'")) this.interrupted(job, now);
  }

  delete(id: string): void {
    this.sql.exec('DELETE FROM jobs WHERE id = ?', id);
  }

  expired(now: number, max: number): string[] {
    return this.rows('SELECT id FROM jobs WHERE ended_at <= ? ORDER BY ended_at LIMIT ?', now - KEEP_MS, max).map((j) => j.id);
  }

  /** When the board has to look again, or null if it has nothing left to do. */
  nextCheck(now: number, every: number): number | null {
    const [row] = this.sql.exec(`SELECT MIN(CASE WHEN state = 'waiting' AND not_before > ? THEN not_before WHEN ended_at IS NULL THEN ? END) AS work, MIN(ended_at) AS ended FROM jobs`, now, now + every).toArray() as [{ work: number | null; ended: number | null }];
    if (row.work !== null) return Math.min(row.work, now + every);
    return row.ended === null ? null : Math.max(row.ended + KEEP_MS, now + 1000);
  }

  private rows(query: string, ...values: (string | number | null)[]): Job[] {
    return this.sql.exec(query, ...values).toArray() as unknown as Job[];
  }
}
