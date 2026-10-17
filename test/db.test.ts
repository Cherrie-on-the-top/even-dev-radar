import { env } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import { Budget } from '../src/worker/budget';
import { getItem, getSyncState, setSyncState, upsertItem, upsertMetric } from '../src/worker/db';
import { d1Sink } from '../src/worker/sink';

const base = {
  source: 'github',
  externalId: 'owner/repo',
  kind: 'repo',
  url: 'https://github.com/owner/repo',
  createdAt: '2026-01-01T00:00:00Z',
  metrics: { stars: 1 },
  raw: { a: 1 },
};

describe('upsertItem', () => {
  it('keeps one row per (source, external_id) and refreshes title and fetched_at', async () => {
    const sink = d1Sink(env.DB, new Budget(10));
    upsertItem(sink, { ...base, title: 'first' }, '2026-10-17T01:00:00Z');
    upsertItem(sink, { ...base, title: 'second' }, '2026-10-17T02:00:00Z');
    await sink.flush();

    const { results } = await env.DB.prepare('SELECT * FROM items').all<{ title: string; fetched_at: string }>();
    expect(results).toHaveLength(1);
    expect(results[0].title).toBe('second');
    expect(results[0].fetched_at).toBe('2026-10-17T02:00:00Z');
  });

  it('keeps an existing body when the new input has none', async () => {
    const sink = d1Sink(env.DB, new Budget(10));
    upsertItem(sink, { ...base, title: 't', body: 'README text' });
    upsertItem(sink, { ...base, title: 't2' });
    await sink.flush();
    const row = await getItem(env.DB, 'github', 'owner/repo');
    expect(row?.body).toBe('README text');
    expect(row?.title).toBe('t2');
  });

  it('getItem returns null when missing', async () => {
    expect(await getItem(env.DB, 'github', 'nope')).toBeNull();
  });
});

describe('upsertMetric', () => {
  it('overwrites the value for the same key', async () => {
    const sink = d1Sink(env.DB, new Budget(10));
    const key = { entity: 'repo', entityId: 'owner/repo', date: '2026-10-17', metric: 'stars' };
    upsertMetric(sink, { ...key, value: 1 });
    upsertMetric(sink, { ...key, value: 5 });
    await sink.flush();
    const { results } = await env.DB.prepare('SELECT value FROM metric_daily').all<{ value: number }>();
    expect(results).toEqual([{ value: 5 }]);
  });
});

describe('sync_state', () => {
  it('stores value, keeps last_ok on failure, and clears last_error on success', async () => {
    const sink = d1Sink(env.DB, new Budget(10));
    setSyncState(sink, 'cursor', 'abc', true);
    await sink.flush();
    expect(await getSyncState(env.DB, 'cursor')).toBe('abc');

    setSyncState(sink, 'cursor', null, false, 'boom');
    await sink.flush();
    const row = await env.DB.prepare('SELECT * FROM sync_state WHERE key = ?').bind('cursor').first<{ value: string; last_ok: string | null; last_error: string | null }>();
    expect(row?.value).toBe('abc');
    expect(row?.last_ok).not.toBeNull();
    expect(row?.last_error).toBe('boom');

    setSyncState(sink, 'cursor', 'def', true);
    await sink.flush();
    const row2 = await env.DB.prepare('SELECT * FROM sync_state WHERE key = ?').bind('cursor').first<{ value: string; last_error: string | null }>();
    expect(row2?.value).toBe('def');
    expect(row2?.last_error).toBeNull();
  });
});

describe('d1Sink', () => {
  it('flush counts one D1 call, never external budget, and is a no-op when empty', async () => {
    const budget = new Budget(3);
    const sink = d1Sink(env.DB, budget);
    await sink.flush();
    expect(budget.d1Calls).toBe(0);
    setSyncState(sink, 'k', 'v', true);
    await sink.flush();
    expect(budget.d1Calls).toBe(1);
    expect(budget.used).toBe(0);
  });
});
