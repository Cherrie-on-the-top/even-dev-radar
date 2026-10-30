# even-dev-radar 第一期：Worker 抓取管线 实施计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 一个部署在 Cloudflare 的 Worker，每天用 5 次 cron、每次 ≤40 个子请求，把 GitHub / npm / Reddit / HN / Discord 上与 Even Realities 相关的条目抓进 D1，并提供只读 API；外加一个本机存量补齐脚本。

**Architecture:** 所有抓取动作都是 `fetch_queue` 里的任务；每次 cron 先播种当天的固定任务，再按优先级消费任务直到子请求预算用完，任务执行中发现的新仓库/新包会追加后续任务（拉 README、查下载量）。每个源是一个模块，只依赖 `fetch` 和一个 `Sink`（写 SQL 的抽象），所以同一份代码在 Worker 里写 D1，在本机脚本里写 SQL 文件。

**Tech Stack:** TypeScript、Cloudflare Workers + D1、wrangler 4.151、vitest + @cloudflare/vitest-pool-workers、Bun（本机脚本与包管理）。沿用 `~/Desktop/atlas` 的工程惯例。

**Spec:** `docs/superpowers/specs/2026-10-17-even-dev-radar-design.md`（§3、§4、§5、§10、§13）

后续两期（不在本计划）：Routine 分类与简报（spec §6–§7），网站（spec §9）。

## Global Constraints

- 每次 cron 调用子请求 ≤ 40，**D1 查询也算子请求**；写库一律 `db.batch()`，一批算一次。
- 关键词主词 6 个：`"even realities"`、`"even g2"`、`evenhub`、`"even hub"`、`@evenrealities`、`even_hub_sdk`；轮询词 4 个：`"even g1"`、`"even r1"`、`"even terminal"`、`.ehpk`（每周一次）。
- `platform` 字段固定 `'even'`。原始响应完整存 `raw`，不删不改。
- 失败任务最多重试 2 次（`attempts ≤ 3`），之后留在队列并写 `last_error`。
- 所有外部请求带 `User-Agent: even-dev-radar/0.1 (+https://glasses.haoli-agi.com)`。
- Reddit 只走 OAuth（`oauth.reddit.com`），公开 `.json` 接口在云端返回 403，不用。
- 时间一律 UTC ISO 字符串；日期键 `YYYY-MM-DD` UTC。
- wrangler 只用项目内 `./node_modules/.bin/wrangler`；`compatibility_date` `2026-10-01`。
- Cloudflare 账号 `6eea0c0db7f7abff29599f723cf4c6c0`；D1 名 `even-dev-radar`；Worker 名 `even-dev-radar`；域名 `glasses.haoli-agi.com`。
- 秘钥只走 `wrangler secret put`：`GITHUB_TOKEN`、`REDDIT_CLIENT_ID`、`REDDIT_CLIENT_SECRET`。本地 `.dev.vars`，不进 git。
- 部署、创建 D1、建 GitHub 仓库是对外动作：先问用户。

## Review Focus

1. 同一天 5 次 cron 中第 2 次起不得重复播种固定任务 —— 测试在 Task 2（`seedDaily` 幂等）。
2. GitHub 搜索结果里 `pushed_at` 没变的仓库不得再次入队 README —— 测试在 Task 3。
3. Reddit token 过期（401）要刷新一次再重试，而不是把任务打成失败 —— 测试在 Task 5。
4. 预算只剩 1 时，需要 2 个子请求的任务（请求 + 写库）必须留到下次，不能执行一半 —— 测试在 Task 2（`drain` 的预算判断）。
5. 存量补齐脚本生成的 SQL 里，README 含单引号和多行文本必须正确转义 —— 测试在 Task 9。

---

### Task 1: 工程骨架与数据库表

**Files:**
- Create: `package.json`, `tsconfig.json`, `wrangler.jsonc`, `vitest.config.ts`, `.gitignore`, `.dev.vars.example`
- Create: `migrations/0001_init.sql`
- Create: `src/worker/env.ts`, `src/worker/index.ts`（先只导出空的 `fetch`/`scheduled`）
- Create: `test/apply-migrations.ts`, `test/env.d.ts`, `test/schema.test.ts`

