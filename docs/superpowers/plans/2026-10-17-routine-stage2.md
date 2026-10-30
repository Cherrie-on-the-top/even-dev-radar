# 第二阶段：Routine 分类 + 双语日报 实施计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 每天早上，一条云端 Routine 用 Claude 订阅额度把 D1 里的新项目按 taxonomy v1 分类、从帖子里抽需求、算升温和空白，写一份中英双语简报进 D1 和 Notion；`/api/brief` 能读到它。

**Architecture:** Worker 不改抓取逻辑，只加两个只读 API 变化（`/api/brief`、`/api/projects` 默认隐藏 off-topic）。分析全部在 Anthropic Routine 沙箱里做：clone 本仓库读 `routine/` 下的 prompt、分类规则、人工修正，用 Cloudflare 连接器直接查写 D1，用 Notion 连接器投递简报。沙箱不出公网，所以 Routine 只算不抓。

**Tech Stack:** Cloudflare Worker（TypeScript，vitest + @cloudflare/vitest-plugin）；Anthropic Routines（RemoteTrigger API，git source = 本仓库 main，连接器 cloudflare + Notion）；Routine 内用 Bash/Python 3.11 算数。

**Spec:** `docs/superpowers/specs/2026-10-17-even-dev-radar-design.md` §5–§7、§11、§13（含 2026-10-17 晚的"第二阶段补充"）。

## Global Constraints

- Routine 模型用订阅额度，不配 API key；不用 DeepSeek。
- 沙箱出网被拦（只有 registry.npmjs.org 通），Routine 不抓任何公网数据；数据只来自 D1。
- 分类骨架 v1 的一级值：`to-people` / `to-world` / `to-agent` / `to-self` / `platform` / `unsure` / `off-topic`；二级场景原文见 spec §6 表格；`taxonomy_version = 'v1'` 必须写进每条 classifications。
- 用户修正（`routine/corrections.json`）永远先于 Routine 判定应用，`by = 'user'`；Routine 自己写的 `by = 'claude'`。
- 每日 Routine 一次最多分类 60 个项目；存量补齐用 backlog 模式一次 150 个，手动触发。
- 简报：中文 ≤ 300 字 + 英文等价一份；固定五段（总判断 / 新项目 ≤5 / 升温 ≤3 / 空白 ≤3 / 待定）；每段每条带链接。
- Routine 最后一条消息只输出 JSON 汇总 `{"date","classified","user_corrections","demand_signals","brief_written","notion_url","errors":[]}`。
- D1 写入只走 Cloudflare 连接器 `d1_database_query`，database_id `b3d7708a-bb2a-4e8b-9281-846fe8d9ec08`；每条 SQL 参数用单引号转义（`'` → `''`），不拼未转义文本。
- 对外动作（建 Routine、建 Notion 页、推送仓库）用户已于 2026-10-17 晚批准；删除类动作仍逐次问。

## Review Focus

1. Routine 写 classifications 时项目已有同版本 `by='claude'` 记录（重复跑）：应跳过而不是再插一条；测试在 Task 3 的查询条件里固定。
2. README 里含 `'` 或超长正文：Routine 拼 SQL 必须转义且只取前 3000 字；Task 4 prompt 写明，Task 6 的样本含带引号的 README。
3. `corrections.json` 指向不存在的项目 slug：Routine 应记进 `errors` 继续跑，不中断；Task 4 prompt 写明。
4. 当天没有新项目、没有帖子：简报仍要写（"今天没有新项目"），`/api/brief` 不能 404；Task 4 prompt 写明，Task 1 测试覆盖空 json。
5. Notion 投递失败：D1 已写完的简报不能回滚，`errors` 里记原因，JSON 汇总 `notion_url: null`；Task 4 prompt 写明。

---

### Task 1: `GET /api/brief`

**Files:**
- Modify: `src/worker/api.ts`
- Test: `test/api.test.ts`

**Interfaces:**
- Produces: `GET /api/brief` → `{ date, markdown_zh, markdown_en, json, at }`（json 已 parse，解析失败为 `null`）；`?date=YYYY-MM-DD` 取指定日，否则取 `date` 最大的一份；没有任何简报时 404 `{ error: 'no brief' }`；`?date` 不是 `YYYY-MM-DD` 时 400。

