import { vi } from 'vitest';

export type Route = {
  url: string | RegExp | ((url: string) => boolean);
  method?: string;
  status?: number;
  body: unknown;
  headers?: Record<string, string>;
  times?: number; // after this many hits the route is skipped (lets a test sequence 401 → 200)
};

export type Call = { url: string; init?: RequestInit };

function matches(route: Route, url: string, method: string): boolean {
  if ((route.method ?? 'GET') !== method) return false;
  if (typeof route.url === 'string') return url === route.url;
  if (route.url instanceof RegExp) return route.url.test(url);
  return route.url(url);
}

// Replace global fetch for one test; returns the list of calls made. Unmatched URLs throw.
export function mockFetch(routes: Route[]): Call[] {
  const calls: Call[] = [];
  const hits = new Map<Route, number>();
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const method = (init?.method ?? 'GET').toUpperCase();
    calls.push({ url, init });
    const route = routes.find((r) => matches(r, url, method) && (r.times === undefined || (hits.get(r) ?? 0) < r.times));
    if (!route) throw new Error(`unmatched fetch ${method} ${url}`);
    hits.set(route, (hits.get(route) ?? 0) + 1);
    const body = typeof route.body === 'string' ? route.body : JSON.stringify(route.body);
    return new Response(body, { status: route.status ?? 200, headers: route.headers });
  });
  return calls;
}
