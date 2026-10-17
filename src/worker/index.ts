import type { Env } from './env';

export default {
  async fetch(): Promise<Response> {
    return new Response('ok');
  },
  async scheduled(): Promise<void> {},
} satisfies ExportedHandler<Env>;
