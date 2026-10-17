import { env } from 'cloudflare:test';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Budget } from '../src/worker/budget';
import { getItem, getSyncState } from '../src/worker/db';
import { d1Sink } from '../src/worker/sink';
import { getToken, postToItem, redditRunners } from '../src/worker/sources/reddit';
import type { Ctx } from '../src/worker/sources/types';
import listing from './fixtures/reddit-new.json';
import searchListing from './fixtures/reddit-search.json';
import { type Call, mockFetch, type Route } from './mock-fetch';

afterEach(() => vi.restoreAllMocks());

const TOKEN_URL = 'https://www.reddit.com/api/v1/access_token';
const OAUTH = 'https://oauth.reddit.com';
const tokenRoute = (token = 'tok'): Route => ({ url: TOKEN_URL, method: 'POST', body: { access_token: token, expires_in: 86400 } });
const empty = { kind: 'Listing', data: { after: null, dist: 0, children: [] } };

function ctx(now = '2026-10-17T09:00:00Z'): Ctx {
  const budget = new Budget(40);
  return { env, db: env.DB, sink: d1Sink(env.DB, budget), budget, cache: new Map(), now: new Date(now) };
}
const task = (kind: string, payload: Record<string, unknown>) => ({ id: 1, kind, payload, priority: 0 });
const posts = (calls: Call[]) => calls.filter((c) => c.url === TOKEN_URL).length;
const listings = (calls: Call[]) => calls.filter((c) => c.url.includes('/r/EvenRealities/new')).length;

describe('getToken', () => {
  it('fetches once and then reuses the cached token until it expires', async () => {
    const calls = mockFetch([tokenRoute()]);
    const c = ctx();
    expect(await getToken(c)).toBe('tok');
    await c.sink.flush();
    expect(await getToken(c)).toBe('tok');
    expect(posts(calls)).toBe(1);
    expect(await getToken(c, true)).toBe('tok');
    expect(posts(calls)).toBe(2);
  });
});

describe('postToItem', () => {
  it('maps a post and hashes the author', async () => {
    const p = listing.data.children[2].data;
    const item = await postToItem(p);
    expect(item.source).toBe('reddit');
    expect(item.externalId).toBe('t3_1x80q58');
    expect(item.kind).toBe('post');
    expect(item.url).toBe(`https://www.reddit.com${p.permalink}`);
    expect(item.createdAt).toBe(new Date(p.created_utc * 1000).toISOString());
    expect(item.metrics).toEqual({ score: p.score, num_comments: p.num_comments, upvote_ratio: p.upvote_ratio });
    expect(item.authorHash).toHaveLength(16);
    expect(item.authorHash).not.toBe(p.author);
    expect((item.raw as { subreddit: string }).subreddit).toBe('EvenRealities');
  });
});

describe('reddit_new', () => {
  const routes = (): Route[] => [
    tokenRoute(),
    { url: (u) => u.includes('/r/EvenRealities/new') && u.includes('after='), body: empty },
    { url: (u) => u.includes('/r/EvenRealities/new'), body: listing },
  ];

  it('stores new posts and records the newest fullname as cursor', async () => {
    mockFetch(routes());
    const c = ctx();
    await redditRunners.reddit_new(task('reddit_new', { sub: 'EvenRealities' }), c);
    await c.sink.flush();
    const { results } = await env.DB.prepare("SELECT author_hash FROM items WHERE source = 'reddit'").all<{ author_hash: string }>();
    expect(results).toHaveLength(3);
    expect(results.every((r) => r.author_hash.length === 16)).toBe(true);
    expect(await getSyncState(env.DB, 'reddit:new:EvenRealities:newest')).toBe(listing.data.children[0].data.name);
  });

  it('stops paging as soon as it meets a known post', async () => {
    const calls = mockFetch(routes());
    const c = ctx();
    await redditRunners.reddit_new(task('reddit_new', { sub: 'EvenRealities' }), c);
    await c.sink.flush();
    const before = listings(calls);
    await redditRunners.reddit_new(task('reddit_new', { sub: 'EvenRealities' }), c);
    await c.sink.flush();
    expect(listings(calls) - before).toBe(1);
  });

  it('refreshes the token once on 401 and retries', async () => {
    const calls = mockFetch([
      tokenRoute('stale'),
      { url: (u) => u.includes('/r/EvenRealities/new'), status: 401, body: { message: 'Unauthorized' }, times: 1 },
      ...routes().slice(1),
    ]);
    const c = ctx();
    await redditRunners.reddit_new(task('reddit_new', { sub: 'EvenRealities' }), c);
    await c.sink.flush();
    expect(posts(calls)).toBe(2);
    expect(await getItem(env.DB, 'reddit', 't3_1x8g9yz')).not.toBeNull();
  });
});

describe('reddit_search', () => {
  it('only keeps posts newer than the cursor and advances it', async () => {
    const calls = mockFetch([tokenRoute(), { url: (u) => u.includes('/r/smartglasses/search?'), body: searchListing }]);
    const c = ctx();
    await redditRunners.reddit_search(task('reddit_search', { sub: 'smartglasses', q: 'x' }), c);
    await c.sink.flush();
    const n = await env.DB.prepare("SELECT COUNT(*) AS n FROM items WHERE source = 'reddit'").first<{ n: number }>();
    expect(n?.n).toBe(2);
    const newest = Math.max(...searchListing.data.children.map((ch) => ch.data.created_utc));
    expect(await getSyncState(env.DB, 'reddit:search:smartglasses')).toBe(new Date(newest * 1000).toISOString());
    expect(calls.some((c) => c.url.includes('restrict_sr=1'))).toBe(true);

    await redditRunners.reddit_search(task('reddit_search', { sub: 'smartglasses', q: 'x' }), c);
    await c.sink.flush();
    const { results } = await env.DB.prepare("SELECT COUNT(*) AS n FROM items WHERE source = 'reddit'").all<{ n: number }>();
    expect(results[0].n).toBe(2);
  });
});

describe('reddit_refresh', () => {
  it('updates score for posts from the last 7 days', async () => {
    const c = ctx();
    const p = listing.data.children[2].data;
    const refreshed = { ...listing, data: { ...listing.data, children: [{ kind: 't3', data: { ...p, score: 42, num_comments: 7 } }] } };
    const calls = mockFetch([tokenRoute(), { url: (u) => u.includes('/api/info?id='), body: refreshed }]);
    c.sink.exec("INSERT INTO items (source, external_id, kind, created_at, fetched_at, metrics) VALUES ('reddit', ?, 'post', ?, 'x', '{\"score\":11}')", [p.name, '2026-10-16T00:00:00Z']);
    c.sink.exec("INSERT INTO items (source, external_id, kind, created_at, fetched_at, metrics) VALUES ('reddit', 't3_old', 'post', '2026-01-01T00:00:00Z', 'x', '{}')");
    await c.sink.flush();
    await redditRunners.reddit_refresh(task('reddit_refresh', {}), c);
    await c.sink.flush();
    const row = await getItem(env.DB, 'reddit', p.name);
    expect(JSON.parse(row!.metrics!).score).toBe(42);
    const info = calls.find((c) => c.url.includes('/api/info?id='));
    expect(info?.url).toContain(p.name);
    expect(info?.url).not.toContain('t3_old');
    const m = await env.DB.prepare("SELECT value FROM metric_daily WHERE entity = 'reddit' AND metric = 'score'").first<{ value: number }>();
    expect(m?.value).toBe(42);
  });
});
