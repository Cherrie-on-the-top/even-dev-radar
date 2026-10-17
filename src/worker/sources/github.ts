import { type ItemInput, upsertItem, upsertMetric } from '../db';
import { UA } from '../keywords';
import { BudgetExhausted, enqueue, RateLimitError } from '../queue';
import type { Ctx, TaskRunner } from './types';

const API = 'https://api.github.com';
const PER_PAGE = 50;
const README_LIMIT = 200 * 1024;
const STARS_BATCH = 100;

export interface GhRepo {
  full_name: string;
  html_url: string;
  description: string | null;
  created_at: string;
  pushed_at: string;
  stargazers_count: number;
  forks_count: number;
  watchers_count: number;
  open_issues_count: number;
  language?: string | null;
  topics?: string[];
  homepage?: string | null;
  archived?: boolean;
  fork?: boolean;
  license?: { spdx_id?: string | null } | null;
  owner: { login: string; type?: string };
}

// Only the fields the site and the classifier need; the full search object is ~100 keys.
export function repoToItem(repo: GhRepo): ItemInput {
  return {
    source: 'github',
    externalId: repo.full_name.toLowerCase(),
    kind: 'repo',
    title: repo.full_name,
    body: repo.description ?? undefined,
    url: repo.html_url,
    authorHash: repo.owner.login,
    createdAt: repo.created_at,
    updatedAt: repo.pushed_at,
    metrics: { stars: repo.stargazers_count, forks: repo.forks_count, watchers: repo.watchers_count, open_issues: repo.open_issues_count },
    raw: {
      full_name: repo.full_name,
      description: repo.description,
      language: repo.language ?? null,
      topics: repo.topics ?? [],
      homepage: repo.homepage ?? null,
      archived: repo.archived ?? false,
      fork: repo.fork ?? false,
      license: repo.license?.spdx_id ?? null,
      owner: { login: repo.owner.login, type: repo.owner.type ?? null },
    },
  };
}

async function ghFetch(ctx: Ctx, path: string, init: { accept?: string; method?: string; body?: string } = {}): Promise<Response> {
  if (!ctx.budget.take(1)) throw new BudgetExhausted();
  const res = await fetch(`${API}${path}`, {
    method: init.method ?? 'GET',
    body: init.body,
    headers: {
      Authorization: `Bearer ${ctx.env.GITHUB_TOKEN}`,
      Accept: init.accept ?? 'application/vnd.github+json',
      'User-Agent': UA,
      'X-GitHub-Api-Version': '2022-11-28',
      ...(init.body ? { 'Content-Type': 'application/json' } : {}),
    },
  });
  if (res.status === 403 || res.status === 429) {
    const retryAfter = res.headers.get('retry-after');
    const reset = res.headers.get('x-ratelimit-reset');
    const at = retryAfter ? ctx.now.getTime() + Number(retryAfter) * 1000 : reset ? Number(reset) * 1000 : ctx.now.getTime() + 15 * 60 * 1000;
    throw new RateLimitError(`github rate limit (${res.status}) on ${path}`, new Date(at).toISOString());
  }
  return res;
}

async function ghJson<T>(ctx: Ctx, path: string, init?: { accept?: string; method?: string; body?: string }): Promise<T> {
  const res = await ghFetch(ctx, path, init);
  if (!res.ok) throw new Error(`github ${res.status} on ${path}`);
  return res.json<T>();
}

// One D1 read for the whole page: which of these repos do we already have, and when were they last pushed?
async function knownRepos(ctx: Ctx, ids: string[]): Promise<Map<string, string | null>> {
  const known = new Map<string, string | null>();
  if (ids.length === 0) return known;
  if (!ctx.budget.take(1)) throw new BudgetExhausted();
  const marks = ids.map(() => '?').join(',');
  const { results } = await ctx.db
    .prepare(`SELECT external_id, updated_at FROM items WHERE source = 'github' AND external_id IN (${marks})`)
    .bind(...ids)
    .all<{ external_id: string; updated_at: string | null }>();
  for (const r of results) known.set(r.external_id, r.updated_at);
  return known;
}

// Upsert repos and queue a README fetch for every repo that is new or has been pushed since we last saw it.
async function ingestRepos(ctx: Ctx, repos: GhRepo[]): Promise<void> {
  const items = repos.map(repoToItem);
  const known = await knownRepos(ctx, items.map((i) => i.externalId));
  const fetchedAt = ctx.now.toISOString();
  for (const item of items) {
    upsertItem(ctx.sink, item, fetchedAt);
    const seen = known.has(item.externalId);
    if (!seen || known.get(item.externalId) !== item.updatedAt) {
      enqueue(ctx.sink, 'gh_readme', { full_name: item.title }, 25, undefined, item.externalId);
    }
  }
}