- [ ] **Step 1: 写失败测试**（在 `describe('GET /api/brief')` 里）

```ts
it('returns the latest brief, or the one for ?date', async () => {
  await env.DB.batch([
    env.DB.prepare("INSERT INTO briefs (date, markdown_zh, markdown_en, json, at) VALUES ('2026-10-17', '昨', 'y', '{\"new\":[]}', 'x')"),
    env.DB.prepare("INSERT INTO briefs (date, markdown_zh, markdown_en, json, at) VALUES ('2026-10-18', '今', 't', 'not json', 'x')"),
  ]);
  const latest = await (await get('/api/brief')).json<{ date: string; json: unknown }>();
  expect(latest.date).toBe('2026-10-18');
  expect(latest.json).toBeNull();
  const old = await (await get('/api/brief?date=2026-10-17')).json<{ markdown_zh: string; json: unknown }>();
  expect(old.markdown_zh).toBe('昨');
  expect(old.json).toEqual({ new: [] });
});
it('404s when there is no brief and 400s on a bad date', async () => {
  expect((await get('/api/brief')).status).toBe(404);
  expect((await get('/api/brief?date=18-10')).status).toBe(400);
});
```

- [ ] **Step 2: 跑测试确认失败**

Run: `./node_modules/.bin/vitest run test/api.test.ts`
Expected: 两条新测试 FAIL（404 JSON 落到 default 分支，第一条拿不到 date）

- [ ] **Step 3: 实现 `brief(db, q)` 并在 `handleApi` 加 `case '/api/brief'`**

`date` 参数用 `/^\d{4}-\d{2}-\d{2}$/` 校验，否则抛 `BadRequest`。SQL：有 date 用 `WHERE date = ?`，否则 `ORDER BY date DESC LIMIT 1`。

- [ ] **Step 4: 跑测试确认通过**

Run: `bun run check`
Expected: 全绿，测试数 66 + 2

- [ ] **Step 5: Commit**

```bash
git add src/worker/api.ts test/api.test.ts
git commit -m "feat: GET /api/brief"
```

### Task 2: `/api/projects` 默认隐藏 off-topic

**Files:**
- Modify: `src/worker/api.ts:78-106`
- Test: `test/api.test.ts`

**Interfaces:**
- Produces: `GET /api/projects` 默认不返回最新分类 `primary_cat = 'off-topic'` 的项目；`?include=all` 返回全部；未分类项目照常返回。

- [ ] **Step 1: 写失败测试**

```ts
it('hides off-topic projects unless include=all', async () => {
  await env.DB.batch([
    env.DB.prepare("INSERT INTO projects (id, slug, name, primary_source, first_seen, last_activity) VALUES (8, 'x/y', 'y', 'github', '2026-10-01T00:00:00Z', '2026-10-11T00:00:00Z')"),
    env.DB.prepare("INSERT INTO classifications (project_id, taxonomy_version, primary_cat, by, at) VALUES (8, 'v1', 'off-topic', 'claude', '2026-10-16T00:00:00Z')"),
  ]);
  const shown = await (await get('/api/projects')).json<{ projects: { id: number }[] }>();
  expect(shown.projects.map((p) => p.id)).toEqual([7]);
  const all = await (await get('/api/projects?include=all')).json<{ projects: { id: number }[] }>();
  expect(all.projects.map((p) => p.id)).toEqual([8, 7]);
});
```

- [ ] **Step 2: 跑测试确认失败**

Run: `./node_modules/.bin/vitest run test/api.test.ts -t off-topic`
Expected: FAIL，`[8, 7]` ≠ `[7]`

- [ ] **Step 3: 实现**

把最新分类的子查询提成 `WITH latest AS (...)` 或在外层 `WHERE` 加 `(c.primary_cat IS NULL OR c.primary_cat != 'off-topic')`，`include=all` 时不加。`since` 条件与之用 `AND` 连接。

- [ ] **Step 4: 跑测试确认通过**

Run: `bun run check`
Expected: 全绿

- [ ] **Step 5: Commit**

```bash
git add src/worker/api.ts test/api.test.ts
git commit -m "feat: /api/projects hides off-topic by default"
```

