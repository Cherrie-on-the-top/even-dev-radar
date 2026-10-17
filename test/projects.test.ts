import { env } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import { Budget } from '../src/worker/budget';
import { linkProjects } from '../src/worker/projects';
import { d1Sink } from '../src/worker/sink';

async function insert(source: string, externalId: string, raw: unknown, createdAt = '2026-01-01T00:00:00Z', updatedAt = '2026-10-01T00:00:00Z'): Promise<void> {
  await env.DB.prepare('INSERT INTO items (source, external_id, kind, title, url, created_at, fetched_at, updated_at, raw) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
    .bind(source, externalId, source === 'github' ? 'repo' : 'package', externalId, `https://x/${externalId}`, createdAt, 'x', updatedAt, JSON.stringify(raw))
    .run();
}

describe('linkProjects', () => {
  it('creates one project per repo, attaches the npm package that points at it, and is idempotent', async () => {
    await insert('github', 'owner/thing', { full_name: 'Owner/Thing' });
    await insert('npm', 'thing-sdk', { repo_full_name: 'owner/thing' });
    await insert('npm', 'lonely-pkg', { repo_full_name: null });

    const budget = new Budget(40);
    const sink = d1Sink(env.DB, budget);
    const created = await linkProjects(env.DB, sink);
    expect(created).toBe(2);

    const { results } = await env.DB.prepare('SELECT slug, name, primary_source, github_item_id, npm_item_id, first_seen, last_activity FROM projects ORDER BY slug').all();
    expect(results).toHaveLength(2);
    const repo = results.find((p) => p.slug === 'owner/thing')!;
    expect(repo.name).toBe('Thing');
    expect(repo.primary_source).toBe('github');
    expect(repo.github_item_id).not.toBeNull();
    expect(repo.npm_item_id).not.toBeNull();
    expect(repo.first_seen).toBe('2026-01-01T00:00:00Z');
    expect(repo.last_activity).toBe('2026-10-01T00:00:00Z');
    const pkg = results.find((p) => p.slug === 'npm:lonely-pkg')!;
    expect(pkg.primary_source).toBe('npm');
    expect(pkg.npm_item_id).not.toBeNull();

    expect(await linkProjects(env.DB, sink)).toBe(0);
    const n = await env.DB.prepare('SELECT COUNT(*) AS n FROM projects').first<{ n: number }>();
    expect(n?.n).toBe(2);
  });

  it('refreshes last_activity when the repo is pushed again', async () => {
    await insert('github', 'owner/thing', {}, '2026-01-01T00:00:00Z', '2026-10-01T00:00:00Z');
    const sink = d1Sink(env.DB, new Budget(40));
    await linkProjects(env.DB, sink);
    await env.DB.prepare("UPDATE items SET updated_at = '2026-10-16T00:00:00Z' WHERE external_id = 'owner/thing'").run();
    await linkProjects(env.DB, sink);
    const row = await env.DB.prepare("SELECT last_activity FROM projects WHERE slug = 'owner/thing'").first<{ last_activity: string }>();
    expect(row?.last_activity).toBe('2026-10-16T00:00:00Z');
  });
});