**Interfaces:**
- Produces: `Env` 类型（`DB: D1Database; GITHUB_TOKEN: string; REDDIT_CLIENT_ID: string; REDDIT_CLIENT_SECRET: string; BUDGET_PER_RUN: string`）；表结构如下。

表（`0001_init.sql`，字段类型写全，索引写全）：
- `items(id INTEGER PK, source TEXT, external_id TEXT, kind TEXT, platform TEXT DEFAULT 'even', title TEXT, body TEXT, url TEXT, author_hash TEXT, created_at TEXT, fetched_at TEXT, updated_at TEXT, metrics TEXT, raw TEXT, UNIQUE(source, external_id))`
- `projects(id INTEGER PK, slug TEXT UNIQUE, name TEXT, url TEXT, primary_source TEXT, github_item_id INTEGER, npm_item_id INTEGER, reddit_item_id INTEGER, first_seen TEXT, last_activity TEXT)`
- `classifications(id, project_id, taxonomy_version TEXT, primary_cat TEXT, scene TEXT, tags TEXT, confidence REAL, by TEXT, reason TEXT, at TEXT)`（本期只建表）
- `demand_signals(id, item_id, want TEXT, primary_cat TEXT, scene TEXT, strength REAL, at TEXT)`（本期只建表）
- `metric_daily(entity TEXT, entity_id TEXT, date TEXT, metric TEXT, value REAL, PRIMARY KEY(entity, entity_id, date, metric))`
- `briefs(date TEXT PK, markdown_zh TEXT, markdown_en TEXT, json TEXT, at TEXT)`（本期只建表）
- `taxonomies(version TEXT PK, json TEXT, at TEXT)`（本期只建表）
- `sync_state(key TEXT PK, value TEXT, updated_at TEXT, last_ok TEXT, last_error TEXT)`
- `fetch_queue(id INTEGER PK, kind TEXT, payload TEXT, priority INTEGER, not_before TEXT, attempts INTEGER DEFAULT 0, last_error TEXT, created_at TEXT, done_at TEXT)`；索引 `(done_at, priority, not_before)`

- [ ] **Step 1: 建目录与配置。** `package.json` 照 atlas 的 scripts（`dev`/`check`/`ship`/`test`/`typecheck`），devDependencies：`@cloudflare/vitest-pool-workers`、`@cloudflare/workers-types`、`typescript`、`vitest`、`wrangler@4.151.1`。`wrangler.jsonc`：name `even-dev-radar`、`account_id`、`workers_dev: false`、`routes` 绑 `glasses.haoli-agi.com`（custom_domain）、`assets.directory ./public` + `run_worker_first ["/api/*"]`、`d1_databases` 绑定 `DB`（`database_id` 先留 `"TBD"`，Task 10 填）、`triggers.crons: ["0,15,30,45 9 * * *", "0 10 * * *"]`（UTC；纽约夏令时 05:00–06:00）、`vars.BUDGET_PER_RUN: "40"`。`vitest.config.ts` 照 atlas：`cloudflareTest` + `readD1Migrations` + `TEST_VARS`。
- [ ] **Step 2: `bun install`；`mkdir -p public && echo ok > public/index.html`（占位，网站期替换）。**
- [ ] **Step 3: 写 `test/schema.test.ts`：** 对 `env.DB` 查 `sqlite_master`，断言 9 张表都存在，且 `fetch_queue` 上有索引。
- [ ] **Step 4: 跑 `bun run test`，预期 FAIL（表不存在）。**
- [ ] **Step 5: 写 `migrations/0001_init.sql` 和 `src/worker/env.ts`、最小 `src/worker/index.ts`（`export default { fetch: () => new Response('ok'), scheduled: async () => {} }`）。**
- [ ] **Step 6: `bun run test` 和 `bun run typecheck`，预期 PASS。**
- [ ] **Step 7: `git init`，提交 `chore: scaffold worker, schema, test harness`。**

### Task 2: 预算、写库抽象、任务队列

**Files:**
- Create: `src/worker/budget.ts`, `src/worker/sink.ts`, `src/worker/db.ts`, `src/worker/queue.ts`
- Test: `test/queue.test.ts`, `test/db.test.ts`