### Task 3: `routine/` 规则文件 + 文件自检测试

**Files:**
- Create: `routine/taxonomy-v1.json`、`routine/corrections.json`、`routine/README.md`
- Already: `routine/samples.json`（10 个已标样本）
- Test: `test/routine-files.test.ts`

**Interfaces:**
- Produces: `taxonomy-v1.json` = `{ version: 'v1', primaries: { 'to-people': { zh, en, scenes: [{ id, zh, en }] }, …, unsure: {…}, 'off-topic': {…} }, tags: { replaces: [...], rhythm: [...], cap: [...], uses: [...] }, rules_zh: string }`，内容逐条来自 spec §6（scene 的 `id` 用 spec 里的中文原文，`en` 是英文名，站点双语要用）。`corrections.json` = `{ "<project slug>": { primary, scene, tags?, reason } }`，初始 `{}`。Routine（Task 4）按这两个文件做事，Task 6 的 Routine 用 `samples.json`。

- [ ] **Step 1: 写失败测试**

```ts
import taxonomy from '../routine/taxonomy-v1.json';
import samples from '../routine/samples.json';
import corrections from '../routine/corrections.json';
it('taxonomy v1 has the seven primaries and every sample/correction uses a known primary and scene', () => {
  expect(Object.keys(taxonomy.primaries).sort()).toEqual(['off-topic', 'platform', 'to-agent', 'to-people', 'to-self', 'to-world', 'unsure']);
  const scenes = (p: string) => taxonomy.primaries[p].scenes.map((s) => s.id);
  for (const s of samples.samples) {
    expect(taxonomy.primaries).toHaveProperty(s.expected.primary);
    if (s.expected.scene) expect(scenes(s.expected.primary)).toContain(s.expected.scene);
    for (const t of s.expected.tags) expect(Object.values(taxonomy.tags).flat()).toContain(t);
  }
  for (const c of Object.values(corrections)) expect(taxonomy.primaries).toHaveProperty(c.primary);
});
```

（`tsconfig.json` 已 `resolveJsonModule`？没有就加；JSON import 走 vitest 默认。）

- [ ] **Step 2: 跑测试确认失败**

Run: `./node_modules/.bin/vitest run test/routine-files.test.ts`
Expected: FAIL，`taxonomy-v1.json` 不存在

- [ ] **Step 3: 写三个文件**

`README.md`（中文，≤40 行）：这目录给云端 Routine 读；改分类改 `corrections.json` 并提交；换骨架版本新建 `taxonomy-v2.json` 并改 `DAILY.md` 里的版本号。

- [ ] **Step 4: 跑测试确认通过**

Run: `bun run check`
Expected: 全绿

- [ ] **Step 5: Commit**

```bash
git add routine test/routine-files.test.ts tsconfig.json
git commit -m "feat: taxonomy v1, corrections file, routine README"
```

### Task 4: `routine/DAILY.md`：Routine 的完整 prompt

**Files:**
- Create: `routine/DAILY.md`

**Interfaces:**
- Consumes: Task 3 的三个 JSON；D1 表 `projects / items / classifications / demand_signals / metric_daily / briefs / taxonomies`。
- Produces: 一份 Routine 按它执行的操作手册。触发时的事件正文只有一句话（Task 5），所以这个文件必须自足。

- [ ] **Step 1: 写 `DAILY.md`**，分节：

