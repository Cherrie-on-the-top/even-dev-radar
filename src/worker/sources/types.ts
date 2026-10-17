import type { Budget } from '../budget';
import type { Env } from '../env';
import type { Task } from '../queue';
import type { Sink } from '../sink';

export interface Ctx {
  env: Env;
  db: D1Database;
  sink: Sink;
  budget: Budget;
  // Per-run memo (e.g. the Reddit token) so one invocation never re-reads D1 for the same key.
  cache: Map<string, unknown>;
  now: Date;
}

export type TaskRunner = (task: Task, ctx: Ctx) => Promise<void>;
