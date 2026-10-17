import { type ItemInput, upsertItem, upsertMetric } from '../db';
import { MAIN_KEYWORDS, UA, WEEKLY_KEYWORDS } from '../keywords';
import { BudgetExhausted, enqueue } from '../queue';
import type { Ctx, TaskRunner } from './types';

const REGISTRY = 'https://registry.npmjs.org';
const DOWNLOADS = 'https://api.npmjs.org/downloads/point/last-day';
const OFFICIAL_SCOPE = '@evenrealities/';

export interface NpmSearchObject {
  package: {
    name: string;
    version?: string;
    description?: string;
    keywords?: string[];
    date: string;
    links?: { npm?: string; homepage?: string; repository?: string };
    publisher?: { username?: string };
  };
  downloads?: { weekly?: number; monthly?: number };
}

// Search terms without their quotes, plus the spellings people use in package metadata.
const NEEDLES = [...MAIN_KEYWORDS, ...WEEKLY_KEYWORDS].map((k) => k.replace(/"/g, '').toLowerCase()).concat(['evenrealities', 'even-realities', 'even-hub', 'even-g1', 'even-g2']);

// Keep official packages and anything whose name/description/keywords mention the product; drops `is-even` and friends.
export function isRelevant(obj: NpmSearchObject): boolean {
  const p = obj.package;
  if (p.name.startsWith(OFFICIAL_SCOPE)) return true;
  const text = `${p.name} ${p.description ?? ''} ${(p.keywords ?? []).join(' ')}`.toLowerCase();
  return NEEDLES.some((n) => text.includes(n));
}

export function repoFullName(repository: string | undefined): string | null {
  if (!repository) return null;
  const m = /github\.com[/:]([^/\s]+)\/([^/\s#?]+?)(?:\.git)?(?:[/#?]|$)/i.exec(repository);
  return m ? `${m[1]}/${m[2]}`.toLowerCase() : null;
}

export function pkgToItem(obj: NpmSearchObject): ItemInput {
  const p = obj.package;
  return {
    source: 'npm',
    externalId: p.name,
    kind: 'package',
    title: p.name,
    body: p.description,
    url: `https://www.npmjs.com/package/${p.name}`,
    authorHash: p.publisher?.username,
    createdAt: p.date,
    metrics: { weekly: obj.downloads?.weekly ?? 0, monthly: obj.downloads?.monthly ?? 0 },
    raw: {
      name: p.name,
      version: p.version ?? null,
      description: p.description ?? null,
      keywords: p.keywords ?? [],
      links: p.links ?? {},
      publisher: p.publisher?.username ?? null,
      repo_full_name: repoFullName(p.links?.repository),
    },
  };
}

function hash(s: string): number {
  let h = 5381;
  for (let i = 0; i < s.length; i++) h = (h * 33 + s.charCodeAt(i)) >>> 0;
  return h;
}

// Official packages get a downloads point every day; community packages every third day, spread by name.
export function isDownloadDay(name: string, now: Date): boolean {
  if (name.startsWith(OFFICIAL_SCOPE)) return true;
  const start = Date.UTC(now.getUTCFullYear(), 0, 1);
  const dayOfYear = Math.floor((now.getTime() - start) / 86_400_000);
  return hash(name) % 3 === dayOfYear % 3;
}

async function getJson<T>(ctx: Ctx, url: string): Promise<{ status: number; data: T | null }> {
  if (!ctx.budget.take(1)) throw new BudgetExhausted();
  const res = await fetch(url, { headers: { Accept: 'application/json', 'User-Agent': UA } });
  if (res.status === 404) return { status: 404, data: null };
  if (!res.ok) throw new Error(`npm ${res.status} on ${url}`);
  return { status: res.status, data: await res.json<T>() };
}

const npm_search: TaskRunner = async (task, ctx) => {
  const q = String(task.payload.q);
  const { data } = await getJson<{ objects: NpmSearchObject[] }>(ctx, `${REGISTRY}/-/v1/search?text=${encodeURIComponent(q)}&size=50`);
  const items = (data?.objects ?? []).filter(isRelevant).map(pkgToItem);
  if (items.length === 0) return;

  if (!ctx.budget.take(1)) throw new BudgetExhausted();
  const marks = items.map(() => '?').join(',');
  const { results } = await ctx.db
    .prepare(`SELECT external_id FROM items WHERE source = 'npm' AND external_id IN (${marks})`)
    .bind(...items.map((i) => i.externalId))
    .all<{ external_id: string }>();
  const known = new Set(results.map((r) => r.external_id));

  const fetchedAt = ctx.now.toISOString();
  for (const item of items) {
    upsertItem(ctx.sink, item, fetchedAt);
    if (!known.has(item.externalId) || isDownloadDay(item.externalId, ctx.now)) {
      enqueue(ctx.sink, 'npm_downloads', { name: item.externalId }, 55, undefined, item.externalId);
    }
  }
};

const npm_downloads: TaskRunner = async (task, ctx) => {
  const name = String(task.payload.name);
  const { data } = await getJson<{ downloads: number; end: string }>(ctx, `${DOWNLOADS}/${name}`);
  if (!data) return; // 404: package too new to have a downloads point
  upsertMetric(ctx.sink, { entity: 'npm', entityId: name, date: data.end, metric: 'downloads_day', value: data.downloads });
  ctx.sink.exec("UPDATE items SET metrics = json_set(COALESCE(metrics, '{}'), '$.downloads_day', ?) WHERE source = 'npm' AND external_id = ?", [data.downloads, name]);
};

export const npmRunners = { npm_search, npm_downloads } satisfies Record<string, TaskRunner>;
