import { Database } from 'bun:sqlite';

// The subset of D1Database the Worker code uses, backed by an in-memory SQLite so the backfill can run the
// same source runners on a laptop. Not a full D1: no `raw()`, no `exec()`, metadata is empty.
type Row = Record<string, unknown>;
type Param = string | number | null;

class FakeStatement {
  constructor(
    private readonly db: Database,
    private readonly sql: string,
    private readonly params: Param[] = [],
  ) {}

  bind(...params: unknown[]): FakeStatement {
    return new FakeStatement(this.db, this.sql, params.map((p) => (p === undefined ? null : (p as Param))));
  }

  async all<T = Row>(): Promise<{ results: T[]; success: true; meta: Record<string, never> }> {
    return { results: this.db.query(this.sql).all(...this.params) as T[], success: true, meta: {} };
  }

  async first<T = Row>(): Promise<T | null> {
    return (this.db.query(this.sql).get(...this.params) as T | null) ?? null;
  }

  async run(): Promise<{ success: true; meta: Record<string, never> }> {
    this.db.run(this.sql, this.params);
    return { success: true, meta: {} };
  }
}

export function fakeD1(migrationSql: string[]): D1Database {
  const db = new Database(':memory:');
  for (const sql of migrationSql) db.exec(sql);
  const stub = {
    prepare: (sql: string) => new FakeStatement(db, sql),
    async batch(stmts: FakeStatement[]) {
      const out = [];
      db.exec('BEGIN');
      try {
        for (const s of stmts) out.push(await s.all());
        db.exec('COMMIT');
      } catch (e) {
        db.exec('ROLLBACK');
        throw e;
      }
      return out;
    },
  };
  return stub as unknown as D1Database;
}
