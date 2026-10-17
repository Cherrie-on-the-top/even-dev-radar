import { cloudflareTest, readD1Migrations } from '@cloudflare/vitest-plugin';
import { defineConfig } from 'vitest/config';

// Fake values only. Real secrets come from `wrangler secret put`.
const TEST_VARS = {
  BUDGET_PER_RUN: '40',
  GITHUB_TOKEN: 'test-github-token',
  REDDIT_CLIENT_ID: 'test-reddit-id',
  REDDIT_CLIENT_SECRET: 'test-reddit-secret',
};

export default defineConfig(async () => {
  const migrations = await readD1Migrations('migrations');
  return {
    plugins: [
      cloudflareTest({
        wrangler: { configPath: './wrangler.jsonc' },
        miniflare: { bindings: { ...TEST_VARS, TEST_MIGRATIONS: migrations } },
      }),
    ],
    test: { include: ['test/**/*.test.ts'], setupFiles: ['./test/apply-migrations.ts'] },
  };
});
