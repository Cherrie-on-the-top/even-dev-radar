import { upsertMetric } from '../db';
import { UA } from '../keywords';
import { BudgetExhausted } from '../queue';
import type { TaskRunner } from './types';

// The public invite is the only thing Discord exposes without a bot in the server: member and online counts.
const INVITE_URL = 'https://discord.com/api/v9/invites/AZc3by2v9J?with_counts=true';
const ENTITY_ID = 'even-realities';

const discord_count: TaskRunner = async (_task, ctx) => {
  if (!ctx.budget.take(1)) throw new BudgetExhausted();
  const res = await fetch(INVITE_URL, { headers: { Accept: 'application/json', 'User-Agent': UA } });
  if (!res.ok) throw new Error(`discord ${res.status}`);
  const data = await res.json<{ approximate_member_count: number; approximate_presence_count: number }>();
  const date = ctx.now.toISOString().slice(0, 10);
  upsertMetric(ctx.sink, { entity: 'discord', entityId: ENTITY_ID, date, metric: 'members', value: data.approximate_member_count });
  upsertMetric(ctx.sink, { entity: 'discord', entityId: ENTITY_ID, date, metric: 'online', value: data.approximate_presence_count });
};

export const discordRunners = { discord_count } satisfies Record<string, TaskRunner>;
