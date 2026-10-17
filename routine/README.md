# routine/

这个目录给云端 Routine（Anthropic Routines，用 Claude 订阅额度）读。Routine 每天 clone 本仓库的 `main`，按 `DAILY.md` 执行：给 D1 里的新项目分类、从帖子抽需求、算升温和空白、写中英双语简报进 D1 和 Notion。Worker 不读这里。

| 文件 | 作用 |
|---|---|
| `DAILY.md` | Routine 的完整操作手册。触发事件只有一句"读这个文件并执行"，所以它必须自足。 |
| `taxonomy-v1.json` | 分类骨架 v1：一级、二级场景（中英文）、标签、归类规则原文。Routine 每次把它 `INSERT OR IGNORE` 进 `taxonomies` 表。 |
| `corrections.json` | 人工修正：`{ "<project slug>": { "primary", "scene", "tags"?, "reason" } }`。Routine 每天先应用它（`by = 'user'`），再分类其他项目。 |
| `samples.json` | 10 个人工标注样本，`MODE=sample-check` 时用来对照 Routine 的判断（不写 D1）。 |

## 改分类

改 `corrections.json`，提交到 `main`。次日 Routine 生效；要立刻生效就手动触发一次（见根目录 README 的 Routine 一节）。网页上没有写入口。

## 换骨架版本

1. 复制 `taxonomy-v1.json` 为 `taxonomy-v2.json`，改内容和 `version`。
2. `DAILY.md` 里的版本号改成 `v2`。
3. 手动用 `MODE=backlog` 触发几轮，让 Routine 给全部项目按 v2 重打一遍；v1 的 `classifications` 行保留。

## 约束

- Routine 沙箱不出公网，所有数据只来自 D1；抓取在 Worker 侧。
- Routine 不 commit、不 push；它只读这个目录。
- `test/routine-files.test.ts` 会校验这几个 JSON 互相一致（样本和修正只能用骨架里存在的一级、二级和标签）。
