# Even 开发者生态看板（even-dev-radar）设计

日期：2026-10-17。状态：用户已回答全部待决项，进入实施计划。

## 1. 这是什么、为什么

一个公开网站，每天自动追踪 Even Realities（G2 / R1 / Even Hub）周围的开发者在做什么，把项目归类放到一张地图上，标出需求有、项目少的空白，并每天早上给出一份简报。

为什么现在做：这个市场还小（Even 销量刚过 1 万副，GitHub 相关仓库 480 个，每月新增 40–80 个），现在能做全量扫描并持续跟踪；等它大了就扫不全了。看板是第一阶段"摸清市场"的工具；第二阶段用它找我们自己要做的应用方向。

用户每天早上第一眼要看到的两样东西：
1. 昨天的增量：新项目、有更新的项目、Reddit 在吵什么、哪个方向在升温。
2. 地图上我们能切入的地方。

## 2. 目标 / 非目标 / 反目标

目标
- 四个渠道（GitHub、npm、Reddit、Hacker News）每天自动抓，网撒得广（见 §4），原始数据全存，可以回溯重分类。
- 每个项目有一级类、二级场景、若干标签；分类由 Claude 打，用户可以改。
- 地图页能看出簇和空白；简报页能一分钟读完。
- 站点公开、带非官方声明、符合 Even Realities 的品牌感（见 §9）。

非目标（第一版不做）
- 不抓 Reddit 评论区、不抓 X、不抓 Discord 消息（Discord 只记成员数）。
- 不做竞品（Meta、Mentra、Rokid……），但数据结构留 `platform` 字段，以后能加。
- 不做用户登录、评论、订阅推送。
- 不做 Even Hub 商店的自动抓取（见 §8）。

反目标（做出来也算失败）
- 分类骨架写死在代码里，想换一种切法要重抓。
- 简报是流水账（"新增 7 个仓库"），而不是判断（"agent 遥控已经 14 个，别再进"）。
- 日任务依赖 Mac 开机。
- 用付费 API key 调模型；必须走用户的 Claude 订阅。

## 3. 架构

三个部件，一个数据库：

```
Cloudflare Worker (even-dev-radar)
 ├─ cron ×3（纽约 05:00 / 05:10 / 05:20）：抓 GitHub / npm / Reddit+HN → D1 raw 表
 ├─ /api/*：给网页读 D1（只读，带缓存）
 └─ 静态站 public/：首页=简报、地图、项目库、需求库、关于

Claude Code 云端 Routine（每天纽约 06:30，用订阅）
 └─ 通过 Cloudflare 连接器读 D1：给未分类条目打标签、算当天升温方向、写简报 → 写回 D1

Mac 一次性脚本（存量补齐）
 └─ 本机跑，用 wrangler d1 execute --remote 灌入历史数据；之后不再需要 Mac
```

已验证的事实（2026-10-17 试验）：
- Routine 用 Cloudflare 连接器能读也能写 D1（`d1_database_query`，INSERT 成功）。
- Routine 沙箱默认出网被拦（GitHub API 403，Reddit/HN/npm 下载量 API 全 403），只有 npm registry 搜索通。所以抓取必须在 Worker。
- Cloudflare 免费版每次 cron 调用最多 50 个子请求（even-ai-worker 已按 45 设上限）。每天总请求量约 30–60，拆 3 个 cron 各自在上限内。
- Routine 最小 cron 间隔 1 小时；`run` 可随时手动触发；每次是独立沙箱，跨次状态只能靠 D1。

## 4. 抓取范围（Worker）

关键词集合（所有源共用，大小写不敏感）：
`"even realities"`, `"even g2"`, `"even g1"`, `evenhub`, `"even hub"`, `"even r1"`, `"even terminal"`, `@evenrealities`, `even_hub_sdk`, `.ehpk`

GitHub（REST + 搜索 API，用 PAT）
- 仓库搜索：每个关键词按 `pushed` 排序取前 2 页；另外按 topic `even-realities`、`even-g2`、`evenhub`、`smart-glasses`（后者只收描述里命中关键词的）。
- 代码搜索：`"@evenrealities/even_hub_sdk"` 和 `filename:app.json "package_id"`，抓到 README 里没写 Even 的项目。代码搜索限每分钟 10 次，每天只跑一轮。
- 每个新仓库或 `pushed_at` 变化的仓库：拉 README（`/repos/{o}/{r}/readme`，原文存库）、stars、forks、language、topics、license、homepage、owner 类型。
- 每天统计：新建数、有更新数、star 变化。star/forks 全量刷新用 GraphQL 一次查 100 个仓库（480 个仓库 = 5 个请求），不逐仓 GET。
- Reddit / HN 上宣布"我做了一个 X"的帖子（flair 为 EvenHub/AppDev，或 Routine 判断为发布帖）也算项目，`source=reddit`，即使没有仓库和 npm 包。Even Hub 商店里的闭源 app 多数只会以这种形式出现，不收就会系统性漏掉。

