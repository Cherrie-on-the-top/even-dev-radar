import { handleApi } from './api';
import type { Env } from './env';
import { runScheduled } from './scheduled';

export default {
  async fetch(req, env): Promise<Response> {
    if (new URL(req.url).pathname.startsWith('/api/')) return handleApi(req, env);
    return env.ASSETS.fetch(req);
  },
  async scheduled(event, env, ctx): Promise<void> {
    ctx.waitUntil(runScheduled(env, new Date(event.scheduledTime)));
  },
} satisfies ExportedHandler<Env>;
