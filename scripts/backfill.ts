// One-time history backfill, run on a laptop: walks each source far deeper than the daily cron can afford and
// writes idempotent SQL files for `wrangler d1 execute even-dev-radar --remote --file backfill/<file>.sql`.
//
//   bun run scripts/backfill.ts --out backfill/ [--only github|npm|reddit|hn]
//
// Secrets come from .dev.vars (GITHUB_TOKEN, REDDIT_CLIENT_ID, REDDIT_CLIENT_SECRET). Applying the files is an
// outward action: ask before running wrangler.
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Budget } from '../src/worker/budget';
import type { Env } from '../src/worker/env';
import { CODE_SEARCH_QUERY, HN_QUERIES, MAIN_KEYWORDS, REDDIT_HOME, REDDIT_QUERY, REDDIT_SUBS, WEEKLY_KEYWORDS } from '../src/worker/keywords';
import { drain, enqueue } from '../src/worker/queue';
import { d1Sink, type Sink, sqlFileSink } from '../src/worker/sink';
import { runners } from '../src/worker/sources';
import type { Ctx } from '../src/worker/sources/types';
import { fakeD1 } from './fake-d1';

const STATEMENTS_PER_FILE = 500;
const MAX_STATEMENT_BYTES = 90 * 1024; // D1 rejects statements over 100 KB
const PAUSE_MS: Record<string, number> = { gh_search: 2100, gh_code_search: 6100 }; // search APIs: 30/min and 10/min
const DEFAULT_PAUSE_MS = 250;

function arg(name: string, fallback?: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : fallback;
}

function loadDevVars(): Record<string, string> {
  try {
    const out: Record<string, string> = {};
    for (const line of readFileSync('.dev.vars', 'utf8').split('\n')) {
      const m = /^\s*([A-Z_]+)\s*=\s*"?(.*?)"?\s*$/.exec(line);
      if (m) out[m[1]] = m[2];
    }
    return out;
  } catch {
    console.warn('no .dev.vars found; sources that need secrets will fail');
    return {};
  }
}

// Writes `<source>-NN.sql`, STATEMENTS_PER_FILE statements each, so a failed apply can be retried per part.
function fileWriter(outDir: string, source: string) {
  let part = 0;
  let lines: string[] = [];
  const flushPart = () => {
    if (lines.length === 0) return;
    part++;
    const path = join(outDir, `${source}-${String(part).padStart(2, '0')}.sql`);
    writeFileSync(path, `${lines.join('\n')}\n`);
    console.log(`  wrote ${path} (${lines.length} statements)`);
    lines = [];
  };
  return {
    write(line: string) {
      lines.push(line);
      if (lines.length >= STATEMENTS_PER_FILE) flushPart();
    },
    close: flushPart,
  };
}

// Statements that must stay local: queue bookkeeping (ids would collide with the live queue) and the Reddit token.
function shouldExport(sql: string, params: unknown[]): boolean {
  if (/\bfetch_queue\b/.test(sql)) return false;
  if (/\bsync_state\b/.test(sql) && params[0] === 'reddit:token') return false;
  return true;
}

function teeSink(local: Sink, file: Sink): Sink {
  return {
    exec(sql, params = []) {
      local.exec(sql, params);
      if (shouldExport(sql, params)) file.exec(sql, params);
    },
    async flush() {
      await local.flush();
      await file.flush();
    },
  };
}

const SEEDS: Record<string, (sink: Sink) => void> = {
  github(sink) {
    for (const q of [...MAIN_KEYWORDS, ...WEEKLY_KEYWORDS]) enqueue(sink, 'gh_search', { q, max_pages: 20 }, 10);
    enqueue(sink, 'gh_code_search', { q: CODE_SEARCH_QUERY }, 20);
  },
  npm(sink) {
    for (const q of [...MAIN_KEYWORDS, ...WEEKLY_KEYWORDS]) enqueue(sink, 'npm_search', { q }, 40);
  },
  reddit(sink) {
    enqueue(sink, 'reddit_new', { sub: REDDIT_HOME, max_pages: 10 }, 15);
    for (const sub of REDDIT_SUBS) enqueue(sink, 'reddit_search', { sub, q: REDDIT_QUERY }, 45);
  },
  hn(sink) {
    for (const q of HN_QUERIES) enqueue(sink, 'hn_search', { q }, 50);
  },
};

async function runSource(source: string, env: Env, db: D1Database, outDir: string): Promise<void> {
  console.log(`== ${source}`);
  const budget = new Budget(Number.POSITIVE_INFINITY);
  const writer = fileWriter(outDir, source);
  const oversize = fileWriter(outDir, `${source}-oversize`);
  const sink = teeSink(
    d1Sink(db, budget),
    sqlFileSink(writer.write, {
      maxBytes: MAX_STATEMENT_BYTES,
      onOversize: (line) => {
        console.warn(`  statement over ${MAX_STATEMENT_BYTES} bytes kept out of the main files (see ${source}-oversize-*.sql)`);
        oversize.write(line);
      },
    }),
  );
  SEEDS[source](sink);
  await sink.flush();

  const ctx: Ctx = { env, db, sink, budget, cache: new Map(), now: new Date() };
  for (;;) {
    ctx.now = new Date();
    const { ran } = await drain(db, sink, budget, async (task) => {
      const run = runners[task.kind];
      if (!run) throw new Error(`no runner for ${task.kind}`);
      process.stdout.write(`  ${task.kind} ${JSON.stringify(task.payload).slice(0, 70)}\n`);
      await run(task, ctx);
      await Bun.sleep(PAUSE_MS[task.kind] ?? DEFAULT_PAUSE_MS);
    });
    const open = await db
      .prepare('SELECT COUNT(*) AS n, MIN(not_before) AS wait FROM fetch_queue WHERE done_at IS NULL AND attempts < 3')
      .first<{ n: number; wait: string | null }>();
    if (!open || open.n === 0) break;
    if (ran === 0) {
      const ms = open.wait ? Math.max(1000, Date.parse(open.wait) - Date.now()) : 1000;
      console.log(`  waiting ${Math.round(ms / 1000)}s for rate limit`);
      await Bun.sleep(ms);
    }
  }
  const failed = await db.prepare('SELECT kind, last_error FROM fetch_queue WHERE done_at IS NULL').all<{ kind: string; last_error: string }>();
  for (const f of failed.results) console.warn(`  gave up: ${f.kind}: ${f.last_error}`);
  writer.close();
  oversize.close();
  const counts = await db.prepare('SELECT source, COUNT(*) AS n FROM items GROUP BY source').all<{ source: string; n: number }>();
  console.log('  items so far:', counts.results.map((r) => `${r.source}=${r.n}`).join(' '));
}

async function main(): Promise<void> {
  const outDir = arg('out', 'backfill/')!;
  const only = arg('only');
  const sources = only ? [only] : ['github', 'npm', 'reddit', 'hn'];
  for (const s of sources) if (!SEEDS[s]) throw new Error(`unknown source ${s}`);
  mkdirSync(outDir, { recursive: true });

  const migrations = readdirSync('migrations')
    .filter((f) => f.endsWith('.sql'))
    .sort()
    .map((f) => readFileSync(join('migrations', f), 'utf8'));
  const db = fakeD1(migrations);
  const vars = loadDevVars();
  const env = { DB: db, BUDGET_PER_RUN: '0', GITHUB_TOKEN: '', REDDIT_CLIENT_ID: '', REDDIT_CLIENT_SECRET: '', ...vars } as unknown as Env;

  for (const s of sources) await runSource(s, env, db, outDir);
}

await main();
