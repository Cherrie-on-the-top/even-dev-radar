// External-subrequest budget for one cron invocation: every fetch() takes one unit. The free plan allows 50
// per invocation (BUDGET_PER_RUN keeps a margin below that). Calls to D1 fall under a separate 1,000-per-invocation
// limit, so they are only counted (d1Calls) for reporting, never deducted.
export class Budget {
  #used = 0;
  #d1 = 0;
  constructor(readonly limit: number) {}

  get used(): number {
    return this.#used;
  }

  get d1Calls(): number {
    return this.#d1;
  }

  countD1(): void {
    this.#d1++;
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
    this.#d1 = 0;
  }
}
