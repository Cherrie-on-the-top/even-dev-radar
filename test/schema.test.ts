import { env } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';

const TABLES = ['items', 'projects', 'classifications', 'demand_signals', 'metric_daily', 'briefs', 'taxonomies', 'sync_state', 'fetch_queue'];

describe('schema', () => {
  it('creates all nine tables', async () => {
    const { results } = await env.DB.prepare("SELECT name FROM sqlite_master WHERE type='table'").all<{ name: string }>();
    const names = results.map((r) => r.name);
    for (const t of TABLES) expect(names, `missing table ${t}`).toContain(t);
  });

  it('indexes fetch_queue for draining', async () => {
    const { results } = await env.DB.prepare("SELECT name FROM sqlite_master WHERE type='index' AND tbl_name='fetch_queue'").all<{ name: string }>();
    expect(results.length).toBeGreaterThan(0);
  });
});
