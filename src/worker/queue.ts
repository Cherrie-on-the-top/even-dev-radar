import type { Budget } from './budget';
import { getSyncState, now, setSyncState } from './db';
import { CODE_SEARCH_QUERY, HN_QUERIES, MAIN_KEYWORDS, REDDIT_HOME, REDDIT_QUERY, REDDIT_SUBS, WEEKLY_KEYWORDS } from './keywords';
import type { Sink } from './sink';

export type Task = { id: number; kind: string; payload: Record<string, unknown>; priority: number };

// Thrown by a runner when the upstream API asked us to wait: drain sets not_before to that time.
export class RateLimitError extends Error {
  constructor(message: string, readonly notBefore: string) {
    super(message);
    this.name = 'RateLimitError';
  }
}

// Thrown by a runner when the per-run subrequest budget is gone: drain stops without counting an attempt.
export class BudgetExhausted extends Error {
  constructor() {
    super('subrequest budget exhausted');
    this.name = 'BudgetExhausted';
  }
}

// A task with dedupeKey is skipped when an open task of the same kind (one that can still run) already carries that key.
export function enqueue(sink: Sink, kind: string, payload: Record<string, unknown>, priority: number, notBefore?: string, dedupeKey?: string): void {
  const body = JSON.stringify(dedupeKey === undefined ? payload : { ...payload, dedupeKey });
  if (dedupeKey === undefined) {
    sink.exec('INSERT INTO fetch_queue (kind, payload, priority, not_before, created_at) VALUES (?, ?, ?, ?, ?)', [kind, body, priority, notBefore ?? null, now()]);
    return;
  }
  sink.exec(
    `INSERT INTO fetch_queue (kind, payload, priority, not_before, created_at)
     SELECT ?, ?, ?, ?, ?
     WHERE NOT EXISTS (
       SELECT 1 FROM fetch_queue WHERE kind = ? AND done_at IS NULL AND attempts < 3 AND json_extract(payload, '$.dedupeKey') = ?
     )`,
    [kind, body, priority, notBefore ?? null, now(), kind, dedupeKey],
  );
}

// Plant the day's tasks once. Returns false when the day was already seeded. Flushes the sink.
export async function seedDaily(db: D1Database, sink: Sink, date: string, weekday: number): Promise<boolean> {
  const key = `seed:${date}`;
  if ((await getSyncState(db, key)) !== null) return false;

  // Each fixed task is deduped on its own payload: a day the queue did not finish must not double the backlog.
  const plant = (kind: string, payload: Record<string, unknown>, priority: number) => enqueue(sink, kind, payload, priority, undefined, JSON.stringify(payload));
  for (const q of MAIN_KEYWORDS) plant('gh_search', { q }, 10);
  if (weekday === 1) for (const q of WEEKLY_KEYWORDS) plant('gh_search', { q }, 10);
  plant('reddit_new', { sub: REDDIT_HOME }, 15);
  plant('gh_code_search', { q: CODE_SEARCH_QUERY }, 20);
  if (weekday === 0) plant('gh_stars_batch', {}, 30);
  for (const q of MAIN_KEYWORDS) plant('npm_search', { q }, 40);
  for (const sub of REDDIT_SUBS) plant('reddit_search', { sub, q: REDDIT_QUERY }, 45);
  for (const q of HN_QUERIES) plant('hn_search', { q }, 50);
  plant('reddit_refresh', {}, 60);
  plant('discord_count', {}, 70);
  setSyncState(sink, key, date, true);
  await sink.flush();
  return true;
}

const MAX_ATTEMPTS = 3;
// A task may need up to three external requests (Reddit: token, request, one retry after 401).
const RESERVE = 3;

type QueueRow = { id: number; kind: string; payload: string; priority: number };

// Run open tasks in priority order until the budget would drop below the reserve.
export async function drain(
  db: D1Database,
  sink: Sink,
  budget: Budget,
  runner: (task: Task, budget: Budget) => Promise<void>,
): Promise<{ ran: number; skipped: number }> {
  budget.countD1();
  const { results } = await db
    .prepare(
      `SELECT id, kind, payload, priority FROM fetch_queue
       WHERE done_at IS NULL AND (not_before IS NULL OR not_before <= ?) AND attempts < ?
       ORDER BY priority, id`,
    )
    .bind(now(), MAX_ATTEMPTS)
    .all<QueueRow>();

  let ran = 0;
  let skipped = 0;
  let stopped = false;
  for (const row of results) {
    if (stopped || budget.left < RESERVE) {
      skipped++;
      continue;
    }
    const task: Task = { id: row.id, kind: row.kind, payload: JSON.parse(row.payload), priority: row.priority };
    try {
      await runner(task, budget);
      sink.exec('UPDATE fetch_queue SET done_at = ?, last_error = NULL WHERE id = ?', [now(), task.id]);
      ran++;
    } catch (e) {
      const msg = (e instanceof Error ? e.message : String(e)).slice(0, 500);
      if (e instanceof BudgetExhausted) {
        sink.exec('UPDATE fetch_queue SET last_error = ? WHERE id = ?', [msg, task.id]);
        stopped = true;
        skipped++;
        continue;
      }
      const notBefore = e instanceof RateLimitError ? e.notBefore : null;
      sink.exec('UPDATE fetch_queue SET attempts = attempts + 1, last_error = ?, not_before = COALESCE(?, not_before) WHERE id = ?', [msg, notBefore, task.id]);
    }
  }
  await sink.flush();
  return { ran, skipped };
}
