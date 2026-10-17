import { env } from 'cloudflare:test';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { getSyncState } from '../src/worker/db';
import { runScheduled } from '../src/worker/scheduled';
import { runners } from '../src/worker/sources';
import { mockFetch } from './mock-fetch';

afterEach(() => vi.restoreAllMocks());

const emptyListing = { kind: 'Listing', data: { after: null, dist: 0, children: [] } };

// Every upstream answers with an empty result, so a run exercises seeding, draining and bookkeeping only.
function mockEmptyUpstreams() {
  return mockFetch([
    { url: 'https://www.reddit.com/api/v1/access_token', method: 'POST', body: { access_token: 't', expires_in: 3600 } },
    { url: (u) => u.startsWith('https://oauth.reddit.com/'), body: emptyListing },
    { url: (u) => u.startsWith('https://api.github.com/search/'), body: { total_count: 0, items: [] } },
    { url: 'https://api.github.com/graphql', method: 'POST', body: { data: {} } },
    { url: (u) => u.startsWith('https://registry.npmjs.org/'), body: { total: 0, objects: [] } },
    { url: (u) => u.startsWith('https://hn.algolia.com/'), body: { hits: [] } },
    { url: (u) => u.startsWith('https://discord.com/'), body: { approximate_member_count: 1, approximate_presence_count: 1 } },
  ]);
}

describe('runners registry', () => {
  it('covers every task kind that seedDaily plants', () => {
    for (const kind of ['gh_search', 'gh_code_search', 'gh_repo', 'gh_readme', 'gh_stars_batch', 'npm_search', 'npm_downloads', 'reddit_new', 'reddit_search', 'reddit_refresh', 'hn_search', 'discord_count']) {
      expect(runners[kind], kind).toBeTypeOf('function');
    }
  });
});

describe('runScheduled', () => {
  it('seeds once per day, drains within budget and records the last run', async () => {
    const calls = mockEmptyUpstreams();
    const first = await runScheduled(env, new Date('2026-10-17T09:00:00Z'));
    expect(first.seeded).toBe(true);
    expect(first.budgetUsed).toBe(calls.length);
    expect(first.budgetUsed).toBeLessThanOrEqual(40);
    expect(first.d1Calls).toBeGreaterThan(0);
    expect(first.ran).toBeGreaterThan(0);

    const second = await runScheduled(env, new Date('2026-10-17T09:15:00Z'));
    expect(second.seeded).toBe(false);
    expect(second.budgetUsed).toBeLessThanOrEqual(40);
    expect(first.ran + second.ran).toBe(22);

    expect(await getSyncState(env.DB, 'cron:last')).not.toBeNull();
    const { results } = await env.DB.prepare("SELECT key, last_ok, last_error FROM sync_state WHERE key LIKE 'source:%' ORDER BY key").all<{ key: string; last_ok: string | null; last_error: string | null }>();
    expect(results.map((r) => r.key)).toEqual(['source:discord', 'source:github', 'source:hn', 'source:npm', 'source:reddit']);
    expect(results.every((r) => r.last_ok !== null && r.last_error === null)).toBe(true);
    const failed = await env.DB.prepare('SELECT COUNT(*) AS n FROM fetch_queue WHERE attempts > 0').first<{ n: number }>();
    expect(failed?.n).toBe(0);
  });

  it('marks a task kind without a runner as failed instead of crashing the run', async () => {
    mockEmptyUpstreams();
    await env.DB.prepare("INSERT INTO fetch_queue (kind, payload, priority, created_at) VALUES ('nope', '{}', 1, 'x')").run();
    const r = await runScheduled(env, new Date('2026-10-17T09:00:00Z'));
    expect(r.ran).toBeGreaterThan(0);
    const row = await env.DB.prepare("SELECT attempts, last_error FROM fetch_queue WHERE kind = 'nope'").first<{ attempts: number; last_error: string }>();
    expect(row?.attempts).toBe(1);
    expect(row?.last_error).toMatch(/no runner/);
  });

  it('records a source failure in sync_state', async () => {
    mockFetch([{ url: (u) => u.startsWith('https://discord.com/'), status: 500, body: {} }]);
    await env.DB.prepare("INSERT INTO sync_state (key, value, updated_at) VALUES ('seed:2026-10-17', '1', 'x')").run();
    await env.DB.prepare("INSERT INTO fetch_queue (kind, payload, priority, created_at) VALUES ('discord_count', '{}', 1, 'x')").run();
    await runScheduled(env, new Date('2026-10-17T09:00:00Z'));
    const row = await env.DB.prepare("SELECT last_ok, last_error FROM sync_state WHERE key = 'source:discord'").first<{ last_ok: string | null; last_error: string }>();
    expect(row?.last_ok).toBeNull();
    expect(row?.last_error).toMatch(/discord 500/);
  });

  it('links projects on the last run of the day', async () => {
    mockEmptyUpstreams();
    await env.DB.prepare("INSERT INTO items (source, external_id, kind, title, url, created_at, fetched_at, updated_at, raw) VALUES ('github', 'a/b', 'repo', 'a/b', 'u', 'c', 'f', 'p', '{}')").run();
    await runScheduled(env, new Date('2026-10-17T09:45:00Z'));
    expect((await env.DB.prepare('SELECT COUNT(*) AS n FROM projects').first<{ n: number }>())?.n).toBe(0);
    await runScheduled(env, new Date('2026-10-17T10:00:00Z'));
    expect((await env.DB.prepare('SELECT COUNT(*) AS n FROM projects').first<{ n: number }>())?.n).toBe(1);
  });

  it('does not link again on the spare runs after 10:00', async () => {
    mockEmptyUpstreams();
    await env.DB.prepare("INSERT INTO items (source, external_id, kind, title, url, created_at, fetched_at, updated_at, raw) VALUES ('github', 'a/b', 'repo', 'a/b', 'u', 'c', 'f', 'p', '{}')").run();
    const r = await runScheduled(env, new Date('2026-10-17T10:15:00Z'));
    expect(r.linked).toBe(0);
    expect((await env.DB.prepare('SELECT COUNT(*) AS n FROM projects').first<{ n: number }>())?.n).toBe(0);
  });
});
