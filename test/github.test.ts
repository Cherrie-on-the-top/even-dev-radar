import { env } from 'cloudflare:test';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Budget } from '../src/worker/budget';
import { getItem } from '../src/worker/db';
import { enqueue, RateLimitError } from '../src/worker/queue';
import { d1Sink } from '../src/worker/sink';
import { ghRunners, repoToItem } from '../src/worker/sources/github';
import type { Ctx } from '../src/worker/sources/types';
import codeSearch from './fixtures/github-code-search.json';
import graphql from './fixtures/github-graphql.json';
import readme from './fixtures/github-readme.txt?raw';
import search from './fixtures/github-search.json';
import { mockFetch } from './mock-fetch';

afterEach(() => vi.restoreAllMocks());

function ctx(limit = 40): Ctx {
  const budget = new Budget(limit);
  return { env, db: env.DB, sink: d1Sink(env.DB, budget), budget, cache: new Map(), now: new Date('2026-10-17T09:00:00Z') };
}
const GH = 'https://api.github.com';
const task = (kind: string, payload: Record<string, unknown>) => ({ id: 1, kind, payload, priority: 0 });

async function queueCount(kind: string): Promise<number> {
  const row = await env.DB.prepare('SELECT COUNT(*) AS n FROM fetch_queue WHERE kind = ?').bind(kind).first<{ n: number }>();
  return row?.n ?? 0;
}

describe('repoToItem', () => {
  it('maps a search result to an item', () => {
    const item = repoToItem(search.items[2]);
    expect(item.source).toBe('github');
    expect(item.externalId).toBe('thatcrispytoast/g2-claude-remote');
    expect(item.kind).toBe('repo');
    expect(item.title).toBe('ThatCrispyToast/g2-claude-remote');
    expect(item.metrics.stars).toBe(5);
    expect(item.createdAt).toBe(search.items[2].created_at);
    expect(item.updatedAt).toBe(search.items[2].pushed_at);
    expect(item.authorHash).toBe('ThatCrispyToast');
  });
});

describe('gh_search', () => {
  it('upserts repos, queues README fetches and page 2', async () => {
    mockFetch([{ url: (u) => u.startsWith(`${GH}/search/repositories?`), body: search }]);
    const c = ctx();
    await ghRunners.gh_search(task('gh_search', { q: '"even realities"' }), c);
    await c.sink.flush();

    const { results } = await env.DB.prepare("SELECT kind, metrics FROM items WHERE source = 'github'").all<{ kind: string; metrics: string }>();
    expect(results).toHaveLength(3);
    expect(results.every((r) => r.kind === 'repo')).toBe(true);
    expect(results.map((r) => JSON.parse(r.metrics).stars).sort()).toEqual([0, 0, 5]);
    expect(await queueCount('gh_readme')).toBe(3);
    expect(await queueCount('gh_search')).toBe(1);
    const readme = await env.DB.prepare("SELECT priority FROM fetch_queue WHERE kind = 'gh_readme'").first<{ priority: number }>();
    expect(readme?.priority).toBe(80);
    expect(c.budget.used).toBe(1); // one external request; the D1 read is counted separately
    expect(c.budget.d1Calls).toBeGreaterThanOrEqual(1);
  });

  it('does not queue README again for unchanged repos', async () => {
    mockFetch([{ url: (u) => u.startsWith(`${GH}/search/repositories?`), body: search }]);
    const c = ctx();
    await ghRunners.gh_search(task('gh_search', { q: 'x' }), c);
    await c.sink.flush();
    await ghRunners.gh_search(task('gh_search', { q: 'x', page: 2 }), c);
    await c.sink.flush();
    expect(await queueCount('gh_readme')).toBe(3);
  });
});

describe('gh_search refresh of an unchanged repo', () => {
  it('updates metrics and fetched_at but leaves body and raw alone', async () => {
    const changed = { ...search, items: search.items.map((r) => ({ ...r, description: 'EDITED', stargazers_count: 999 })) };
    mockFetch([
      { url: (u) => u.startsWith(`${GH}/search/repositories?`), body: search, times: 1 },
      { url: (u) => u.startsWith(`${GH}/search/repositories?`), body: changed },
    ]);
    const c = ctx();
    await ghRunners.gh_search(task('gh_search', { q: 'x' }), c);
    await c.sink.flush();
    await ghRunners.gh_search(task('gh_search', { q: 'x' }), c);
    await c.sink.flush();
    const row = await getItem(env.DB, 'github', 'thatcrispytoast/g2-claude-remote');
    expect(row?.body).toBe(search.items[2].description);
    expect(JSON.parse(row!.raw!).description).toBe(search.items[2].description);
    expect(JSON.parse(row!.metrics!).stars).toBe(999);
  });
});

