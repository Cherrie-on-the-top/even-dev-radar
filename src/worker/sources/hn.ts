import { getSyncState, type ItemInput, setSyncState, upsertItem } from '../db';
import { authorHash } from '../hash';
import { UA } from '../keywords';
import { BudgetExhausted } from '../queue';
import type { Ctx, TaskRunner } from './types';

const ALGOLIA = 'https://hn.algolia.com/api/v1/search_by_date';
const BODY_LIMIT = 20 * 1024;

export interface HnHit {
  objectID: string;
  _tags: string[];
  author: string;
  created_at: string;
  created_at_i: number;
  title?: string | null;
  url?: string | null;
  points?: number | null;
  num_comments?: number | null;
  story_id?: number | null;
  story_title?: string | null;
  story_text?: string | null;
  comment_text?: string | null;
}

export async function hitToItem(h: HnHit): Promise<ItemInput> {
  const isStory = h._tags.includes('story');
  const itemUrl = `https://news.ycombinator.com/item?id=${h.objectID}`;
  const body = (isStory ? h.story_text : h.comment_text) ?? undefined;
  return {
    source: 'hn',
    externalId: h.objectID,
    kind: isStory ? 'story' : 'comment',
    title: h.title ?? h.story_title ?? `HN ${isStory ? 'story' : 'comment'} ${h.objectID}`,
    body: body?.slice(0, BODY_LIMIT),
    url: isStory && h.url ? h.url : itemUrl,
    authorHash: await authorHash(h.author),
    createdAt: h.created_at,
    metrics: { points: h.points ?? 0, num_comments: h.num_comments ?? 0 },
    raw: { story_id: h.story_id ?? null, tags: h._tags.filter((t) => !t.startsWith('author_')), hn_url: itemUrl },
  };
}

// Newest-first search over stories and comments; the cursor is the largest created_at_i seen for this query.
const hn_search: TaskRunner = async (task, ctx) => {
  const q = String(task.payload.q);
  const key = `hn:${q}`;
  if (!ctx.budget.take(1)) throw new BudgetExhausted();
  const cursor = await getSyncState(ctx.db, key);
  const filters = cursor ? `&numericFilters=${encodeURIComponent(`created_at_i>${cursor}`)}` : '';
  if (!ctx.budget.take(1)) throw new BudgetExhausted();
  const res = await fetch(`${ALGOLIA}?query=${encodeURIComponent(q)}&tags=${encodeURIComponent('(story,comment)')}${filters}&hitsPerPage=100`, {
    headers: { Accept: 'application/json', 'User-Agent': UA },
  });
  if (!res.ok) throw new Error(`hn ${res.status}`);
  const data = await res.json<{ hits: HnHit[] }>();
  const fetchedAt = ctx.now.toISOString();
  let max = cursor ? Number(cursor) : 0;
  for (const h of data.hits) {
    upsertItem(ctx.sink, await hitToItem(h), fetchedAt);
    if (h.created_at_i > max) max = h.created_at_i;
  }
  setSyncState(ctx.sink, key, max > 0 ? String(max) : null, true);
};

export const hnRunners = { hn_search } satisfies Record<string, TaskRunner>;
