# beiming-film 的正负触发评测

每个文件一份用例，和同目录上一级的 `trigger-evals.json` 一一对应（文件名 = 用例 id 去掉 `film-` 前缀）。frontmatter：`description`（一句话）、`tags`（`positive` / `negative` 二选一）、正例另有 `covers`（引用 `references/` 下的文件名，不带扩展名）、`expected_outcome`（应否触发、触发后落在哪里）；正文是用户口径的需求原文。

- **正例（4）**：水墨短片、光追产品片、质检返修、只用 MCP 出片；`covers` 合起来覆盖 `references/` 全部文件。
- **负例（4）**：只改 TSL 着色（归 beiming-tsl）、只建模型（归 beiming-model）、剪辑现成素材、只写剧本。

改 SKILL.md 的触发边界时同步改这里；跑校验：`node --test tests/agent-layer/public-skills.test.mjs`。
