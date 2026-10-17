import type { Sink } from './sink';

type GhRow = { id: number; external_id: string; created_at: string | null; updated_at: string | null; full_name: string | null };
type NpmRow = { id: number; external_id: string; created_at: string | null; updated_at: string | null; repo: string | null };

// Build the projects table from items: one project per GitHub repo; an npm package joins the project its
// repository URL points at, or becomes its own `npm:<name>` project. Reddit posts are left to the Routine.
// Idempotent; returns how many projects were created. Costs 3 D1 reads plus the flush.
export async function linkProjects(db: D1Database, sink: Sink): Promise<number> {
  const [slugs, repos, pkgs] = await db.batch([
    db.prepare('SELECT slug FROM projects'),
    db.prepare("SELECT id, external_id, created_at, updated_at, json_extract(raw, '$.full_name') AS full_name FROM items WHERE source = 'github'"),
    db.prepare("SELECT id, external_id, created_at, updated_at, json_extract(raw, '$.repo_full_name') AS repo FROM items WHERE source = 'npm'"),
  ]);
  const existing = new Set((slugs.results as { slug: string }[]).map((r) => r.slug));
  let created = 0;

  const repoSlugs = new Set<string>();
  for (const r of repos.results as GhRow[]) {
    const slug = r.external_id;
    repoSlugs.add(slug);
    const name = (r.full_name ?? r.external_id).split('/').pop() ?? r.external_id;
    sink.exec(
      `INSERT INTO projects (slug, name, url, primary_source, github_item_id, first_seen, last_activity)
       VALUES (?, ?, ?, 'github', ?, ?, ?)
       ON CONFLICT(slug) DO UPDATE SET github_item_id = excluded.github_item_id, last_activity = excluded.last_activity`,
      [slug, name, `https://github.com/${r.full_name ?? r.external_id}`, r.id, r.created_at ?? '', r.updated_at ?? r.created_at],
    );
    if (!existing.has(slug)) created++;
  }

  for (const p of pkgs.results as NpmRow[]) {
    if (p.repo && repoSlugs.has(p.repo)) {
      sink.exec('UPDATE projects SET npm_item_id = ? WHERE slug = ? AND npm_item_id IS NULL', [p.id, p.repo]);
      continue;
    }
    const slug = `npm:${p.external_id}`;
    sink.exec(
      `INSERT INTO projects (slug, name, url, primary_source, npm_item_id, first_seen, last_activity)
       VALUES (?, ?, ?, 'npm', ?, ?, ?)
       ON CONFLICT(slug) DO UPDATE SET npm_item_id = excluded.npm_item_id, last_activity = excluded.last_activity`,
      [slug, p.external_id, `https://www.npmjs.com/package/${p.external_id}`, p.id, p.created_at ?? '', p.updated_at ?? p.created_at],
    );
    if (!existing.has(slug)) created++;
  }

  await sink.flush();
  return created;
}
