import { applyD1Migrations, env } from 'cloudflare:test';
import { beforeEach } from 'vitest';

await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);

// @cloudflare/vitest-plugin 1.x does not roll storage back between tests, so each test starts from empty tables.
const TABLES = ['classifications', 'demand_signals', 'projects', 'items', 'metric_daily', 'briefs', 'taxonomies', 'sync_state', 'fetch_queue'];
beforeEach(async () => {
  await env.DB.batch(TABLES.map((t) => env.DB.prepare(`DELETE FROM ${t}`)));
});