npm
- 搜索同一组关键词；SDK `@evenrealities/even_hub_sdk` 的 dependents 列表（registry 的 `dependents` 字段 / npm 网页接口，builder 决定）。
- 所有已知包每天记一次 `downloads/point/last-day`。官方包单列。

Reddit（官方 OAuth 应用，script 类型，只读）
- r/EvenRealities 的 `new` 全量翻到上次游标。
- r/smartglasses、r/augmentedreality、r/ClaudeAI、r/LocalLLaMA 里搜关键词，取新帖。
- 存：标题、正文、flair、分数、评论数、作者（存但不展示）、链接、创建时间。分数和评论数每天刷新最近 14 天的帖子。

Hacker News（Algolia API）
- `search_by_date` 查 `"even realities"` 和 `"even g2"`，story 和 comment 都收。

Discord
- 每天记一次邀请链接返回的成员数和在线数（公开接口），只做趋势线。

通用
- 每个源一个模块，统一接口 `fetchSince(cursor) → items[]`；每个源在 `sync_state` 表存游标和上次成功时间。
- 原始 JSON 存 `raw` 列，不删不改。
- 失败不重试超过 2 次；失败写 `sync_state.last_error`，网页"关于"页显示每个源最近一次成功时间。
- 错过一天，下次运行按游标自动补。

## 5. 数据模型（要点，字段细节交给 builder）

- `items`：所有抓到的东西，一行一条。`source`（github/npm/reddit/hn/discord）、`external_id`、`kind`（repo/package/post/comment/story）、`title`、`body`（README / 正文全文）、`url`、`author_hash`、`created_at`、`fetched_at`、`metrics`（JSON：stars/downloads/score……）、`raw`（JSON）、`platform`（固定 `even`）。
- `projects`：从 items 里认出来的"一个项目"。同一个项目可能同时有 GitHub 仓库、npm 包、Reddit 发布帖；用 URL 互指和名字匹配合并（builder 决定规则，宁可不合并也不要错合）。
- `classifications`：`project_id`、`taxonomy_version`、`primary`、`scene`、`tags`（JSON）、`confidence`、`by`（claude/user）、`reason`（一句话）、`at`。一个项目可以有多条，取最新的用户版，其次最新的 claude 版。
- `demand_signals`：从 Reddit/HN 帖子里抽出来的"有人要 X"：`item_id`、`want`（一句话）、`primary`、`scene`、`strength`（分数+评论数）、`at`。
- `metric_daily`：`entity`（project/package/subreddit/discord）、`date`、`metric`、`value`。趋势线用。
- `briefs`：`date`、`markdown`、`json`（结构化：新项目、升温方向、空白提醒）。
- `taxonomies`：`version`、`json`（一级/二级/标签的定义和归类规则原文）。

## 6. 分类骨架 v1（临时，可换）

一级按"用这个功能那一刻，戴眼镜的人注意力对着什么"：

| 一级 | 二级场景 |
|---|---|
| to-people 面对他人 | 面对面交谈 / 开会课堂 / 上台表演 / 远程沟通 |
| to-world 面对世界 | 步行通勤 / 开车骑行 / 运动户外 / 旅行观光 |
| to-agent 面对机器 | AI agent 工作 / 状态面板 / 控制设备 / 问 AI |
| to-self 面对自己 | 记忆笔记 / 学习 / 专注健康 / 消遣 |
| platform 平台层 | 工具链 / 替代系统与逆向 |

标签（不做轴，但每个项目都打，方便以后换切法）：
- 替代论：`replaces:phone` / `replaces:paper` / `replaces:person` / `replaces:desk` / `replaces:nothing`
- 交互节奏：`rhythm:push` / `rhythm:stream` / `rhythm:pull` / `rhythm:record`
- 能力：`cap:sense` / `cap:memory` / `cap:express` / `cap:act`
- 技术：`uses:even_hub_sdk` / `uses:custom_firmware` / `uses:claude_code` / `uses:codex` / `uses:openai_compatible` 等，模型从 README 里抽。

用户明确说过：这个骨架是灵感，不是判断；等看熟了会重切。所以 `taxonomy_version` 必须贯穿，换版本时 Routine 对全部项目重打一遍，旧版保留。

Routine 遇到放不进去的项目，打 `primary=unsure` 并写理由；简报里单列"待定"。

## 7. Routine 每天做什么（用订阅）

