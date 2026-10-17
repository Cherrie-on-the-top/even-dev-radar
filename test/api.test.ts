import { env } from 'cloudflare:test';
import { beforeEach, describe, expect, it } from 'vitest';
import { handleApi } from '../src/worker/api';

const get = (path: string) => handleApi(new Request(`https://glasses.haoli-agi.com${path}`), env);

beforeEach(async () => {
  await env.DB.batch([
    env.DB
      .prepare("INSERT INTO items (id, source, external_id, kind, title, body, url, author_hash, created_at, fetched_at, updated_at, metrics, raw) VALUES (1, 'github', 'a/b', 'repo', 'a/b', ?, 'https://github.com/a/b', 'login', '2026-10-01T00:00:00Z', '2026-10-17T09:00:00Z', '2026-10-10T00:00:00Z', '{\"stars\":3}', '{\"secret\":1}')")
      .bind('x'.repeat(500)),
    env.DB.prepare("INSERT INTO items (id, source, external_id, kind, title, url, created_at, fetched_at, metrics, raw) VALUES (2, 'reddit', 't3_1', 'post', 'hello', 'https://reddit.com/x', '2026-10-15T00:00:00Z', '2026-10-17T09:00:00Z', '{\"score\":1}', '{}')"),
    env.DB.prepare("INSERT INTO projects (id, slug, name, url, primary_source, github_item_id, first_seen, last_activity) VALUES (7, 'a/b', 'b', 'https://github.com/a/b', 'github', 1, '2026-10-01T00:00:00Z', '2026-10-10T00:00:00Z')"),
    env.DB.prepare("INSERT INTO classifications (project_id, taxonomy_version, primary_cat, scene, tags, confidence, by, reason, at) VALUES (7, 'v1', 'to-agent', 'coding', '[\"cap:ble\"]', 0.8, 'routine', 'r', '2026-10-16T00:00:00Z')"),
    env.DB.prepare("INSERT INTO classifications (project_id, taxonomy_version, primary_cat, scene, tags, confidence, by, reason, at) VALUES (7, 'v1', 'to-self', 'notes', '[]', 1, 'user', 'fixed', '2026-10-15T00:00:00Z')"),
    env.DB.prepare("INSERT INTO metric_daily (entity, entity_id, date, metric, value) VALUES ('github', 'a/b', '2026-10-16', 'stars', 2), ('github', 'a/b', '2026-10-17', 'stars', 3), ('github', 'a/b', '2026-10-17', 'forks', 1)"),
    env.DB.prepare("INSERT INTO sync_state (key, value, updated_at, last_ok, last_error) VALUES ('source:github', NULL, 'x', '2026-10-17T09:00:00Z', NULL), ('source:reddit', NULL, 'x', NULL, 'boom'), ('cron:last', '{\"ran\":3}', 'x', 'x', NULL)"),
    env.DB.prepare("INSERT INTO fetch_queue (kind, payload, priority, attempts, created_at, done_at) VALUES ('a', '{}', 1, 0, 'x', NULL), ('b', '{}', 1, 3, 'x', NULL), ('c', '{}', 1, 0, 'x', 'x')"),
  ]);
});

describe('GET /api/items', () => {
  it('lists items without raw or author_hash and with a trimmed body', async () => {
    const res = await get('/api/items?limit=1');
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('application/json; charset=utf-8');
    expect(res.headers.get('cache-control')).toBe('public, max-age=300');
    const { items } = await res.json<{ items: Record<string, unknown>[] }>();
    expect(items).toHaveLength(1);
    expect(items[0]).not.toHaveProperty('raw');
    expect(items[0]).not.toHaveProperty('author_hash');
    expect(items[0].metrics).toEqual({ score: 1 });
  });

  it('filters by source, kind and since, and trims body to 300 chars', async () => {
    const { items } = await (await get('/api/items?source=github&kind=repo')).json<{ items: { external_id: string; body: string }[] }>();
    expect(items.map((i) => i.external_id)).toEqual(['a/b']);
    expect(items[0].body).toHaveLength(300);
    const since = await (await get('/api/items?since=2026-10-12T00:00:00Z')).json<{ items: { external_id: string }[] }>();
    expect(since.items.map((i) => i.external_id)).toEqual(['t3_1']);
  });

  it('caps limit at 200 and rejects a bad since', async () => {
    expect((await get('/api/items?limit=9999')).status).toBe(200);
    expect((await get('/api/items?since=yesterday')).status).toBe(400);
  });
});

