-- Raw items from every source (one row per GitHub repo / npm package / Reddit post / HN story / Discord snapshot).
CREATE TABLE items (
  id INTEGER PRIMARY KEY,
  source TEXT NOT NULL,
  external_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  platform TEXT NOT NULL DEFAULT 'even',
  title TEXT,
  body TEXT,
  url TEXT,
  author_hash TEXT,
  created_at TEXT,
  fetched_at TEXT NOT NULL,
  updated_at TEXT,
  metrics TEXT,
  raw TEXT,
  UNIQUE(source, external_id)
);
CREATE INDEX items_source_fetched ON items(source, fetched_at);
CREATE INDEX items_created ON items(created_at);

-- A project links one or more items (GitHub repo, npm package, Reddit release post) that are the same thing.
CREATE TABLE projects (
  id INTEGER PRIMARY KEY,
  slug TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  url TEXT,
  primary_source TEXT NOT NULL,
  github_item_id INTEGER REFERENCES items(id),
  npm_item_id INTEGER REFERENCES items(id),
  reddit_item_id INTEGER REFERENCES items(id),
  first_seen TEXT NOT NULL,
  last_activity TEXT
);

-- Written by the classification Routine, never by the Worker.
CREATE TABLE classifications (
  id INTEGER PRIMARY KEY,
  project_id INTEGER NOT NULL REFERENCES projects(id),
  taxonomy_version TEXT NOT NULL,
  primary_cat TEXT NOT NULL,
  scene TEXT,
  tags TEXT,
  confidence REAL,
  by TEXT NOT NULL,
  reason TEXT,
  at TEXT NOT NULL
);
CREATE INDEX classifications_project ON classifications(project_id, taxonomy_version);

CREATE TABLE demand_signals (
  id INTEGER PRIMARY KEY,
  item_id INTEGER NOT NULL REFERENCES items(id),
  want TEXT NOT NULL,
  primary_cat TEXT,
  scene TEXT,
  strength REAL,
  at TEXT NOT NULL
);

-- One row per (entity, id, day, metric): stars, downloads, score, subscribers, members...
CREATE TABLE metric_daily (
  entity TEXT NOT NULL,
  entity_id TEXT NOT NULL,
  date TEXT NOT NULL,
  metric TEXT NOT NULL,
  value REAL NOT NULL,
  PRIMARY KEY(entity, entity_id, date, metric)
);

CREATE TABLE briefs (
  date TEXT PRIMARY KEY,
  markdown_zh TEXT,
  markdown_en TEXT,
  json TEXT,
  at TEXT NOT NULL
);

CREATE TABLE taxonomies (
  version TEXT PRIMARY KEY,
  json TEXT NOT NULL,
  at TEXT NOT NULL
);

-- Cursors, cached tokens, and per-source health (last_ok / last_error) keyed by source or sub-task.
CREATE TABLE sync_state (
  key TEXT PRIMARY KEY,
  value TEXT,
  updated_at TEXT NOT NULL,
  last_ok TEXT,
  last_error TEXT
);

-- Follow-up fetches that did not fit the current cron run's subrequest budget.
CREATE TABLE fetch_queue (
  id INTEGER PRIMARY KEY,
  kind TEXT NOT NULL,
  payload TEXT NOT NULL,
  priority INTEGER NOT NULL DEFAULT 0,
  not_before TEXT,
  attempts INTEGER NOT NULL DEFAULT 0,
  last_error TEXT,
  created_at TEXT NOT NULL,
  done_at TEXT
);
CREATE INDEX fetch_queue_drain ON fetch_queue(done_at, priority, not_before);