const gh_search: TaskRunner = async (task, ctx) => {
  const q = String(task.payload.q);
  const page = Number(task.payload.page ?? 1);
  const data = await ghJson<{ total_count: number; items: GhRepo[] }>(
    ctx,
    `/search/repositories?q=${encodeURIComponent(q)}&sort=updated&order=desc&per_page=${PER_PAGE}&page=${page}`,
  );
  await ingestRepos(ctx, data.items);
  if (page === 1 && data.total_count > PER_PAGE) {
    enqueue(ctx.sink, 'gh_search', { q, page: 2 }, task.priority, undefined, `${q}#2`);
  }
};

const gh_code_search: TaskRunner = async (task, ctx) => {
  const q = String(task.payload.q);
  const data = await ghJson<{ items: { repository: { full_name: string } }[] }>(ctx, `/search/code?q=${encodeURIComponent(q)}&per_page=100`);
  const names = [...new Set(data.items.map((i) => i.repository.full_name))];
  const known = await knownRepos(
    ctx,
    names.map((n) => n.toLowerCase()),
  );
  for (const name of names) {
    if (!known.has(name.toLowerCase())) enqueue(ctx.sink, 'gh_repo', { full_name: name }, 22, undefined, name.toLowerCase());
  }
};

const gh_repo: TaskRunner = async (task, ctx) => {
  const fullName = String(task.payload.full_name);
  const repo = await ghJson<GhRepo>(ctx, `/repos/${fullName}`);
  await ingestRepos(ctx, [repo]);
};

const gh_readme: TaskRunner = async (task, ctx) => {
  const fullName = String(task.payload.full_name);
  const res = await ghFetch(ctx, `/repos/${fullName}/readme`, { accept: 'application/vnd.github.raw+json' });
  if (res.status === 404) return;
  if (!res.ok) throw new Error(`github ${res.status} on readme ${fullName}`);
  const body = (await res.text()).slice(0, README_LIMIT);
  ctx.sink.exec("UPDATE items SET body = ?, fetched_at = ? WHERE source = 'github' AND external_id = ?", [body, ctx.now.toISOString(), fullName.toLowerCase()]);
};

type StarsNode = { nameWithOwner: string; stargazerCount: number; forkCount: number; pushedAt: string } | null;

// One GraphQL request refreshes stars/forks for up to 100 repos; the next slice is queued as a new task.
const gh_stars_batch: TaskRunner = async (task, ctx) => {
  const offset = Number(task.payload.offset ?? 0);
  if (!ctx.budget.take(1)) throw new BudgetExhausted();
  const { results } = await ctx.db
    .prepare("SELECT external_id FROM items WHERE source = 'github' ORDER BY id LIMIT ? OFFSET ?")
    .bind(STARS_BATCH, offset)
    .all<{ external_id: string }>();
  if (results.length === 0) return;

  const fields = results
    .map((r, i) => {
      const [owner, name] = r.external_id.split('/');
      return `r${i}: repository(owner: ${JSON.stringify(owner)}, name: ${JSON.stringify(name)}) { nameWithOwner stargazerCount forkCount pushedAt }`;
    })
    .join('\n');
  const data = await ghJson<{ data?: Record<string, StarsNode> }>(ctx, '/graphql', { method: 'POST', body: JSON.stringify({ query: `query { ${fields} }` }) });

  const date = ctx.now.toISOString().slice(0, 10);
  results.forEach((r, i) => {
    const node = data.data?.[`r${i}`];
    if (!node) return;
    upsertMetric(ctx.sink, { entity: 'github', entityId: r.external_id, date, metric: 'stars', value: node.stargazerCount });
    upsertMetric(ctx.sink, { entity: 'github', entityId: r.external_id, date, metric: 'forks', value: node.forkCount });
    ctx.sink.exec(
      "UPDATE items SET metrics = json_set(COALESCE(metrics, '{}'), '$.stars', ?, '$.forks', ?), updated_at = ? WHERE source = 'github' AND external_id = ?",
      [node.stargazerCount, node.forkCount, node.pushedAt, r.external_id],
    );
  });
  if (results.length === STARS_BATCH) {
    enqueue(ctx.sink, 'gh_stars_batch', { offset: offset + STARS_BATCH }, task.priority, undefined, `offset:${offset + STARS_BATCH}`);
  }
};

export const ghRunners = { gh_search, gh_code_search, gh_repo, gh_readme, gh_stars_batch } satisfies Record<string, TaskRunner>;
