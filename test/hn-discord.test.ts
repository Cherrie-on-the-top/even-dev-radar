import { env } from 'cloudflare:test';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Budget } from '../src/worker/budget';
import { getSyncState } from '../src/worker/db';
import { d1Sink } from '../src/worker/sink';
import { discordRunners } from '../src/worker/sources/discord';
import { hnRunners } from '../src/worker/sources/hn';
import type { Ctx } from '../src/worker/sources/types';
import invite from './fixtures/discord-invite.json';
import hn from './fixtures/hn-search.json';
import { mockFetch } from './mock-fetch';

afterEach(() => vi.restoreAllMocks());

function ctx(): Ctx {
  const budget = new Budget(40);
  return { env, db: env.DB, sink: d1Sink(env.DB, budget), budget, cache: new Map(), now: new Date('2026-10-17T09:00:00Z') };
}
const task = (kind: string, payload: Record<string, unknown>) => ({ id: 1, kind, payload, priority: 0 });

describe('hn_search', () => {
  it('stores stories and comments with the right kind and url, and advances the cursor', async () => {
    const calls = mockFetch([{ url: (u) => u.startsWith('https://hn.algolia.com/api/v1/search_by_date?'), body: hn }]);
    const c = ctx();
    await hnRunners.hn_search(task('hn_search', { q: '"even realities"' }), c);
    await c.sink.flush();

    const { results } = await env.DB.prepare("SELECT external_id, kind, url, title, metrics FROM items WHERE source = 'hn' ORDER BY external_id").all<{ external_id: string; kind: string; url: string; title: string | null; metrics: string }>();
    expect(results).toHaveLength(3);
    const story = results.find((r) => r.external_id === '50065994')!;
    expect(story.kind).toBe('story');
    expect(story.url).toBe(hn.hits[0].url);
    expect(JSON.parse(story.metrics)).toEqual({ points: 2, num_comments: 0 });
    const comment = results.find((r) => r.external_id === '49825254')!;
    expect(comment.kind).toBe('comment');
    expect(comment.url).toBe('https://news.ycombinator.com/item?id=49825254');
    expect(comment.title).toBeTruthy();

    const max = Math.max(...hn.hits.map((h) => h.created_at_i));
    expect(await getSyncState(env.DB, 'hn:"even realities"')).toBe(String(max));
    expect(calls[0].url).not.toContain('created_at_i>');

    await hnRunners.hn_search(task('hn_search', { q: '"even realities"' }), c);
    expect(calls[1].url).toContain(`created_at_i%3E${max}`);
  });
});

describe('discord_count', () => {
  it('writes member and online counts for the day', async () => {
    mockFetch([{ url: (u) => u.startsWith('https://discord.com/api/v9/invites/AZc3by2v9J'), body: invite }]);
    const c = ctx();
    await discordRunners.discord_count(task('discord_count', {}), c);
    await c.sink.flush();
    const { results } = await env.DB.prepare("SELECT metric, value, date FROM metric_daily WHERE entity = 'discord' AND entity_id = 'even-realities' ORDER BY metric").all();
    expect(results).toEqual([
      { metric: 'members', value: invite.approximate_member_count, date: '2026-10-17' },
      { metric: 'online', value: invite.approximate_presence_count, date: '2026-10-17' },
    ]);
  });
});