**Interfaces:**
- Produces:
  - `class Budget { constructor(limit: number); take(n?: number): boolean; readonly used: number; readonly left: number }` —— `take` 在剩余不足时返回 false 且不扣。
  - `interface Sink { exec(sql: string, params?: unknown[]): void; flush(): Promise<void> }`；`d1Sink(db: D1Database, budget: Budget): Sink`（`flush` 用 `db.batch` 一次提交，算 1 个子请求）；`sqlFileSink(path: string): Sink`（Task 9 用，这里只定义接口和 d1Sink）。
  - `db.ts`：`upsertItem(sink, item: ItemInput): void`、`upsertMetric(sink, m: {entity,entityId,date,metric,value})`、`setSyncState(sink, key, value, ok: boolean, error?: string)`、`getSyncState(db, key): Promise<string|null>`、`getItem(db, source, externalId): Promise<ItemRow|null>`。`ItemInput = { source, externalId, kind, title, body?, url, authorHash?, createdAt, updatedAt?, metrics: Record<string,number>, raw: unknown }`。upsert 用 `ON CONFLICT(source, external_id) DO UPDATE`，`fetched_at` 每次刷新。
  - `queue.ts`：`type Task = { id: number; kind: string; payload: Record<string, unknown>; priority: number }`；`enqueue(sink, kind, payload, priority, notBefore?: string, dedupeKey?: string)`（`dedupeKey` 存在 payload 里，队列中已有同 kind+dedupeKey 且未完成的就不重复入队）；`seedDaily(db, sink, date, weekday: number): Promise<boolean>`（已播种返回 false）；`drain(db, sink, budget, runner: (task: Task, budget: Budget) => Promise<void>): Promise<{ran: number; skipped: number}>`。
  - `seedDaily` 播种内容（优先级越小越先）：`gh_search` ×6 主词（p10；周一额外 ×4 轮询词）、`gh_code_search` ×1（p20，payload `{q: '"@evenrealities/even_hub_sdk" extension:ts extension:js extension:tsx extension:jsx'}`）、`gh_stars_batch`（仅周日，p30）、`npm_search` ×6（p40）、`reddit_new {sub:'EvenRealities'}`（p15）、`reddit_search` ×4 子版（p45；`smartglasses`、`augmentedreality`、`ClaudeAI`、`LocalLLaMA`，q = `"even g2" OR "even realities"`）、`reddit_refresh`（p60）、`hn_search` ×2（p50）、`discord_count`（p70）。播种标记写 `sync_state` 键 `seed:<date>`。
  - `drain` 规则：取 `done_at IS NULL AND (not_before IS NULL OR not_before <= now) AND attempts < 3`，按 `priority, id`；每个任务执行前要求 `budget.left >= 3`（1 请求 + 1 可能的追加写 + 1 flush 余量），不够就停；执行成功写 `done_at`，失败 `attempts+1` 并写 `last_error`；最后 `sink.flush()`。

- [ ] **Step 1: 写 `test/db.test.ts`：** `upsertItem` 两次同一 `(source, externalId)` 只产生一行，且第二次更新 `title` 与 `fetched_at`；`upsertMetric` 同键覆盖。
- [ ] **Step 2: 写 `test/queue.test.ts`：** (a) `seedDaily` 同一天调两次，第二次返回 false，`fetch_queue` 行数不变；周日多一条 `gh_stars_batch`，周一多 4 条 `gh_search`；(b) `drain` 用 `new Budget(4)` 和一个计数 runner：入队 3 个任务，只跑 1 个（4 − 3 余量规则），`skipped` 为 2；(c) runner 抛错的任务 `attempts` 变 1、`done_at` 仍为 NULL；(d) `enqueue` 带 `dedupeKey` 重复入队不新增。
- [ ] **Step 3: 跑测试，预期 FAIL（模块不存在）。**
- [ ] **Step 4: 实现 `budget.ts`、`sink.ts`（只实现 `d1Sink`）、`db.ts`、`queue.ts`。**
- [ ] **Step 5: 跑测试与 typecheck，预期 PASS。**
- [ ] **Step 6: 提交 `feat: budget, sink, item upsert, fetch queue`。**

### Task 3: GitHub 源

**Files:**
- Create: `src/worker/keywords.ts`, `src/worker/sources/types.ts`, `src/worker/sources/github.ts`
- Create: `test/fixtures/github-search.json`, `test/fixtures/github-readme.txt`, `test/fixtures/github-graphql.json`, `test/fixtures/github-code-search.json`
- Test: `test/github.test.ts`

