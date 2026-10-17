import type { Sink } from './sink';

export interface ItemInput {
  source: string;
  externalId: string;
  kind: string;
  title: string;
  body?: string;
  url: string;
  authorHash?: string;
  createdAt: string;
  updatedAt?: string;
  metrics: Record<string, number>;
  raw: unknown;
}

export interface ItemRow {
  id: number;
  source: string;
  external_id: string;
  kind: string;
  platform: string;
  title: string | null;
  body: string | null;
  url: string | null;
  author_hash: string | null;
  created_at: string | null;
  fetched_at: string;
  updated_at: string | null;
  metrics: string | null;
  raw: string | null;
}

export function now(): string {
  return new Date().toISOString();
}

// Insert or refresh one item. body is only replaced when the new input carries one,
// so a search-result refresh never wipes a README fetched earlier.
export function upsertItem(sink: Sink, item: ItemInput, fetchedAt = now()): void {
  sink.exec(
    `INSERT INTO items (source, external_id, kind, title, body, url, author_hash, created_at, fetched_at, updated_at, metrics, raw)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(source, external_id) DO UPDATE SET
       kind = excluded.kind,
       title = excluded.title,
       body = COALESCE(excluded.body, items.body),
       url = excluded.url,
       author_hash = COALESCE(excluded.author_hash, items.author_hash),
       created_at = COALESCE(excluded.created_at, items.created_at),
       fetched_at = excluded.fetched_at,
       updated_at = COALESCE(excluded.updated_at, items.updated_at),
       metrics = excluded.metrics,
       raw = excluded.raw`,
    [
      item.source,
      item.externalId,
      item.kind,
      item.title,
      item.body ?? null,
      item.url,
      item.authorHash ?? null,
      item.createdAt,
      fetchedAt,
      item.updatedAt ?? null,
      JSON.stringify(item.metrics),
      JSON.stringify(item.raw),
    ],
  );
}

export function upsertMetric(sink: Sink, m: { entity: string; entityId: string; date: string; metric: string; value: number }): void {
  sink.exec(
    `INSERT INTO metric_daily (entity, entity_id, date, metric, value) VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(entity, entity_id, date, metric) DO UPDATE SET value = excluded.value`,
    [m.entity, m.entityId, m.date, m.metric, m.value],
  );
}

// value=null keeps the stored value; ok=true stamps last_ok and clears last_error.
export function setSyncState(sink: Sink, key: string, value: string | null, ok: boolean, error?: string): void {
  const at = now();
  sink.exec(
    `INSERT INTO sync_state (key, value, updated_at, last_ok, last_error) VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(key) DO UPDATE SET
       value = COALESCE(excluded.value, sync_state.value),
       updated_at = excluded.updated_at,
       last_ok = COALESCE(excluded.last_ok, sync_state.last_ok),
       last_error = excluded.last_error`,
    [key, value, at, ok ? at : null, ok ? null : (error ?? 'unknown error')],
  );
}

export async function getSyncState(db: D1Database, key: string): Promise<string | null> {
  const row = await db.prepare('SELECT value FROM sync_state WHERE key = ?').bind(key).first<{ value: string | null }>();
  return row?.value ?? null;
}

export async function getItem(db: D1Database, source: string, externalId: string): Promise<ItemRow | null> {
  return db.prepare('SELECT * FROM items WHERE source = ? AND external_id = ?').bind(source, externalId).first<ItemRow>();
}
