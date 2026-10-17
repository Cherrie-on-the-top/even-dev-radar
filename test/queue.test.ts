import { env } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import { Budget } from '../src/worker/budget';
import { BudgetExhausted, drain, enqueue, RateLimitError, seedDaily, type Task } from '../src/worker/queue';
import { d1Sink } from '../src/worker/sink';

async function count(where = '1=1'): Promise<number> {
  const row = await env.DB.prepare(`SELECT COUNT(*) AS n FROM fetch_queue WHERE ${where}`).first<{ n: number }>();
  return row?.n ?? 0;
}

describe('Budget', () => {
  it('refuses to take more than is left and does not deduct', () => {
    const b = new Budget(2);
    expect(b.take()).toBe(true);
    expect(b.take(2)).toBe(false);
    expect(b.left).toBe(1);
    expect(b.take()).toBe(true);
    expect(b.used).toBe(2);
  });
});

describe('seedDaily', () => {
  it('does not plant a second copy of a fixed task that is still open', async () => {
    const sink = d1Sink(env.DB, new Budget(50));
    await seedDaily(env.DB, sink, '2026-10-14', 3);
    await seedDaily(env.DB, sink, '2026-10-15', 4);
    expect(await count()).toBe(22);
  });

  it('seeds once per day', async () => {
    const sink = d1Sink(env.DB, new Budget(50));
    expect(await seedDaily(env.DB, sink, '2026-10-14', 3)).toBe(true);
    const n = await count();
    expect(n).toBe(22);
    expect(await seedDaily(env.DB, sink, '2026-10-14', 3)).toBe(false);
    expect(await count()).toBe(n);
  });

  it('adds the weekly keywords on Monday and the star refresh on Sunday', async () => {
    const sink = d1Sink(env.DB, new Budget(50));
    await seedDaily(env.DB, sink, '2026-10-12', 1);
    expect(await count("kind = 'gh_search'")).toBe(10);
    expect(await count("kind = 'gh_stars_batch'")).toBe(0);
    await seedDaily(env.DB, sink, '2026-10-18', 0);
    expect(await count("kind = 'gh_stars_batch'")).toBe(1);
    expect(await count("kind = 'gh_search'")).toBe(10); // Monday's tasks are still open, so Sunday adds none
  });
});

describe('enqueue', () => {
  it('lets a new task in once the open one has used up its attempts', async () => {
    const sink = d1Sink(env.DB, new Budget(50));
    enqueue(sink, 'gh_repo', { full: 'a/b' }, 20, undefined, 'a/b');
    await sink.flush();
    await env.DB.prepare('UPDATE fetch_queue SET attempts = 3').run();
    enqueue(sink, 'gh_repo', { full: 'a/b' }, 20, undefined, 'a/b');
    await sink.flush();
    expect(await count()).toBe(2);
  });

  it('does not duplicate an open task with the same kind and dedupeKey', async () => {
    const sink = d1Sink(env.DB, new Budget(50));
    enqueue(sink, 'gh_repo', { full: 'a/b' }, 20, undefined, 'a/b');
    enqueue(sink, 'gh_repo', { full: 'a/b' }, 20, undefined, 'a/b');
    enqueue(sink, 'gh_repo', { full: 'a/c' }, 20, undefined, 'a/c');
    await sink.flush();
    expect(await count()).toBe(2);
  });
});

describe('drain', () => {
  it('does not spend external budget on its own D1 reads', async () => {
    const budget = new Budget(10);
    const sink = d1Sink(env.DB, budget);
    enqueue(sink, 'x', {}, 1);
    await sink.flush();
    budget.reset();
    await drain(env.DB, sink, budget, async () => {});
    expect(budget.used).toBe(0);
    expect(budget.d1Calls).toBeGreaterThan(0);
  });

  it('stops when fewer than 3 budget units remain', async () => {
    const budget = new Budget(3);
    const sink = d1Sink(env.DB, budget);
    for (const i of [1, 2, 3]) enqueue(sink, 'x', { i }, i);
    await sink.flush();
    budget.reset();

    const seen: Task[] = [];
    const result = await drain(env.DB, sink, budget, async (task, b) => {
      seen.push(task);
      b.take();
    });
    expect(seen.map((t) => t.payload.i)).toEqual([1]);
    expect(result).toEqual({ ran: 1, skipped: 2 });
    expect(await count('done_at IS NOT NULL')).toBe(1);
  });

  it('records a failed attempt and leaves the task open', async () => {
    const budget = new Budget(50);
    const sink = d1Sink(env.DB, budget);
    enqueue(sink, 'x', {}, 1);
    await sink.flush();
    await drain(env.DB, sink, budget, async () => {
      throw new Error('kaboom');
    });
    const row = await env.DB.prepare('SELECT attempts, done_at, last_error FROM fetch_queue').first<{ attempts: number; done_at: string | null; last_error: string }>();
    expect(row).toEqual({ attempts: 1, done_at: null, last_error: 'kaboom' });
  });

  it('defers a rate-limited task to the reset time', async () => {
    const budget = new Budget(50);
    const sink = d1Sink(env.DB, budget);
    enqueue(sink, 'x', {}, 1);
    await sink.flush();
    await drain(env.DB, sink, budget, async () => {
      throw new RateLimitError('github rate limit', '2999-01-01T00:00:00Z');
    });
    const row = await env.DB.prepare('SELECT attempts, not_before FROM fetch_queue').first<{ attempts: number; not_before: string }>();
    expect(row).toEqual({ attempts: 1, not_before: '2999-01-01T00:00:00Z' });
  });

  it('stops without counting an attempt when the budget is exhausted', async () => {
    const budget = new Budget(50);
    const sink = d1Sink(env.DB, budget);
    enqueue(sink, 'x', {}, 1);
    enqueue(sink, 'x', {}, 2);
    await sink.flush();
    const r = await drain(env.DB, sink, budget, async () => {
      throw new BudgetExhausted();
    });
    expect(r).toEqual({ ran: 0, skipped: 2 });
    const row = await env.DB.prepare('SELECT attempts FROM fetch_queue WHERE priority = 1').first<{ attempts: number }>();
    expect(row?.attempts).toBe(0);
  });

  it('skips tasks whose not_before is in the future', async () => {
    const budget = new Budget(50);
    const sink = d1Sink(env.DB, budget);
    enqueue(sink, 'x', { i: 'later' }, 1, '2999-01-01T00:00:00Z');
    enqueue(sink, 'x', { i: 'now' }, 2);
    await sink.flush();
    const seen: unknown[] = [];
    const r = await drain(env.DB, sink, budget, async (t) => {
      seen.push(t.payload.i);
    });
    expect(seen).toEqual(['now']);
    expect(r.ran).toBe(1);
  });
});