**Interfaces:**
- Consumes: Task 2 的 `Sink`、`Budget`、`upsertItem`、`upsertMetric`、`enqueue`、`getItem`。
- Produces:
  - `keywords.ts`：`export const MAIN_KEYWORDS: string[]`（6 个）、`WEEKLY_KEYWORDS: string[]`（4 个）、`UA: string`。
  - `types.ts`：`type TaskRunner = (task: Task, ctx: { env: Env; db: D1Database; sink: Sink; budget: Budget; now: Date }) => Promise<void>`；`export const runners: Record<string, TaskRunner>` 由各源注册（在 `sources/index.ts`，Task 7 建）。
  - `github.ts` 导出 `ghRunners: Record<'gh_search'|'gh_code_search'|'gh_readme'|'gh_stars_batch', TaskRunner>`，以及纯函数 `repoToItem(repo: GhRepo): ItemInput`（`external_id` = `full_name` 小写，`kind='repo'`，`metrics={stars, forks, watchers, open_issues}`，`title=full_name`，`body=description`，`createdAt=created_at`，`updatedAt=pushed_at`）。
  - `gh_search`：`GET https://api.github.com/search/repositories?q=<kw>&sort=updated&order=desc&per_page=50&page=<1|2>`（payload `{q, page}`，page 1 完成后若 `total_count > 50` 追加 page 2 任务）。每个结果 upsert；若 `getItem` 为空或 `updated_at` 变了，`enqueue('gh_readme', {full_name}, 25, undefined, full_name)`。
  - `gh_code_search`：`GET /search/code?q=<q>&per_page=100`，取 `repository.full_name` 去重，每个未入库的仓库 `enqueue('gh_repo', {full_name}, 22)`；`gh_repo` 任务 `GET /repos/{full_name}` 后走 `repoToItem` + README 入队（把 `gh_repo` 也注册进 `ghRunners`）。
  - `gh_readme`：`GET /repos/{full_name}/readme` with `Accept: application/vnd.github.raw+json`，写回该 item 的 `body`（README 原文，上限 200 KB）；404 视为成功（无 README）。
  - `gh_stars_batch`：从 `items` 取全部 `source='github'` 的 `external_id`，每 100 个一组拼 GraphQL（别名 `r0..r99`，字段 `stargazerCount forkCount pushedAt`），每组 1 个请求；结果写 `metric_daily(entity='github', entity_id=full_name, metric in ('stars','forks'))` 并更新 `items.metrics`。预算不够时把剩余分组作为新任务 `gh_stars_batch {offset}` 入队。
  - 所有请求头：`Authorization: Bearer ${env.GITHUB_TOKEN}`、`Accept: application/vnd.github+json`（README 例外）、`User-Agent: UA`。403/429 带 `retry-after` 或 `x-ratelimit-reset` 时抛错并把任务 `not_before` 设到该时间。

- [ ] **Step 1: 录 fixtures。** 用 `gh api` 抓真实响应并裁到 3 条：`gh api -X GET search/repositories -f q='"even realities"' -f per_page=3 > test/fixtures/github-search.json`；`gh api repos/jimrandomh/faceclaw/readme -H 'Accept: application/vnd.github.raw+json' | head -c 2000 > test/fixtures/github-readme.txt`；GraphQL 两个仓库的响应存 `github-graphql.json`；code search `gh api -X GET search/code -f q='"@evenrealities/even_hub_sdk" extension:ts' -f per_page=3 > test/fixtures/github-code-search.json`。
- [ ] **Step 2: 写 `test/github.test.ts`。** 用 `vi.spyOn(globalThis,'fetch')` 按 URL 返回 fixture。断言：(a) `gh_search` 后 `items` 有 3 行、`kind='repo'`、`metrics.stars` 等于 fixture 的 `stargazers_count`，且 `fetch_queue` 有 3 条 `gh_readme`；(b) 同一 fixture 再跑一次，`gh_readme` 任务数仍为 3（Review Focus 2）；(c) `gh_readme` 后 `body` 等于 fixture 文本；(d) `gh_stars_batch` 写入 `metric_daily` 两行 `stars`；(e) fetch 返回 403 且 `x-ratelimit-reset` 为未来时间戳时抛错，错误信息含 `rate limit`。
- [ ] **Step 3: 跑测试，预期 FAIL。**
- [ ] **Step 4: 实现 `keywords.ts`、`sources/types.ts`、`sources/github.ts`。**
- [ ] **Step 5: 跑测试与 typecheck，预期 PASS。**
- [ ] **Step 6: 提交 `feat: github source (search, readme, code search, star batch)`。**