1. **身份与边界**：在云端沙箱，仓库已 clone；只通过 Cloudflare 连接器 `d1_database_query`（先 ToolSearch 找完整工具名）读写 database_id `b3d7708a-bb2a-4e8b-9281-846fe8d9ec08`；不 git commit/push；不访问公网；Notion 只写 §7 指定的父页。
2. **模式**：事件正文里的 `MODE=daily|backlog|sample-check`，缺省 daily。`LIMIT`：daily 60、backlog 150、sample-check 只跑 `samples.json` 里的 10 个且**不写 D1**。
3. **准备**：读 `taxonomy-v1.json`；`INSERT OR IGNORE INTO taxonomies (version, json, at)`；读 `corrections.json`，对每个 slug 查 `projects`，存在则 `INSERT INTO classifications (..., by='user')`（同版本已有 user 记录且内容相同则跳过），不存在记 `errors`。
4. **取待分类项目**：`SELECT p.id, p.slug, p.name, p.url, i.title, substr(i.body,1,3000) body, json_extract(i.raw,'$.description') description, i.metrics FROM projects p JOIN items i ON i.id = COALESCE(p.github_item_id, p.npm_item_id) WHERE NOT EXISTS (SELECT 1 FROM classifications c WHERE c.project_id = p.id AND c.taxonomy_version = 'v1') ORDER BY p.last_activity DESC LIMIT {LIMIT}`。
5. **分类规则**（逐条写进文件，不靠模型记忆）：一级问"用它那一刻注意力对着什么"；不是 Even 眼镜相关 → `off-topic`，confidence 1.0，reason 写判断依据；放不进去 → `unsure`；每个项目都打四类标签；`uses:*` 从 README 里抽；confidence 0–1；reason 一句中文。每 20 个项目一批 `INSERT`，SQL 字符串转义 `'` → `''`，body 不写入。
6. **需求抽取**：`items` 里 `source IN ('reddit','hn')` 且 `created_at` 在最近 24 h（backlog：30 天）且 `demand_signals` 里没有的帖子；判断"要一个功能 / 抱怨缺失"；写 `demand_signals (item_id, want, primary_cat, scene, strength = score + num_comments, at)`。
7. **升温与空白**：用 SQL + Python 算：每个（一级，二级）格子最近 7 天新分类项目数、`metric_daily` stars 增量（最近两次快照之差）、帖子数，与前 7 天比；空白分 = `demand_strength_7d / (projects + 1)`，取前 5。
8. **简报**：按 spec §7.5 五段写中文 ≤300 字，再写英文等价版；JSON：`{ summary_zh, summary_en, new_projects: [{slug, url, primary, scene, why_zh, why_en}], heating: [...], gaps: [{primary, scene, score, links}], unsure: [slug] }`；`INSERT OR REPLACE INTO briefs (date, markdown_zh, markdown_en, json, at)`，date = 沙箱当天 UTC 日期。没有新内容也要写。
9. **Notion**：在父页（URL 写在本节，Task 5 填）下建子页，标题 `YYYY-MM-DD Even 雷达`，正文 = 中文简报 + 分隔线 + 英文简报。失败重试 2 次，仍失败记 `errors`，不回滚 D1。
10. **sample-check 模式的差异**：按 `samples.json` 的 `external_id` 从 `items` 取数据；逐个分类；把 `expected` 与自己的答案并排写成 Notion 页 `样本复核 YYYY-MM-DD`（表格：项目、人工一级/二级、Routine 一级/二级、一致？、理由）；最后 JSON 里加 `primary_match: n/10, scene_match: n/10`。
11. **收尾**：最后一条消息只输出 Global Constraints 里的 JSON。

- [ ] **Step 2: 自检**：把 DAILY.md 从头读一遍，对照 spec §7 的六步和 Review Focus 五条，每条都能在文件里指到对应段落。

- [ ] **Step 3: Commit 并推送**（Routine 从 origin/main 读）

```bash
git add routine/DAILY.md
git commit -m "feat: routine daily prompt"
git push
```

### Task 5: Notion 父页 + 创建 Routine

**Files:**
- Modify: `routine/DAILY.md`（填 Notion 父页 URL）
- Modify: `README.md`（加"Routine"一节：触发时间、模式、怎么手动跑、怎么改规则）

**Interfaces:**
- Consumes: Task 4 的 DAILY.md。
- Produces: Routine `trigger_id`（写进 README）；Notion 父页「Even 雷达日报」。

- [ ] **Step 1: 用本会话的 Notion 连接器在用户私有空间建页「Even 雷达日报」**，正文一段说明（非官方、数据来源、每天一子页）。把 URL 写进 `DAILY.md` §9。

