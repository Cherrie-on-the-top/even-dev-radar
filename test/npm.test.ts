import { env } from 'cloudflare:test';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Budget } from '../src/worker/budget';
import { d1Sink } from '../src/worker/sink';
import { isDownloadDay, isRelevant, npmRunners, pkgToItem } from '../src/worker/sources/npm';
import type { Ctx } from '../src/worker/sources/types';
import downloads from './fixtures/npm-downloads.json';
import search from './fixtures/npm-search.json';
import { mockFetch } from './mock-fetch';

afterEach(() => vi.restoreAllMocks());

function ctx(now = '2026-10-17T09:00:00Z'): Ctx {
  const budget = new Budget(40);
  return { env, db: env.DB, sink: d1Sink(env.DB, budget), budget, cache: new Map(), now: new Date(now) };
}
const task = (kind: string, payload: Record<string, unknown>) => ({ id: 1, kind, payload, priority: 0 });
const pkg = (name: string, description = '', keywords: string[] = []) => ({ package: { name, description, keywords, date: '2026-01-01T00:00:00Z', links: {} } });

describe('isRelevant', () => {
  it('drops packages that only match by accident', () => {
    expect(isRelevant(pkg('is-even', 'Return true if the given number is even'))).toBe(false);
    expect(isRelevant(pkg('left-pad'))).toBe(false);
  });
  it('keeps official and clearly related packages', () => {
    expect(isRelevant(pkg('@evenrealities/pretext'))).toBe(true);
    expect(isRelevant(pkg('g2-kit', 'Drawn UI for Even Realities G2 Hub plugins'))).toBe(true);
    expect(isRelevant(pkg('foo', '', ['evenhub']))).toBe(true);
  });
});

describe('pkgToItem', () => {
  it('maps a search object and extracts the GitHub repo', () => {
    const item = pkgToItem(search.objects[2]);
    expect(item.source).toBe('npm');
    expect(item.externalId).toBe('@evenrealities/evenhub-simulator');
    expect(item.kind).toBe('package');
    expect(item.url).toBe('https://www.npmjs.com/package/@evenrealities/evenhub-simulator');
    expect(item.createdAt).toBe(search.objects[2].package.date);
    expect(item.metrics.weekly).toBe(search.objects[2].downloads.weekly);
    expect((item.raw as { repo_full_name: string | null }).repo_full_name).toBe('even-realities/evenhub-simulator');
    expect((pkgToItem(search.objects[0]).raw as { repo_full_name: string | null }).repo_full_name).toBeNull();
  });
});

describe('npm_search', () => {
  it('upserts relevant packages and queues downloads for official ones', async () => {
    mockFetch([{ url: (u) => u.startsWith('https://registry.npmjs.org/-/v1/search?'), body: search }]);
    const c = ctx();
    await npmRunners.npm_search(task('npm_search', { q: 'evenrealities' }), c);
    await c.sink.flush();
    const { results } = await env.DB.prepare("SELECT kind FROM items WHERE source = 'npm'").all<{ kind: string }>();
    expect(results).toHaveLength(3);
    expect(results.every((r) => r.kind === 'package')).toBe(true);
    const q = await env.DB.prepare("SELECT COUNT(*) AS n FROM fetch_queue WHERE kind = 'npm_downloads'").first<{ n: number }>();
    expect(q?.n).toBe(3);
  });

  it('queues a community package on exactly one day out of three', () => {
    const days = ['2026-10-17', '2026-10-18', '2026-10-19'].map((d) => isDownloadDay('g2-kit', new Date(`${d}T09:00:00Z`)));
    expect(days.filter(Boolean)).toHaveLength(1);
    expect(isDownloadDay('@evenrealities/pretext', new Date('2026-10-17T09:00:00Z'))).toBe(true);
    expect(isDownloadDay('@evenrealities/pretext', new Date('2026-10-18T09:00:00Z'))).toBe(true);
  });
});

describe('npm_downloads', () => {
  it('writes one metric_daily row with the fixture value', async () => {
    mockFetch([{ url: 'https://api.npmjs.org/downloads/point/last-day/@evenrealities/even_hub_sdk', body: downloads }]);
    const c = ctx();
    await npmRunners.npm_downloads(task('npm_downloads', { name: '@evenrealities/even_hub_sdk' }), c);
    await c.sink.flush();
    const { results } = await env.DB.prepare('SELECT entity, entity_id, date, metric, value FROM metric_daily').all();
    expect(results).toEqual([{ entity: 'npm', entity_id: '@evenrealities/even_hub_sdk', date: downloads.end, metric: 'downloads_day', value: downloads.downloads }]);
  });
});