describe('GET /api/projects', () => {
  it('attaches the latest classification, preferring the user version', async () => {
    const { projects } = await (await get('/api/projects')).json<{ projects: Record<string, unknown>[] }>();
    expect(projects).toHaveLength(1);
    expect(projects[0].slug).toBe('a/b');
    expect(projects[0].classification).toEqual({ taxonomy_version: 'v1', primary_cat: 'to-self', scene: 'notes', tags: [], confidence: 1, by: 'user' });
    expect(projects[0].metrics).toEqual({ stars: 3 });
  });
});

describe('GET /api/projects (off-topic)', () => {
  it('hides off-topic projects unless include=all', async () => {
    await env.DB.batch([
      env.DB.prepare("INSERT INTO projects (id, slug, name, primary_source, first_seen, last_activity) VALUES (8, 'x/y', 'y', 'github', '2026-10-01T00:00:00Z', '2026-10-11T00:00:00Z')"),
      env.DB.prepare("INSERT INTO classifications (project_id, taxonomy_version, primary_cat, by, at) VALUES (8, 'v1', 'off-topic', 'claude', '2026-10-16T00:00:00Z')"),
    ]);
    const shown = await (await get('/api/projects')).json<{ projects: { id: number }[] }>();
    expect(shown.projects.map((p) => p.id)).toEqual([7]);
    const all = await (await get('/api/projects?include=all')).json<{ projects: { id: number }[] }>();
    expect(all.projects.map((p) => p.id)).toEqual([8, 7]);
  });
});

describe('GET /api/metrics', () => {
  it('returns one point per day for an entity/metric', async () => {
    const res = await get('/api/metrics?entity=github&entity_id=a/b&metric=stars&days=30');
    expect(await res.json()).toEqual({ points: [{ date: '2026-10-16', value: 2 }, { date: '2026-10-17', value: 3 }] });
    expect((await get('/api/metrics?entity=github')).status).toBe(400);
  });
});

describe('GET /api/health', () => {
  it('aggregates source state and queue counts', async () => {
    const body = await (await get('/api/health')).json<{ sources: Record<string, { last_ok: string | null; last_error: string | null }>; queue: { pending: number; failed: number }; cron_last: unknown }>();
    expect(body.sources.github).toEqual({ last_ok: '2026-10-17T09:00:00Z', last_error: null });
    expect(body.sources.reddit.last_error).toBe('boom');
    expect(body.queue).toEqual({ pending: 1, failed: 1 });
    expect(body.cron_last).toEqual({ ran: 3 });
  });
});

describe('GET /api/brief', () => {
  it('returns the latest brief, or the one for ?date', async () => {
    await env.DB.batch([
      env.DB.prepare("INSERT INTO briefs (date, markdown_zh, markdown_en, json, at) VALUES ('2026-10-17', '昨', 'y', '{\"new\":[]}', 'x')"),
      env.DB.prepare("INSERT INTO briefs (date, markdown_zh, markdown_en, json, at) VALUES ('2026-10-18', '今', 't', 'not json', 'x')"),
    ]);
    const latest = await (await get('/api/brief')).json<{ date: string; json: unknown }>();
    expect(latest.date).toBe('2026-10-18');
    expect(latest.json).toBeNull();
    const old = await (await get('/api/brief?date=2026-10-17')).json<{ markdown_zh: string; json: unknown }>();
    expect(old.markdown_zh).toBe('昨');
    expect(old.json).toEqual({ new: [] });
  });

  it('404s when there is no brief and 400s on a bad date', async () => {
    expect((await get('/api/brief')).status).toBe(404);
    expect((await get('/api/brief?date=18-10')).status).toBe(400);
  });
});

describe('unknown routes', () => {
  it('returns 404 JSON', async () => {
    const res = await get('/api/nope');
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: 'not found' });
  });
});