### Task 4: npm 源

**Files:**
- Create: `src/worker/sources/npm.ts`
- Create: `test/fixtures/npm-search.json`, `test/fixtures/npm-downloads.json`
- Test: `test/npm.test.ts`

**Interfaces:**
- Produces `npmRunners: Record<'npm_search'|'npm_downloads', TaskRunner>`；纯函数 `pkgToItem(obj: NpmSearchObject): ItemInput`（`external_id` = 包名，`kind='package'`，`body` = description，`url` = `https://www.npmjs.com/package/<name>`，`createdAt` = `package.date`，`metrics={weekly: downloads.weekly, monthly: downloads.monthly}`；`raw` 存整个 object；`repository.url` 若含 `github.com/<o>/<r>` 则写进 `metrics` 旁的 `raw.repo_full_name` 供 Task 7 链接）。
- `npm_search`：`GET https://registry.npmjs.org/-/v1/search?text=<kw>&size=50`；只收 `description` 或 `name` 或 `keywords` 命中任一主词/轮询词、或 `name` 以 `@evenrealities/` 开头的包（过滤 `is-even` 这类噪声；过滤函数 `isRelevant(obj): boolean` 导出并测试）。新包或 `@evenrealities/*` 包 `enqueue('npm_downloads', {name}, 55, undefined, name)`。
- `npm_downloads`：`GET https://api.npmjs.org/downloads/point/last-day/<name>` → `metric_daily(entity='npm', entity_id=name, metric='downloads_day')`。非官方包的下载量任务由 `seedDaily` 不播种，而由 `npm_search` 按 `name` 的哈希对 3 取模等于 `dayOfYear % 3` 时入队（每包每 3 天一次）；官方包每天。

- [ ] **Step 1: 录 fixtures。** `curl 'https://registry.npmjs.org/-/v1/search?text=evenrealities&size=3'` 和 `curl 'https://api.npmjs.org/downloads/point/last-day/@evenrealities/even_hub_sdk'`。
- [ ] **Step 2: 写 `test/npm.test.ts`：** (a) `isRelevant` 对 `{name:'is-even',description:'Return true if even'}` 为 false，对 `{name:'@evenrealities/pretext'}` 为 true，对 `{name:'g2-kit', description:'Drawn UI for Even Realities G2 Hub plugins'}` 为 true；(b) `npm_search` 后 items 有 3 行、`kind='package'`；(c) `npm_downloads` 写 `metric_daily` 一行且 value 等于 fixture。
- [ ] **Step 3: 跑测试，预期 FAIL。**
- [ ] **Step 4: 实现 `sources/npm.ts`。**
- [ ] **Step 5: 跑测试与 typecheck，预期 PASS。**
- [ ] **Step 6: 提交 `feat: npm source`。**

### Task 5: Reddit 源（OAuth）

**Files:**
- Create: `src/worker/sources/reddit.ts`
- Create: `test/fixtures/reddit-new.json`, `test/fixtures/reddit-search.json`
- Test: `test/reddit.test.ts`

