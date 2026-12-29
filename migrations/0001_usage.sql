-- What every AI call used. Numbers and labels only: no file name, no key, no text.
CREATE TABLE jobs (
  id         TEXT PRIMARY KEY,
  at         INTEGER NOT NULL, -- when it ended, ms since 1970
  app        TEXT NOT NULL,
  route      TEXT NOT NULL,    -- analyze, read, email, match, fields
  result     TEXT NOT NULL,    -- ok, quota, unreadable, failed
  page_count INTEGER NOT NULL,
  ms         INTEGER NOT NULL, -- working time
  wait_ms    INTEGER NOT NULL  -- waiting for a free place
) WITHOUT ROWID;
CREATE INDEX jobs_at ON jobs (at);

CREATE TABLE calls (
  job        TEXT NOT NULL,
  n          INTEGER NOT NULL, -- 1, 2, 3 within the job
  at         INTEGER NOT NULL,
  model      TEXT NOT NULL,
  task       TEXT NOT NULL,
  pages      TEXT NOT NULL,    -- JSON list, such as [1,2]; [] if not about a page
  result     TEXT NOT NULL,    -- ok, quota, failed
  tokens_in  INTEGER NOT NULL,
  tokens_out INTEGER NOT NULL,
  neurons    REAL NOT NULL,
  ms         INTEGER NOT NULL,
  wait_ms    INTEGER NOT NULL, -- waiting for its turn under the calls-per-minute limit
  retries    INTEGER NOT NULL,
  PRIMARY KEY (job, n)
) WITHOUT ROWID;
CREATE INDEX calls_at ON calls (at);

-- One row per page and call. A call about several pages is divided equally among them.
CREATE VIEW page_usage AS
SELECT c.job, p.value AS page, c.model, c.task, c.at,
       1.0 * c.tokens_in  / json_array_length(c.pages) AS tokens_in,
       1.0 * c.tokens_out / json_array_length(c.pages) AS tokens_out,
       c.neurons / json_array_length(c.pages) AS neurons,
       json_array_length(c.pages) > 1 AS shared
FROM calls c, json_each(c.pages) p;
