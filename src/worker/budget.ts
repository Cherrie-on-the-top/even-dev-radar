// Subrequest budget for one cron invocation. Every fetch() and every D1 call counts;
// the free plan allows 50 per invocation, BUDGET_PER_RUN keeps a safety margin below that.
export class Budget {
  #used = 0;
  constructor(readonly limit: number) {}

  get used(): number {
    return this.#used;
  }

  get left(): number {
    return this.limit - this.#used;
  }

  // Reserve n units. Returns false (and deducts nothing) when fewer than n are left.
  take(n = 1): boolean {
    if (this.left < n) return false;
    this.#used += n;
    return true;
  }

  reset(): void {
    this.#used = 0;
  }
}
