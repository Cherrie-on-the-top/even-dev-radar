import { Budget } from './budget';
import { setSyncState } from './db';
import type { Env } from './env';
import { linkProjects } from './projects';
import { BudgetExhausted, drain, seedDaily } from './queue';
import { d1Sink } from './sink';
import { runners } from './sources';
import type { Ctx } from './sources/types';

// The free plan allows 5 cron triggers per account, so one expression (*/15 9-10 UTC) covers the day; projects are
// linked once, on the 10:00 run. The 10:15-10:45 runs only drain whatever is left in the queue.
const LINK_AT_UTC = { hour: 10, minute: 0 };

// Task kinds are prefixed by their source: gh_* → github, npm_*, reddit_*, hn_*, discord_*.
export function sourceOf(kind: string): string {
  const prefix = kind.split('_')[0];
  return prefix === 'gh' ? 'github' : prefix;
}

export interface RunResult {
  seeded: boolean;
  ran: number;
  skipped: number;
  linked: number;
  budgetUsed: number;
  d1Calls: number;
}

// One cron invocation: plant today's tasks if not done yet, run as many as the budget allows, then bookkeeping.
export async function runScheduled(env: Env, now: Date): Promise<RunResult> {
  const budget = new Budget(Number(env.BUDGET_PER_RUN) || 40);
  const sink = d1Sink(env.DB, budget);
  const seeded = await seedDaily(env.DB, sink, now.toISOString().slice(0, 10), now.getUTCDay());

  const ctx: Ctx = { env, db: env.DB, sink, budget, cache: new Map(), now };
  const { ran, skipped } = await drain(env.DB, sink, budget, async (task) => {
    const run = runners[task.kind];
    if (!run) throw new Error(`no runner for task kind ${task.kind}`);
    const key = `source:${sourceOf(task.kind)}`;
    try {
      await run(task, ctx);
      setSyncState(sink, key, null, true);
    } catch (e) {
      if (!(e instanceof BudgetExhausted)) setSyncState(sink, key, null, false, e instanceof Error ? e.message : String(e));
      throw e;
    }
  });

  let linked = 0;
  if (now.getUTCHours() === LINK_AT_UTC.hour && now.getUTCMinutes() === LINK_AT_UTC.minute) linked = await linkProjects(env.DB, sink);

  const summary = { at: now.toISOString(), seeded, ran, skipped, linked, budgetUsed: budget.used, d1Calls: budget.d1Calls };
  setSyncState(sink, 'cron:last', JSON.stringify(summary), true);
  await sink.flush();
  console.log('cron run', JSON.stringify(summary));
  return { seeded, ran, skipped, linked, budgetUsed: budget.used, d1Calls: budget.d1Calls };
}