describe('gh_readme', () => {
  it('truncates the README to 64 KB of UTF-8, not 64 K characters', async () => {
    mockFetch([{ url: `${GH}/repos/a/b/readme`, body: '汉'.repeat(40_000) }]);
    const c = ctx();
    c.sink.exec("INSERT INTO items (source, external_id, kind, fetched_at) VALUES ('github', 'a/b', 'repo', 'x')");
    await c.sink.flush();
    await ghRunners.gh_readme(task('gh_readme', { full_name: 'a/b' }), c);
    await c.sink.flush();
    const row = await getItem(env.DB, 'github', 'a/b');
    expect(new TextEncoder().encode(row!.body!).length).toBeLessThanOrEqual(64 * 1024);
    expect(row!.body!.length).toBeGreaterThan(20_000);
  });

  it('stores the README body on the item', async () => {
    mockFetch([{ url: `${GH}/repos/jimrandomh/faceclaw/readme`, body: readme }]);
    const c = ctx();
    c.sink.exec("INSERT INTO items (source, external_id, kind, fetched_at) VALUES ('github', 'jimrandomh/faceclaw', 'repo', 'x')");
    await c.sink.flush();
    await ghRunners.gh_readme(task('gh_readme', { full_name: 'jimrandomh/faceclaw' }), c);
    await c.sink.flush();
    const row = await getItem(env.DB, 'github', 'jimrandomh/faceclaw');
    expect(row?.body).toBe(readme);
  });

  it('treats a missing README as success', async () => {
    mockFetch([{ url: `${GH}/repos/a/b/readme`, status: 404, body: { message: 'Not Found' } }]);
    await expect(ghRunners.gh_readme(task('gh_readme', { full_name: 'a/b' }), ctx())).resolves.toBeUndefined();
  });
});

describe('gh_code_search', () => {
  it('queues one gh_repo per unseen repository', async () => {
    mockFetch([{ url: (u) => u.startsWith(`${GH}/search/code?`), body: codeSearch }]);
    const c = ctx();
    await ghRunners.gh_code_search(task('gh_code_search', { q: 'sdk' }), c);
    await c.sink.flush();
    expect(await queueCount('gh_repo')).toBe(1);
  });
});

describe('gh_repo', () => {
  it('upserts the repo and queues its README', async () => {
    mockFetch([{ url: `${GH}/repos/ThatCrispyToast/g2-claude-remote`, body: search.items[2] }]);
    const c = ctx();
    await ghRunners.gh_repo(task('gh_repo', { full_name: 'ThatCrispyToast/g2-claude-remote' }), c);
    await c.sink.flush();
    expect(await getItem(env.DB, 'github', 'thatcrispytoast/g2-claude-remote')).not.toBeNull();
    expect(await queueCount('gh_readme')).toBe(1);
  });
});

describe('gh_stars_batch', () => {
  it('writes stars and forks for each repo and skips missing ones', async () => {
    mockFetch([{ url: `${GH}/graphql`, method: 'POST', body: graphql }]);
    const c = ctx();
    for (const id of ['jimrandomh/faceclaw', 'even-realities/evendemoapp', 'nobody-xyz-123/missing-repo']) {
      c.sink.exec("INSERT INTO items (source, external_id, kind, fetched_at, metrics) VALUES ('github', ?, 'repo', 'x', '{\"stars\":1}')", [id]);
    }
    await c.sink.flush();
    await ghRunners.gh_stars_batch(task('gh_stars_batch', {}), c);
    await c.sink.flush();

    const { results } = await env.DB.prepare("SELECT entity_id, value FROM metric_daily WHERE metric = 'stars' ORDER BY entity_id").all<{ entity_id: string; value: number }>();
    expect(results).toEqual([
      { entity_id: 'even-realities/evendemoapp', value: 475 },
      { entity_id: 'jimrandomh/faceclaw', value: 87 },
    ]);
    const row = await getItem(env.DB, 'github', 'jimrandomh/faceclaw');
    expect(JSON.parse(row!.metrics!)).toEqual({ stars: 87, forks: 22 });
    expect(await queueCount('gh_stars_batch')).toBe(0);
  });
});

describe('rate limits', () => {
  it('throws a RateLimitError carrying x-ratelimit-reset', async () => {
    const reset = Math.floor(Date.now() / 1000) + 600;
    mockFetch([{ url: (u) => u.startsWith(`${GH}/search/repositories?`), status: 403, body: { message: 'API rate limit exceeded' }, headers: { 'x-ratelimit-reset': String(reset) } }]);
    const err = await ghRunners.gh_search(task('gh_search', { q: 'x' }), ctx()).catch((e) => e);
    expect(err).toBeInstanceOf(RateLimitError);
    expect(err.message).toMatch(/rate limit/i);
    expect(err.notBefore).toBe(new Date(reset * 1000).toISOString());
  });

  it('refuses to fetch when the budget is exhausted', async () => {
    const c = ctx(0);
    enqueue(c.sink, 'noop', {}, 1);
    await expect(ghRunners.gh_search(task('gh_search', { q: 'x' }), c)).rejects.toThrow(/budget/i);
  });
});
