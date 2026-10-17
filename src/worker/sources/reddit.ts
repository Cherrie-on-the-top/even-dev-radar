import { getSyncState, type ItemInput, setSyncState, upsertItem, upsertMetric } from '../db';
import { authorHash } from '../hash';
import { UA } from '../keywords';
import { BudgetExhausted, enqueue, RateLimitError } from '../queue';
import type { Ctx, TaskRunner } from './types';

const TOKEN_URL = 'https://www.reddit.com/api/v1/access_token';
const OAUTH = 'https://oauth.reddit.com';
const TOKEN_KEY = 'reddit:token';
const MAX_PAGES = 3;
const REFRESH_WINDOW_DAYS = 7;
const REFRESH_BATCH = 100;

export interface RedditPost {
  id: string;
  name: string;
  title: string;
  selftext: string | null;
  permalink: string;
  author: string;
  created_utc: number;
  score: number;
  num_comments: number;
  upvote_ratio: number | null;
  link_flair_text: string | null;
  subreddit: string;
  url?: string | null;
  is_self?: boolean | null;
}

type Listing = { data: { after: string | null; children: { kind: string; data: RedditPost }[] } };


export async function postToItem(p: RedditPost): Promise<ItemInput> {
  return {
    source: 'reddit',
    externalId: p.name,
    kind: 'post',
    title: p.title,
    body: p.selftext || undefined,
    url: `https://www.reddit.com${p.permalink}`,
    authorHash: await authorHash(p.author),
    createdAt: new Date(p.created_utc * 1000).toISOString(),
    metrics: { score: p.score, num_comments: p.num_comments, upvote_ratio: p.upvote_ratio ?? 0 },
    raw: { id: p.id, subreddit: p.subreddit, link_flair_text: p.link_flair_text, is_self: p.is_self ?? null, url: p.url ?? null },
  };
}

// App-only OAuth token, cached in sync_state as {access_token, expires_at}. force=true skips the cache (after a 401).
export async function getToken(ctx: Ctx, force = false): Promise<string> {
  if (!force) {
    const memo = ctx.cache.get(TOKEN_KEY) as string | undefined;
    if (memo) return memo;
    if (!ctx.budget.take(1)) throw new BudgetExhausted();
    const cached = await getSyncState(ctx.db, TOKEN_KEY);
    if (cached) {
      const { access_token, expires_at } = JSON.parse(cached) as { access_token: string; expires_at: number };
      if (expires_at - 60_000 > ctx.now.getTime()) {
        ctx.cache.set(TOKEN_KEY, access_token);
        return access_token;
      }
    }
  }
  if (!ctx.budget.take(1)) throw new BudgetExhausted();
  const res = await fetch(TOKEN_URL, {
    method: 'POST',
    headers: {
      Authorization: `Basic ${btoa(`${ctx.env.REDDIT_CLIENT_ID}:${ctx.env.REDDIT_CLIENT_SECRET}`)}`,
      'Content-Type': 'application/x-www-form-urlencoded',
      'User-Agent': UA,
    },
    body: 'grant_type=client_credentials',
  });
  if (!res.ok) throw new Error(`reddit token ${res.status}`);
  const data = await res.json<{ access_token: string; expires_in: number }>();
  setSyncState(ctx.sink, TOKEN_KEY, JSON.stringify({ access_token: data.access_token, expires_at: ctx.now.getTime() + data.expires_in * 1000 }), true);
  ctx.cache.set(TOKEN_KEY, data.access_token);
  return data.access_token;
}

async function redditGet<T>(ctx: Ctx, path: string): Promise<T> {
  let token = await getToken(ctx);
  for (let attempt = 0; ; attempt++) {
    if (!ctx.budget.take(1)) throw new BudgetExhausted();
    const res = await fetch(`${OAUTH}${path}`, { headers: { Authorization: `Bearer ${token}`, 'User-Agent': UA } });
    if (res.status === 401 && attempt === 0) {
      token = await getToken(ctx, true);
      continue;
    }
    if (res.status === 429) {
      const wait = Number(res.headers.get('x-ratelimit-reset') ?? 600);
      throw new RateLimitError(`reddit rate limit on ${path}`, new Date(ctx.now.getTime() + wait * 1000).toISOString());
    }
    if (!res.ok) throw new Error(`reddit ${res.status} on ${path}`);
    return res.json<T>();
  }
}

