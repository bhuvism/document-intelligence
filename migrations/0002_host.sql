-- Which container did the work: its time is divided only among its own jobs.
ALTER TABLE jobs ADD COLUMN host TEXT NOT NULL DEFAULT 'consumer';
