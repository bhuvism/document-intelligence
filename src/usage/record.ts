/**
 * What is kept about each AI call and each job. Numbers and labels only: never
 * a file name, a storage key or anything a document says.
 */
interface Common {
  /** A random id shared by a job and its calls. */
  job: string;
  /** Who asked, such as "folio". */
  app: string;
  /** What was asked for: "analyze", "read", "email", "match" or "fields". */
  route: string;
  /** When it ended, in milliseconds since 1970. */
  at: number;
  /** "ok", or why not: "quota", "unreadable", "failed". */
  result: string;
  /** Working time, without `waitMs`. */
  ms: number;
  /** A call: waiting for its turn under the calls-per-minute limit. A job: waiting for a free place. */
  waitMs: number;
}

export interface CallRecord extends Common {
  kind: 'call';
  /** 1, 2, 3 within its job. */
  n: number;
  neurons: number;
  tokensIn: number;
  tokensOut: number;
  model: string;
  /** What the call was for, such as "page type". */
  task: string;
  /** The pages it was about; empty if it was not about a page. */
  pages: number[];
  retries: number;
}

export interface JobRecord extends Common {
  kind: 'job';
  pageCount: number;
}

export type UsageRecord = CallRecord | JobRecord;
