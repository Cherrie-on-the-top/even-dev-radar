import type { Env } from './env';

const HEADERS = { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'public, max-age=300' };
const MAX_LIMIT = 200;
const MAX_ATTEMPTS = 3;
const BODY_PREVIEW = 300;

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), { status, headers: HEADERS });
}

class BadRequest extends Error {}

function intParam(q: URLSearchParams, name: string, fallback: number, max: number): number {
  const raw = q.get(name);
  if (raw === null || raw === '') return fallback;
  const n = Number.parseInt(raw, 10);
  if (!Number.isFinite(n) || n < 0) throw new BadRequest(`${name} must be a non-negative integer`);
  return Math.min(n, max);
}

function isoParam(q: URLSearchParams, name: string): string | null {
  const raw = q.get(name);
  if (!raw) return null;
  const t = Date.parse(raw);
  if (Number.isNaN(t)) throw new BadRequest(`${name} must be an ISO date`);
  return new Date(t).toISOString();
}

function parseJson(text: string | null): unknown {
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

async function items(db: D1Database, q: URLSearchParams): Promise<Response> {
  const limit = Math.max(1, intParam(q, 'limit', 50, MAX_LIMIT));
  const offset = intParam(q, 'offset', 0, Number.MAX_SAFE_INTEGER);
  const since = isoParam(q, 'since');
  const where: string[] = [];
  const params: (string | number)[] = [];
  for (const col of ['source', 'kind'] as const) {
    const v = q.get(col);
    if (v) {
      where.push(`${col} = ?`);
      params.push(v);
    }
  }
  if (since) {
    where.push('created_at >= ?');
    params.push(since);
  }
  const { results } = await db
    .prepare(
      `SELECT id, source, external_id, kind, platform, title, substr(body, 1, ${BODY_PREVIEW}) AS body, url, created_at, fetched_at, updated_at, metrics
       FROM items ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
       ORDER BY created_at DESC, id DESC LIMIT ? OFFSET ?`,
    )
    .bind(...params, limit, offset)
    .all<Record<string, unknown> & { metrics: string | null }>();
  return json({ items: results.map((r) => ({ ...r, metrics: parseJson(r.metrics) ?? {} })) });
}

type ProjectRow = Record<string, unknown> & {
  metrics: string | null;
  c_taxonomy_version: string | null;
  c_primary_cat: string | null;
  c_scene: string | null;
  c_tags: string | null;
  c_confidence: number | null;
  c_by: string | null;
};

// Latest classification per project, a user-made one beating the Routine's regardless of age.
async function projects(db: D1Database, q: URLSearchParams): Promise<Response> {
  const limit = Math.max(1, intParam(q, 'limit', 50, MAX_LIMIT));
  const offset = intParam(q, 'offset', 0, Number.MAX_SAFE_INTEGER);
  const since = isoParam(q, 'since');
  const where: string[] = [];
  if (since) where.push('p.last_activity >= ?');
  // Off-topic projects (per their latest classification) stay out unless ?include=all asks for them.
  if (q.get('include') !== 'all') where.push("(c.primary_cat IS NULL OR c.primary_cat != 'off-topic')");
  const { results } = await db
    .prepare(
      `SELECT p.id, p.slug, p.name, p.url, p.primary_source, p.github_item_id, p.npm_item_id, p.reddit_item_id, p.first_seen, p.last_activity,
              i.metrics,
              c.taxonomy_version AS c_taxonomy_version, c.primary_cat AS c_primary_cat, c.scene AS c_scene, c.tags AS c_tags, c.confidence AS c_confidence, c.by AS c_by
       FROM projects p
       LEFT JOIN items i ON i.id = COALESCE(p.github_item_id, p.npm_item_id, p.reddit_item_id)
       LEFT JOIN classifications c ON c.id = (
         SELECT id FROM classifications WHERE project_id = p.id ORDER BY (by = 'user') DESC, at DESC LIMIT 1
       )
       ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
       ORDER BY p.last_activity DESC, p.id DESC LIMIT ? OFFSET ?`,
    )
    .bind(...(since ? [since] : []), limit, offset)
    .all<ProjectRow>();
  return json({
    projects: results.map(({ metrics, c_taxonomy_version, c_primary_cat, c_scene, c_tags, c_confidence, c_by, ...p }) => ({
      ...p,
      metrics: parseJson(metrics) ?? {},
      classification: c_primary_cat
        ? { taxonomy_version: c_taxonomy_version, primary_cat: c_primary_cat, scene: c_scene, tags: parseJson(c_tags) ?? [], confidence: c_confidence, by: c_by }
        : null,
    })),
  });
}

async function metrics(db: D1Database, q: URLSearchParams): Promise<Response> {
  const entity = q.get('entity');
  const entityId = q.get('entity_id');
  const metric = q.get('metric');
  if (!entity || !entityId || !metric) throw new BadRequest('entity, entity_id and metric are required');
  const days = Math.max(1, intParam(q, 'days', 30, 365));
  const from = new Date(Date.now() - days * 86_400_000).toISOString().slice(0, 10);
  const { results } = await db
    .prepare('SELECT date, value FROM metric_daily WHERE entity = ? AND entity_id = ? AND metric = ? AND date >= ? ORDER BY date')
    .bind(entity, entityId, metric, from)
    .all<{ date: string; value: number }>();
  return json({ points: results });
}

type BriefRow = { date: string; markdown_zh: string | null; markdown_en: string | null; json: string | null; at: string };

// Latest brief, or the one for ?date=YYYY-MM-DD. The Routine writes one row per day.
async function brief(db: D1Database, q: URLSearchParams): Promise<Response> {
  const date = q.get('date');
  if (date !== null && !/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new BadRequest('date must be YYYY-MM-DD');
  const row = date
    ? await db.prepare('SELECT date, markdown_zh, markdown_en, json, at FROM briefs WHERE date = ?').bind(date).first<BriefRow>()
    : await db.prepare('SELECT date, markdown_zh, markdown_en, json, at FROM briefs ORDER BY date DESC LIMIT 1').first<BriefRow>();
  if (!row) return json({ error: 'no brief' }, 404);
  return json({ ...row, json: parseJson(row.json) });
}

async function health(db: D1Database): Promise<Response> {
  const [state, queue] = await db.batch([
    db.prepare("SELECT key, value, last_ok, last_error FROM sync_state WHERE key LIKE 'source:%' OR key = 'cron:last'"),
    db.prepare(`SELECT SUM(done_at IS NULL AND attempts < ${MAX_ATTEMPTS}) AS pending, SUM(done_at IS NULL AND attempts >= ${MAX_ATTEMPTS}) AS failed FROM fetch_queue`),
  ]);
  const sources: Record<string, { last_ok: string | null; last_error: string | null }> = {};
  let cronLast: unknown = null;
  for (const r of state.results as { key: string; value: string | null; last_ok: string | null; last_error: string | null }[]) {
    if (r.key === 'cron:last') cronLast = parseJson(r.value);
    else sources[r.key.slice('source:'.length)] = { last_ok: r.last_ok, last_error: r.last_error };
  }
  const counts = (queue.results[0] ?? {}) as { pending: number | null; failed: number | null };
  return json({ sources, queue: { pending: counts.pending ?? 0, failed: counts.failed ?? 0 }, cron_last: cronLast });
}

export async function handleApi(req: Request, env: Env): Promise<Response> {
  if (req.method !== 'GET') return json({ error: 'method not allowed' }, 405);
  const url = new URL(req.url);
  try {
    switch (url.pathname) {
      case '/api/health':
        return await health(env.DB);
      case '/api/items':
        return await items(env.DB, url.searchParams);
      case '/api/projects':
        return await projects(env.DB, url.searchParams);
      case '/api/metrics':
        return await metrics(env.DB, url.searchParams);
      case '/api/brief':
        return await brief(env.DB, url.searchParams);
      default:
        return json({ error: 'not found' }, 404);
    }
  } catch (e) {
    if (e instanceof BadRequest) return json({ error: e.message }, 400);
    throw e;
  }
}