**Interfaces:**
- Produces `redditRunners: Record<'reddit_new'|'reddit_search'|'reddit_refresh', TaskRunner>`；`getToken(env, db, sink, budget, force?: boolean): Promise<string>`（token 缓存在 `sync_state` 键 `reddit:token`，值 JSON `{access_token, expires_at}`；未过期直接用，不花请求；`force` 时重取）；纯函数 `postToItem(p: RedditPost): ItemInput`（`external_id` = `t3_<id>`，`kind='post'`，`title`，`body=selftext`，`url=https://www.reddit.com<permalink>`，`authorHash = sha256(author)` 前 16 位十六进制，`createdAt` 由 `created_utc` 转 ISO，`metrics={score, num_comments, upvote_ratio}`，`raw` 里保留 `link_flair_text`、`subreddit`）。
- token：`POST https://www.reddit.com/api/v1/access_token`，Basic auth `CLIENT_ID:CLIENT_SECRET`，body `grant_type=client_credentials`。
- `reddit_new {sub}`：`GET https://oauth.reddit.com/r/<sub>/new?limit=100&after=<cursor>`，`Authorization: Bearer`；从游标 `sync_state` 键 `reddit:new:<sub>:newest`（上次最新 fullname）往回翻，直到遇到已入库的帖子或翻满 3 页（每页 1 请求）；结束后游标更新为本次最新。
- `reddit_search {sub, q}`：`GET /r/<sub>/search?q=<q>&restrict_sr=1&sort=new&limit=50`，只收 `created_utc` 晚于 `sync_state` 键 `reddit:search:<sub>` 的帖子。
- `reddit_refresh`：从 `items` 取 `source='reddit'` 且 `created_at` 在 7 天内的 `external_id`，每 100 个一组 `GET /api/info?id=t3_a,t3_b,...`（1 请求），更新 `metrics` 并写 `metric_daily(entity='reddit', metric in ('score','comments'))`。
- 任何请求返回 401：`getToken(force)` 后重试一次，仍失败才抛错（Review Focus 3）。

- [ ] **Step 1: 录 fixtures。** 用本机 `rdt sub EvenRealities -s new -n 3 --json` 的 `data.data.children` 裁成 Reddit listing 结构存 `reddit-new.json`（字段名与官方 API 一致）；`reddit-search.json` 同样 2 条。
- [ ] **Step 2: 写 `test/reddit.test.ts`：** (a) `getToken` 第一次发 POST、第二次不发（fetch spy 调用次数）；(b) `reddit_new` 入库 3 行，`authorHash` 长度 16 且不等于作者名，`sync_state` 游标等于第一条的 `name`；(c) 第二次跑同一 fixture，listing 请求只发 1 次（遇到已入库即停）；(d) 第一次 listing 返回 401、第二次 200 时，最终入库成功且 token POST 被调用 2 次（Review Focus 3）；(e) `reddit_refresh` 更新 `metrics.score`。
- [ ] **Step 3: 跑测试，预期 FAIL。**
- [ ] **Step 4: 实现 `sources/reddit.ts`。**
- [ ] **Step 5: 跑测试与 typecheck，预期 PASS。**
- [ ] **Step 6: 提交 `feat: reddit source via oauth`。**

### Task 6: HN 与 Discord 源

**Files:**
- Create: `src/worker/sources/hn.ts`, `src/worker/sources/discord.ts`
- Create: `test/fixtures/hn-search.json`, `test/fixtures/discord-invite.json`
- Test: `test/hn-discord.test.ts`

**Interfaces:**
- `hnRunners: Record<'hn_search', TaskRunner>`：`GET https://hn.algolia.com/api/v1/search_by_date?query=<q>&tags=(story,comment)&numericFilters=created_at_i><cursor>&hitsPerPage=100`；`kind` 为 `story` 或 `comment`；`external_id=objectID`；`url` story 用 `url ?? https://news.ycombinator.com/item?id=`，comment 用后者；`metrics={points, num_comments}`；游标 `sync_state` 键 `hn:<q>`。
- `discordRunners: Record<'discord_count', TaskRunner>`：`GET https://discord.com/api/v9/invites/AZc3by2v9J?with_counts=true` → `metric_daily(entity='discord', entity_id='even-realities', metric in ('members','online'))`。

- [ ] **Step 1: 录 fixtures**（curl 两个接口，HN 裁 3 条）。
- [ ] **Step 2: 写测试：** HN 入库 3 行且 story/comment 的 `kind` 正确、游标更新为最大 `created_at_i`；Discord 写 2 行 metric。
- [ ] **Step 3: 跑测试，预期 FAIL。**
- [ ] **Step 4: 实现两个模块。**
- [ ] **Step 5: 跑测试与 typecheck，预期 PASS。**
- [ ] **Step 6: 提交 `feat: hn and discord sources`。**

### Task 7: 定时入口与项目链接

**Files:**
- Create: `src/worker/sources/index.ts`, `src/worker/projects.ts`, `src/worker/scheduled.ts`
- Modify: `src/worker/index.ts`
- Test: `test/scheduled.test.ts`, `test/projects.test.ts`