输入：D1 里 `classifications` 没有当前 taxonomy 版本记录的项目；最近 24 小时的 Reddit/HN 帖子；最近 7 天的 `metric_daily`。

1. 分类：每个项目读标题、描述、README 前 3000 字，输出一级、二级、标签、置信度、一句话理由。一次最多 60 个项目，多的留到第二天（存量补齐那几天单独手动触发几轮）。
2. 需求抽取：每条新 Reddit/HN 帖判断是不是在"要一个功能"或"抱怨一个缺失"，是就写进 `demand_signals`，带一级/二级。
3. 升温：按一级/二级算最近 7 天新增项目数、star 增量、Reddit 讨论数，和前 7 天比。
4. 空白：每个二级格子算 `demand_strength / (projects + 1)`，取前 5 个作为"今天值得看的空白"。
5. 写简报：固定结构，总长 300 字以内中文 + 链接：
   - 一句话总判断
   - 新项目（≤5 条，每条一行：名字、一级/二级、为什么值得看）
   - 升温方向（≤3）
   - 空白提醒（≤3，带 Reddit 原帖链接）
   - 待定分类（如有）
6. 写回 D1；最后一条消息只输出 JSON 汇总（成功数、失败数）。

Routine 的 prompt 和归类规则放在仓库里（`routine/`），Routine 配 git source 自动 clone 读取；改规则只改文件。

## 8. Even Hub 商店校验（人工、两周一次）

2026-10-17 已验证：开发者站 `hub.evenrealities.com/hub` 登录后只有"My projects"（`/api/v1/apps/list` 返回开发者自己的应用，未登录 401），网页上没有公开商店目录和接口。商店目录只在 Even 手机 App 里。所以：
- 每两周一次，用 macOS 的 iPhone 镜像 + Computer Use 打开 Even App 的 Hub 商店滚动截图，整理成 JSON 灌库（用户需在场解锁手机）。第一次做之前先问用户。
用途：算覆盖率——商店里的 app 有多少在前四个源里已经出现。覆盖率 > 80% 就不再加投入。

## 9. 网页

五个页面，静态 HTML + 少量 JS，从 `/api/*` 读数据：

1. **今天**（首页）：日期、简报正文、四个数字（项目总数、昨日新增、7 天升温第一名、空白第一名）、各源最近抓取时间。
2. **地图**：一级/二级格子布局，每格里是项目点，点的大小＝关注度（stars/下载/帖子分数），颜色＝标签（可切换替代论 / 节奏 / 能力三种上色），格子底色＝需求强度。点进去看项目卡。簇之间的连线按共享标签画，默认关，可开。
3. **项目库**：表格，可按一级、二级、标签、源、时间筛选。改分类的通道：仓库里 `routine/corrections.json`（项目 id → 一级/二级/标签），用户让 Claude 改这个文件并提交，Routine 每天先应用它再分类（`by=user`）。网页上不做写入口。
4. **需求**：`demand_signals` 列表，按格子聚合，每条带 Reddit/HN 原帖链接。
5. **关于**：方法、数据源、非官方声明、隐私说明、分类规则原文、更新时间。

品牌方向（从 evenrealities.com 提取，2026-10-17）：
- 近黑 `#232323` 而非纯黑；灰阶 `#f4f4f4 → #2a2a2a` 十二级；唯一亮色黄 `#fef991`；蓝 `#4b7eb9`、红 `#ff5454` 只做功能色。
- 官网字体 FKGroteskNeue 是商业字体，不用；用 OFL 的 grotesk（Inter / Geist 之类，builder 定），中文 Noto Sans SC。
- 白底、大留白、短陈述句、图片主导；地图页可以用"眼镜显示"的单色绿做一个 HUD 质感的局部，不做全站。
- 不用 Even 的 logo、不叫 "Even Hub"，站名待定（builder 提 3 个，用户选）。页脚和关于页写"非官方，与 Even Realities 无关联"。
- 设计流程：用 huashu-design 出三个方向初稿给用户选，定稿后用 luxury-taste-council 审一轮。

隐私与转载：
- Reddit 只展示标题、分数、评论数、一两句摘录（≤200 字）和链接，不展示用户名；README 存全文，只展示前 300 字。
- 统计脚本沿用 atlas 的做法（不存 IP，无 cookie），或第一版不加统计。
- 公开可索引（不加 noindex）。

## 10. 部署与运维