- [ ] **Step 2: 用 RemoteTrigger `create` 建 Routine**，body 要点：
  - `name`: `Even 雷达｜每日分类与简报`
  - `cron_expression`: `30 11 * * *`（UTC，纽约 07:30，Worker 最后一次 cron 10:45 UTC 之后）
  - `job_config.ccr.environment_id`: `env_01XyxpGibRg5pGRFExEVKDcz`（与现有 Routine 同）
  - `job_config.ccr.events[0].data.message.content`: `MODE=daily。你在云端沙箱，仓库 even-dev-radar 已 clone 到当前目录。先用 Read 读 routine/DAILY.md，然后严格按它执行。`
  - `job_config.ccr.session_context`: `allowed_tools: ["Bash","Read","Write","Glob","Grep"]`，`model: "claude-opus-5-5"`，`sources: [{ git_repository: { url: "https://github.com/Cherrie-on-the-top/even-dev-radar" } }]`
  - `mcp_connections`: cloudflare（uuid `61a5f624-9e49-4fe4-8fa8-10a4d5a01fff`，url `https://bindings.mcp.cloudflare.com/mcp`，permitted `d1_database_query`, `d1_databases_list`）；Notion 连接器按会话里已连的 uuid `9ae00835-4db8-496d-8fae-99b8800c5d28` 挂（permitted：`notion-create-pages`, `notion-fetch`, `notion-search`）。

- [ ] **Step 3: 用 `get` 复核** `job_config.ccr.events[0].data.message.content` 非空、`enabled: true`、`next_run_at` 是明天 11:30 UTC 附近（记忆：fired ≠ produced，事件正文为空也会"成功"）。

- [ ] **Step 4: 写 README「Routine」节，Commit 并推送**

```bash
git add README.md routine/DAILY.md
git commit -m "docs: routine section; notion parent page"
git push
```

### Task 6: 样本复核跑（sample-check）

**Interfaces:**
- Consumes: Task 5 的 Routine；`routine/samples.json`。
- Produces: Notion 页「样本复核 <日期>」+ JSON 里的 `primary_match / scene_match`。

- [ ] **Step 1: `RemoteTrigger run`**，body 的事件正文把 `MODE=daily` 换成 `MODE=sample-check`（其余同 Task 5 Step 2）。
- [ ] **Step 2: `list_runs` → `get_run_log` 读最终 JSON。**
  Expected: `primary_match ≥ 8`，`scene_match ≥ 6`，`errors` 空。不及格：改 `DAILY.md` §5 的规则措辞再跑一次；不改骨架。两次仍不及格停下来问用户。
- [ ] **Step 3: 把 Notion 复核页链接给用户，等用户看。**（用户说过"给我看"；人工标注本身也可能错，用户可改 `samples.json`。）

### Task 7: 存量补齐 + 第一份简报

**Interfaces:**
- 前提：`projects` 表已由 Worker 10:00 UTC 的 `linkProjects` 填好（2026-10-18 06:00 纽约之后）。

- [ ] **Step 1: 查未分类项目数**：`SELECT COUNT(*) FROM projects p WHERE NOT EXISTS (SELECT 1 FROM classifications c WHERE c.project_id = p.id AND c.taxonomy_version='v1')`。
- [ ] **Step 2: 循环 `RemoteTrigger run`（`MODE=backlog`）**，每轮完成后看 JSON 的 `classified` 和 `errors`，直到 Step 1 为 0。预计 915 ÷ 150 ≈ 7 轮，每轮等上一轮 `finished_at` 再触发。
- [ ] **Step 3: 验证**：`SELECT primary_cat, COUNT(*) FROM classifications WHERE taxonomy_version='v1' GROUP BY 1`；`off-topic` 比例记进 ledger；抽 5 个 `unsure` 看理由是否合理。
- [ ] **Step 4: `curl https://glasses.haoli-agi.com/api/brief`** 有内容；Notion 父页下有当天子页。
- [ ] **Step 5: 把 `/api/projects` 返回的前 20 个项目的分类贴给用户看一眼。**

### Task 8: 收尾

- [ ] **Step 1: README「Routine」节补上实际的 trigger_id、Notion 父页、手动触发命令（RemoteTrigger run + MODE）。**
- [ ] **Step 2: `bun run check` 全绿；`bun run ship` 部署 Task 1–2 的 API 变化（部署前问用户）。**
- [ ] **Step 3: Commit、push；ledger 收尾；最终自审（无 subagent 时自审，并在收尾信息里说明）。**
