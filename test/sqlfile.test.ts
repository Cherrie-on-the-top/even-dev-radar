import { env } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import { sqlFileSink } from '../src/worker/sink';

describe('sqlFileSink', () => {
  it('renders each exec as one complete statement with inlined, escaped params', async () => {
    const lines: string[] = [];
    const sink = sqlFileSink((l) => lines.push(l));
    sink.exec('INSERT INTO sync_state (key, value, updated_at, last_ok) VALUES (?, ?, ?, ?)', ["it's\nmulti", 3, 'x', null]);
    sink.exec('UPDATE sync_state SET last_error = ? WHERE key = ?', ['50%', "it's\nmulti"]);
    await sink.flush();
    expect(lines).toEqual([
      "INSERT INTO sync_state (key, value, updated_at, last_ok) VALUES ('it''s\nmulti', 3, 'x', NULL);",
      "UPDATE sync_state SET last_error = '50%' WHERE key = 'it''s\nmulti';",
    ]);

    for (const l of lines) await env.DB.prepare(l.slice(0, -1)).run();
    const row = await env.DB.prepare('SELECT value, last_error FROM sync_state').first<{ value: string; last_error: string }>();
    expect(row).toEqual({ value: '3', last_error: '50%' });
  });

  it('drops NUL characters, which the D1 file import cannot parse', () => {
    const lines: string[] = [];
    const sink = sqlFileSink((l) => lines.push(l));
    sink.exec('INSERT INTO t (a) VALUES (?)', ['a\0b\u0000c']);
    expect(lines).toEqual(["INSERT INTO t (a) VALUES ('abc');"]);
  });

  it('routes a statement over the byte limit to onOversize instead of the file', () => {
    const lines: string[] = [];
    const oversize: string[] = [];
    const sink = sqlFileSink((l) => lines.push(l), { maxBytes: 1000, onOversize: (l) => oversize.push(l) });
    sink.exec('INSERT INTO t (a) VALUES (?)', ['x'.repeat(2000)]);
    sink.exec('INSERT INTO t (a) VALUES (?)', ['small']);
    expect(lines).toEqual(["INSERT INTO t (a) VALUES ('small');"]);
    expect(oversize).toHaveLength(1);
  });

  it('refuses a question mark inside a string literal of the template', () => {
    const sink = sqlFileSink(() => {});
    expect(() => sink.exec("INSERT INTO t (a) VALUES ('?')", [])).toThrow(/placeholder/);
  });
});