- 域名：`glasses.haoli-agi.com`（我的选择；以后扩到别的眼镜品牌不用改名）。Cloudflare 账号同 atlas，`custom_domain` 绑定。
- Worker 名 `even-dev-radar`，D1 名 `even-dev-radar`（试验库 `even-dev-spike` 删除）。
- 仓库：`Even-Realities/code/even-dev-radar/`，git 初始化，推到 GitHub 私有仓库 `Cherrie-on-the-top/even-dev-radar`（Routine 要 clone 它读 prompt 和规则）。
- 秘钥：GitHub PAT（只读 public_repo 范围）、Reddit client id/secret 放 Worker secret；Routine 不需要秘钥。
- 命令沿用 atlas 习惯：`bun install`、`bun run test`、`bun run typecheck`、`bun run check`、`bun run ship`（部署前问用户）；wrangler 用项目内 `./node_modules/.bin/wrangler`。
- 存量补齐：本机脚本一次性跑 GitHub 480 仓库 + README、npm 全部包、Reddit r/EvenRealities 过去一年、HN 全部；灌库后手动触发 Routine 几轮分类（每轮 ≤60 个）。
- 运维页面：`/api/health` 返回各源最近成功时间；"关于"页可见。

## 11. 留给 builder 的

- D1 表字段、索引、迁移文件。
- 项目合并规则（GitHub ↔ npm ↔ Reddit 发布帖）。
- 地图的具体布局算法和交互细节（在品牌方向内）。
- 三个 cron 的拆分方式，只要每个调用 < 45 个子请求。
- Routine prompt 的措辞，只要输出结构符合 §5。
- 站名候选、字体选择。
- 测试范围：抓取模块用录制的固定 JSON 做单测；Routine 的分类用 10 个人工标注样本做一次对照。样本由 builder 从已知项目里选并先标好，用户花 5 分钟复核；及格线：一级对 8/10，二级对 6/10；不及格改 prompt 再跑，不改骨架。

## 13. 用户已决定（2026-10-17）

1. **留在 Cloudflare 免费版，不升 Paid。** 因此：
   - 用满 5 个 cron 触发器（纽约 04:30 / 04:45 / 05:00 / 05:15 / 05:30，具体由 builder 定），每次调用子请求 ≤ 40（含 D1 查询，D1 写用 `batch()`），全天预算 ≈ 200。
   - D1 里一张 `fetch_queue` 表：每次 cron 先放入当天的固定任务（搜索查询），再从队列按优先级取任务执行到预算用完；README 拉取、npm 逐包下载量、分数刷新都是队列任务，当天做不完顺延。
   - star/forks 全量刷新（GraphQL 批量）每周一次；npm 逐包下载量每包每 3 天一次（官方包每天）；Reddit 分数刷新只刷最近 7 天。
   - 搜索关键词从 10 个减到 6 个主词（`"even realities"`、`"even g2"`、`evenhub`、`"even hub"`、`@evenrealities`、`even_hub_sdk`），其余 4 个每周轮一次。
2. **站点双语。** 界面、分类标签、简报都是中英两份：页面右上角中/EN 切换（默认跟浏览器语言，记在 localStorage），简报 `briefs` 表存 `markdown_zh` 和 `markdown_en`，Routine 一次写两份。关于页、非官方声明也两份。

3. **第二阶段补充（2026-10-17 晚）**：
   - 分类骨架加一个一级值 `off-topic`（与 `unsure` 并列）：Routine 判定与 Even 眼镜无关的项目打它，不进地图、不进简报，`/api/projects` 默认不返回（`?include=all` 才返回）。
   - 简报投递：第二阶段加 `GET /api/brief`（最新一份或 `?date=`），并由 Routine 同步写进 Notion 的「Even 雷达日报」页（每天一个子页）；网页上线后撤 Notion。
   - GitHub 私有仓库 `Cherrie-on-the-top/even-dev-radar` 已建（Routine 的 git source）。
   - Worker 的 GITHUB_TOKEN 暂用 gh 登录 token，用户确认权限范围可接受。
   - Reddit 官方 API 需走工单（2026-10 起新建 script 应用被 Responsible Builder Policy 拦），工单已提交；批复前 Reddit 源缺席，需求信号先只靠 HN。
   - 第一阶段上线实测：免费版每账号 5 个 cron 触发器已用满，`*/15 9-10 * * *` 一条表达式；`"even hub"` 关键词改为 `"even hub" NOT event NOT events`。

## 12. 需要用户动手的事（builder 不能代做）

1. Reddit：建一个 script 类型的 OAuth 应用，给出 client id / secret。
2. GitHub：建一个只读 fine-grained PAT 给 Worker 用；同意创建私有仓库 `even-dev-radar`。
3. Even Hub：在内置浏览器里登录一次开发者站（§8）。
4. 批准部署到 `glasses.haoli-agi.com` 和创建 D1 / Routine。
5. 复核 10 个分类样本（§11）。
6. 回答 §13 的两个问题。
