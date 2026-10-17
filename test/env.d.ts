import type { D1Migration } from '@cloudflare/vitest-plugin';
import type { Env as WorkerEnv } from '../src/worker/env';

// `env` from 'cloudflare:test' is typed as Cloudflare.Env; extend it with our bindings plus the test-only migrations list.
declare global {
  namespace Cloudflare {
    interface Env extends WorkerEnv {
      TEST_MIGRATIONS: D1Migration[];
    }
  }
}