**Interfaces:**
- `sources/index.ts`：`export const runners = { ...ghRunners, ...npmRunners, ...redditRunners, ...hnRunners, ...discordRunners }`。
- `projects.ts`：`linkProjects(db, sink): Promise<number>`：(1) 每个 `source='github'` 的 item 若无 project，建 `projects` 行（`slug` = full_name 小写，`name` = 仓库名，`primary_source='github'`，`first_seen=created_at`，`last_activity=updated_at`）；(2) 每个 `source='npm'` 的 item：`raw.repo_full_name` 匹配到已有 github project 就填 `npm_item_id`，否则自建 project（`slug` = `npm:<name>`）。Reddit 帖子本期不建项目（留给 Routine）。幂等。
- `scheduled.ts`：`runScheduled(env, now: Date): Promise<{seeded: boolean; ran: number; skipped: number; budgetUsed: number}>`：`budget = new Budget(Number(env.BUDGET_PER_RUN))`，`sink = d1Sink(env.DB, budget)`，`seedDaily` → `drain(…, runner = runners[task.kind])` → 每天第 5 次运行（`now.getUTCHours() === 10`）额外 `linkProjects` → `setSyncState('cron:last', ...)`。
- `index.ts`：`scheduled(event, env, ctx) { ctx.waitUntil(runScheduled(env, new Date(event.scheduledTime))) }`。

- [ ] **Step 1: 写 `test/projects.test.ts`：** 插入 1 个 github item 和 1 个 `raw.repo_full_name` 指向它的 npm item，`linkProjects` 后 `projects` 1 行且 `npm_item_id` 已填；再跑一次仍 1 行。
- [ ] **Step 2: 写 `test/scheduled.test.ts`：** mock fetch 全部返回空结果；`runScheduled` 两次（同一天），第二次 `seeded` 为 false；`budgetUsed ≤ 40`；`sync_state.cron:last` 存在。
- [ ] **Step 3: 跑测试，预期 FAIL。**
- [ ] **Step 4: 实现三个文件并改 `index.ts`。**
- [ ] **Step 5: 跑测试与 typecheck，预期 PASS。**
- [ ] **Step 6: 提交 `feat: scheduled entry, source registry, project linking`。**

### Task 8: 只读 API

**Files:**
- Create: `src/worker/api.ts`
- Modify: `src/worker/index.ts`
- Test: `test/api.test.ts`

**Interfaces:**
- `handleApi(req: Request, env: Env): Promise<Response>`，路由：
  - `GET /api/health` → `{ sources: { [source]: { last_ok, last_error } }, queue: { pending, failed }, cron_last }`（从 `sync_state`、`fetch_queue` 聚合）。
  - `GET /api/items?source=&kind=&since=<ISO>&limit=<≤200>&offset=` → `{ items: [...] }`，不返回 `raw` 和 `author_hash`，`body` 截到 300 字符。
  - `GET /api/projects?since=&limit=&offset=` → 带最新分类（LEFT JOIN `classifications`，用户版优先）。
  - `GET /api/metrics?entity=&entity_id=&metric=&days=30` → `[{date, value}]`。
  - 其他 `/api/*` → 404 JSON。
- 响应头 `Cache-Control: public, max-age=300`，`Content-Type: application/json; charset=utf-8`。
- `index.ts` 的 `fetch`：`/api/*` 走 `handleApi`，其余 `env.ASSETS.fetch(req)`。

- [ ] **Step 1: 写 `test/api.test.ts`：** 预置 2 个 items；`/api/items?limit=1` 返回 1 条且无 `raw` 字段；`/api/health` 的 `queue.pending` 为数字；`/api/nope` 404。
- [ ] **Step 2: 跑测试，预期 FAIL。**
- [ ] **Step 3: 实现 `api.ts`，接进 `index.ts`。**
- [ ] **Step 4: 跑测试与 typecheck，预期 PASS。**
- [ ] **Step 5: 提交 `feat: read-only api`。**

### Task 9: 存量补齐脚本（本机）

**Files:**
- Create: `scripts/backfill.ts`, `src/worker/sink.ts`（加 `sqlFileSink`）
- Test: `test/sqlfile.test.ts`

