import type { Budget } from '../budget';
import type { Env } from '../env';
import type { Task } from '../queue';
import type { Sink } from '../sink';

export interface Ctx {
  env: Env;
  db: D1Database;
  sink: Sink;
  budget: Budget;
  now: Date;
}

export type TaskRunner = (task: Task, ctx: Ctx) => Promise<void>;