async function knownPosts(ctx: Ctx, names: string[]): Promise<Set<string>> {
  if (names.length === 0) return new Set();
  if (!ctx.budget.take(1)) throw new BudgetExhausted();
  const marks = names.map(() => '?').join(',');
  const { results } = await ctx.db
    .prepare(`SELECT external_id FROM items WHERE source = 'reddit' AND external_id IN (${marks})`)
    .bind(...names)
    .all<{ external_id: string }>();
  return new Set(results.map((r) => r.external_id));
}

async function storePosts(ctx: Ctx, posts: RedditPost[]): Promise<void> {
  const fetchedAt = ctx.now.toISOString();
  for (const p of posts) upsertItem(ctx.sink, await postToItem(p), fetchedAt);
}

// Walk /new from the top until we meet a post we already have, at most MAX_PAGES pages.
const reddit_new: TaskRunner = async (task, ctx) => {
  const sub = String(task.payload.sub);
  let after: string | null = null;
  let newest: string | null = null;
  for (let page = 0; page < MAX_PAGES; page++) {
    const listing: Listing = await redditGet<Listing>(ctx, `/r/${sub}/new?limit=100${after ? `&after=${after}` : ''}`);
    const posts = listing.data.children.filter((c) => c.kind === 't3').map((c) => c.data);
    if (posts.length === 0) break;
    newest ??= posts[0].name;
    const known = await knownPosts(
      ctx,
      posts.map((p) => p.name),
    );
    const fresh = posts.filter((p) => !known.has(p.name));
    await storePosts(ctx, fresh);
    if (fresh.length < posts.length || !listing.data.after) break;
    after = listing.data.after;
  }
  if (newest) setSyncState(ctx.sink, `reddit:new:${sub}:newest`, newest, true);
};

// Subreddit search sorted by new; keep only posts created after the stored cursor.
const reddit_search: TaskRunner = async (task, ctx) => {
  const sub = String(task.payload.sub);
  const q = String(task.payload.q);
  const key = `reddit:search:${sub}`;
  if (!ctx.budget.take(1)) throw new BudgetExhausted();
  const cursor = await getSyncState(ctx.db, key);
  const since = cursor ? Date.parse(cursor) / 1000 : 0;
  const listing = await redditGet<Listing>(ctx, `/r/${sub}/search?q=${encodeURIComponent(q)}&restrict_sr=1&sort=new&limit=50`);
  const posts = listing.data.children.filter((c) => c.kind === 't3').map((c) => c.data).filter((p) => p.created_utc > since);
  await storePosts(ctx, posts);
  const newest = Math.max(since, ...posts.map((p) => p.created_utc));
  setSyncState(ctx.sink, key, newest > 0 ? new Date(newest * 1000).toISOString() : null, true);
};

// Re-read score/comments for posts from the last 7 days, 100 per /api/info call; chains the next slice as a task.
const reddit_refresh: TaskRunner = async (task, ctx) => {
  const offset = Number(task.payload.offset ?? 0);
  const since = new Date(ctx.now.getTime() - REFRESH_WINDOW_DAYS * 86_400_000).toISOString();
  if (!ctx.budget.take(1)) throw new BudgetExhausted();
  const { results } = await ctx.db
    .prepare("SELECT external_id FROM items WHERE source = 'reddit' AND created_at >= ? ORDER BY created_at DESC LIMIT ? OFFSET ?")
    .bind(since, REFRESH_BATCH, offset)
    .all<{ external_id: string }>();
  if (results.length === 0) return;

  const listing = await redditGet<Listing>(ctx, `/api/info?id=${results.map((r) => r.external_id).join(',')}`);
  const date = ctx.now.toISOString().slice(0, 10);
  for (const { data: p } of listing.data.children) {
    upsertMetric(ctx.sink, { entity: 'reddit', entityId: p.name, date, metric: 'score', value: p.score });
    upsertMetric(ctx.sink, { entity: 'reddit', entityId: p.name, date, metric: 'comments', value: p.num_comments });
    ctx.sink.exec(
      "UPDATE items SET metrics = json_set(COALESCE(metrics, '{}'), '$.score', ?, '$.num_comments', ?, '$.upvote_ratio', ?), fetched_at = ? WHERE source = 'reddit' AND external_id = ?",
      [p.score, p.num_comments, p.upvote_ratio ?? 0, ctx.now.toISOString(), p.name],
    );
  }
  if (results.length === REFRESH_BATCH) {
    enqueue(ctx.sink, 'reddit_refresh', { offset: offset + REFRESH_BATCH }, task.priority, undefined, `offset:${offset + REFRESH_BATCH}`);
  }
};

export const redditRunners = { reddit_new, reddit_search, reddit_refresh } satisfies Record<string, TaskRunner>;