**Interfaces:**
- `sqlFileSink(write: (line: string) => void): Sink`：每条 `exec` 渲染成一行完整 SQL（参数内联，字符串用单引号并把 `'` 变 `''`，`NULL`/数字原样，换行保留在字符串里），`flush` 无操作。
- `scripts/backfill.ts`（`bun run scripts/backfill.ts --out backfill/ [--only github|npm|reddit|hn]`）：读 `.dev.vars` 里的秘钥；`budget = new Budget(Infinity)`；用一个内存 D1 替身（`bun:sqlite` 建同样表，给 `getItem`/`getSyncState` 用）；按顺序执行：GitHub 10 个关键词各翻到 `total_count` 上限（搜索 API 最多 1000 条/查询）、代码搜索、全部仓库 README（并发 5，间隔 200 ms）、npm 10 个关键词 + 全部包下载量、Reddit r/EvenRealities `new` 翻到 1000 条上限 + 4 个子版搜索、HN 两个词全部；每个源输出一个 `.sql` 文件（每 500 条一个 `BEGIN…COMMIT` 段）。
- 应用：`./node_modules/.bin/wrangler d1 execute even-dev-radar --remote --file backfill/<source>.sql`（对外动作，先问用户）。

- [ ] **Step 1: 写 `test/sqlfile.test.ts`：** `exec("INSERT INTO t(a,b) VALUES(?,?)", ["it's\nmulti", 3])` 渲染为 `INSERT INTO t(a,b) VALUES('it''s\nmulti',3);`（换行是真实换行字符）；再把渲染结果喂给测试里的 `env.DB.exec`，能成功插入（Review Focus 5）。
- [ ] **Step 2: 跑测试，预期 FAIL。**
- [ ] **Step 3: 实现 `sqlFileSink` 和 `scripts/backfill.ts`。**
- [ ] **Step 4: 跑测试与 typecheck，预期 PASS；本机 `bun run scripts/backfill.ts --only hn --out backfill/` 跑通，`backfill/hn.sql` 行数 > 0。**
- [ ] **Step 5: `.gitignore` 加 `backfill/`。提交 `feat: sql file sink and backfill script`。**

### Task 10: 部署与上线检查

**Files:**
- Create: `scripts/ship.sh`, `README.md`
- Modify: `wrangler.jsonc`（填 `database_id`）

- [ ] **Step 1: 问用户，获准后：** `./node_modules/.bin/wrangler d1 create even-dev-radar` → 把返回的 id 填进 `wrangler.jsonc`；`wrangler d1 migrations apply even-dev-radar --remote`；三个 `wrangler secret put`（值由用户提供：GitHub 只读 PAT、Reddit client id/secret）。
- [ ] **Step 2: 写 `scripts/ship.sh`：** 照 atlas 的 `check`（typecheck + test）/ `ship`（工作区干净 → check → `wrangler deploy` → `git tag -f live` → smoke）/ `smoke`（`/api/health` 200 且 JSON 含 `sources`；`/` 200；`/api/nope` 404），`SITE=https://glasses.haoli-agi.com`。
- [ ] **Step 3: `README.md`：** 怎么跑、怎么测、cron 时刻表、预算规则、秘钥清单、补齐步骤、回滚（`wrangler rollback`）。
- [ ] **Step 4: 问用户，获准后 `bun run ship`。预期 smoke 全 ok。**
- [ ] **Step 5: 手动触发一次 cron 验证线上：** `curl -X POST "https://<worker>.workers.dev/__scheduled?cron=..."` 不可用（`workers_dev: false`），改用 `wrangler dev --remote --test-scheduled` 触发；然后 `curl https://glasses.haoli-agi.com/api/health`，各源 `last_ok` 非空、`last_error` 为空。
- [ ] **Step 6: 问用户，获准后创建 GitHub 私有仓库 `Cherrie-on-the-top/even-dev-radar` 并 push；提交 `chore: ship script, readme`。**
- [ ] **Step 7: 问用户，获准后跑存量补齐：** 本机生成 4 个 `.sql`，逐个 `wrangler d1 execute --remote --file`，再 `wrangler d1 execute even-dev-radar --remote --command "SELECT source, COUNT(*) FROM items GROUP BY source"`，预期 github ≥ 400、npm ≥ 30、reddit ≥ 800、hn ≥ 10。
