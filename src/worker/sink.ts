import type { Budget } from './budget';

// Collects write statements and commits them in as few D1 round-trips as possible.
// sqlFileSink (backfill) implements the same interface but writes a .sql file instead.
export interface Sink {
  exec(sql: string, params?: unknown[]): void;
  flush(): Promise<void>;
}

// D1 caps bound parameters per batch; 100 statements per batch stays well inside it.
const BATCH_SIZE = 100;

export function d1Sink(db: D1Database, budget: Budget): Sink {
  let pending: D1PreparedStatement[] = [];
  return {
    exec(sql, params = []) {
      pending.push(db.prepare(sql).bind(...(params as (string | number | null)[])));
    },
    async flush() {
      if (pending.length === 0) return;
      const stmts = pending;
      pending = [];
      for (let i = 0; i < stmts.length; i += BATCH_SIZE) {
        budget.countD1();
        await db.batch(stmts.slice(i, i + BATCH_SIZE));
      }
    },
  };
}

function literal(v: unknown): string {
  if (v === null || v === undefined) return 'NULL';
  if (typeof v === 'number') return Number.isFinite(v) ? String(v) : 'NULL';
  if (typeof v === 'boolean') return v ? '1' : '0';
  const s = typeof v === 'string' ? v : JSON.stringify(v);
  // NUL never survives D1's file import (the whole file is rejected), so drop it here.
  return `'${s.replace(/\0/g, '').replace(/'/g, "''")}'`;
}

export interface SqlFileOptions {
  maxBytes?: number; // D1 rejects statements over 100 KB; anything above this goes to onOversize instead of write
  onOversize?: (line: string) => void;
}

// Renders each exec as one complete statement with params inlined, for `wrangler d1 execute --file`.
// Every `?` in the template is a placeholder, so a template must not contain one inside a string literal.
export function sqlFileSink(write: (line: string) => void, options: SqlFileOptions = {}): Sink {
  const encoder = new TextEncoder();
  return {
    exec(sql, params = []) {
      const parts = sql.split('?');
      if (parts.length - 1 !== params.length) {
        throw new Error(`placeholder count ${parts.length - 1} does not match ${params.length} params: ${sql.slice(0, 80)}`);
      }
      let out = parts[0];
      for (let i = 0; i < params.length; i++) out += literal(params[i]) + parts[i + 1];
      const line = `${out};`;
      if (options.maxBytes !== undefined && encoder.encode(line).length > options.maxBytes) {
        (options.onOversize ?? write)(line);
        return;
      }
      write(line);
    },
    async flush() {},
  };
}
