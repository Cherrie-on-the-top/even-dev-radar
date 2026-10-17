import type { Env } from './env';
import { runScheduled } from './scheduled';

export default {
  async fetch(): Promise<Response> {
    return new Response('ok');
  },
  async scheduled(event, env, ctx): Promise<void> {
    ctx.waitUntil(runScheduled(env, new Date(event.scheduledTime)));
  },
} satisfies ExportedHandler<Env>;
