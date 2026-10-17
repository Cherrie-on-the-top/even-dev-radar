# even-dev-radar

Even Realities 开发者生态雷达的数据层：一个 Cloudflare Worker 每天从 GitHub、npm、Reddit、HN、Discord 抓取与 Even Realities 相关的项目和讨论，写进 D1，并提供只读 API。分类、日报和网站是后续阶段（见 `docs/superpowers/specs/`）。

非官方项目，与 Even Realities 无关联。

## 怎么跑

```bash
bun install
bun run test        # vitest + @cloudflare/vitest-plugin，本地 miniflare D1
bun run typecheck   # Worker 代码 + Bun 脚本两套 tsconfig
bun run check       # 上面两个
bun run dev         # http://127.0.0.1:8788，本地 D1，秘钥读 .dev.vars
bun run ship        # 部署到 glasses.haoli-agi.com（对外动作，先问用户）
```

本地触发一次 cron：`bun run dev --test-scheduled` 后 `curl "http://127.0.0.1:8788/__scheduled?cron=0+9+*+*+*"`。

## 定时与预算

| UTC | 纽约（夏令时） | 做什么 |
|---|---|---|
| 09:00 | 05:00 | 播种当天任务（`seedDaily`），开始消费队列 |
| 09:15 – 09:45 | 05:15 – 05:45 | 继续消费队列 |
| 10:00 | 06:00 | 继续消费；最后跑 `linkProjects` 建项目 |
| 10:15 – 10:45 | 06:15 – 06:45 | 备用：队列还有剩就继续，否则空转 |

免费计划**每个账号**只能有 5 个 cron 触发器（course、atlas、investment-cabbage ×2 已占 4 个），所以这里只用一条表达式 `*/15 9-10 * * *`。

免费计划每次调用最多 **50 个外部子请求**（`fetch`）；对 D1 等 Cloudflare 内部服务的调用另算，上限 1000。`BUDGET_PER_RUN=40` 只数 `fetch`，留余量；每个任务开跑前要求剩余 ≥ 3（Reddit 一个任务最多 token + 请求 + 401 重试）。D1 调用只计数（`cron:last.d1Calls`），写库统一 `db.batch()`，每 100 条一批。跑不完的任务留在 `fetch_queue`，下一次 cron 接着跑；失败重试到 `attempts = 3` 为止，之后保留 `last_error`。

免费计划每次 cron **10 ms CPU**。`observability.logs.invocation_logs` 已打开，上线头几周看每次 run 的 `cpuTime`；接近 10 ms 就先减 `gh_search` 的 `per_page`。

每天的固定任务（22 个，周一 +4 个轮询词，周日 +1 次 star 刷新）：GitHub 搜索 6 词 ×2 页、代码搜索、npm 搜索 6 词、r/EvenRealities `new`、4 个子版搜索、Reddit 分数刷新、HN 2 词、Discord 人数。README、仓库详情、npm 下载量由搜索结果按需入队。

## 秘钥

只走 `wrangler secret put`，本地放 `.dev.vars`（不进 git，模板见 `.dev.vars.example`）：

| 名称 | 用途 |
|---|---|
| `GITHUB_TOKEN` | 只读 PAT：搜索、README、GraphQL star 批量 |
| `REDDIT_CLIENT_ID` / `REDDIT_CLIENT_SECRET` | Reddit script 型应用，client_credentials 换 token。可后补：缺它时 Reddit 任务失败三次后停住，其他源不受影响，`/api/health` 的 `reddit.last_error` 会显示原因 |

HN、npm、Discord 不需要凭据。

## 首次上线

顺序很重要：先灌存量，再开 cron。否则第一天搜索到的几百个仓库会一次入队几百个 README 任务，把其他源挤到两天后。

1. `./node_modules/.bin/wrangler d1 create even-dev-radar`，把 `database_id` 填进 `wrangler.jsonc`。
2. `./node_modules/.bin/wrangler d1 migrations apply even-dev-radar --remote`。
3. 本机跑存量补齐（下一节），逐个文件 `wrangler d1 execute --remote --file` 灌进去。
4. `wrangler secret put GITHUB_TOKEN`；Reddit 两个有了再放，放完不用重新部署。
5. `bun run ship`。
6. `curl https://glasses.haoli-agi.com/api/health`：各源 `last_ok` 非空。

## 存量补齐（本机一次性）

```bash
bun run scripts/backfill.ts --out backfill/ [--only github|npm|reddit|hn]
```

用本机 `.dev.vars` 的秘钥，把每个源翻到上限（GitHub 搜索 1000 条/词、r/EvenRealities 1000 条），输出 `backfill/<source>-NN.sql`（每 500 条一个文件，语句幂等）。**按序号顺序应用**（README 的 UPDATE 依赖前一个文件的 INSERT）；超过 90 KB 的单条语句会单独落到 `<source>-oversize-NN.sql`，D1 单条语句上限 100 KB，这些文件只能看情况手工处理。应用：

```bash
for f in backfill/github-*.sql; do ./node_modules/.bin/wrangler d1 execute even-dev-radar --remote --file "$f"; done
```

## Routine（分类与简报，第二阶段）

分析不在 Worker 里做，在 Anthropic Routine（云端沙箱，Claude 订阅额度）里做：每天 11:30 UTC（纽约 07:30）clone 本仓库 `main`，按 `routine/DAILY.md` 执行——分类新项目、抽需求信号、算升温与空白、写中英双语简报进 D1 `briefs` 和 Notion「Even 雷达日报」页。规则文件和改分类的方法见 `routine/README.md`。

- Routine：`trig_01V1fXdex7mXZtEHPmYCYsjB`，模型 claude-opus-5-5，连接器 cloudflare（D1）+ notion。
- 手动触发：在 Claude Code 里用 RemoteTrigger `run`（trigger_id 同上）。换模式先 `update` 事件正文里的 `MODE=`（`daily` / `backlog` / `sample-check`），跑完改回 `daily`。
- 结果：`https://glasses.haoli-agi.com/api/brief`；运行日志用 RemoteTrigger `list_runs` → `get_run_log`。
- 沙箱不出公网，Routine 只读写 D1，不抓数据；抓取仍在 Worker。

## API

全部 `GET`，`Cache-Control: public, max-age=300`。

- `/api/health` → `{ sources: { github: { last_ok, last_error }, … }, queue: { pending, failed }, cron_last }`
- `/api/items?source=&kind=&since=<ISO>&limit=<≤200>&offset=` → `{ items }`（不含 `raw`、`author_hash`；`body` 截 300 字）
- `/api/projects?since=&limit=&offset=` → `{ projects }`，带最新分类（用户版优先）
- `/api/metrics?entity=&entity_id=&metric=&days=30` → `{ points: [{ date, value }] }`
- `/api/brief[?date=YYYY-MM-DD]` → `{ date, markdown_zh, markdown_en, json, at }`，没有简报时 404
- `/api/projects` 默认不含最新分类为 `off-topic` 的项目，`?include=all` 才含

## 回滚

`./node_modules/.bin/wrangler rollback`，再 `git tag -f live <上一个 live 提交>`。`ship` 失败时会打印这条命令。

## 目录

```
src/worker/        index.ts（入口）、scheduled.ts（cron）、api.ts、queue.ts、db.ts、sink.ts、budget.ts、projects.ts
src/worker/sources github.ts、npm.ts、reddit.ts、hn.ts、discord.ts、index.ts（runners 注册表）
migrations/        D1 schema
scripts/           ship.sh、backfill.ts、fake-d1.ts
test/              vitest；fixtures/ 是真实响应裁剪
docs/superpowers/  设计与实施计划
```
