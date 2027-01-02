# Forma 协作约定

## 核心规则

- 一次讨论一个主题。明确要求实施时，保留用户原话和后续更正，在授权范围内直接实现、验证。变更既定行为或扩大范围先确认。
- 重构、代码修改、新增需求和 Forma 文档变更由主会话验证后主动[送审](docs/collaboration/开发与交付.md#交付前复核)，无需用户提醒。只讨论、只检查或无变更时跳过。
- 在开发目录用 `git rev-parse --show-toplevel` 定位本次 `01_forma` 工作树。核对 Forma 任务根的实际路径，绑定不符先按权限纠正并重读，无法确认就暂停送审并说明。不得按同名猜测或改投未命名草稿。
- 每次请用户评审时，在 Codex 右侧打开或复用该工作树的 Forma 页面，进入「全部」→「按决策复核」，展开本批变更。核对工作树、批次与文档，报告待审数和冲突，保留其他批次和已有选择。页面未确认显示时如实说明。
- 送审前执行[独立 SPEC 复核](docs/collaboration/SPEC%20复核.md)。先盲评预期，再核对实现与验证结果，自动生成 1～3 条体验用例。按决策突出 AI 新增行为、约定变化、待判断问题和验证缺口。用户可跳过体验。收到调整反馈先修正、复验再送审，反馈不代替接受。
- 开发前查[关键决策](docs/collaboration/关键决策.md)。AI 送审时识别长期取舍，理由留在原文。整项接受后自动更新索引。
- 实施者[同步文档](docs/collaboration/文档维护.md)。开发前核对 Git 工作区，交付前运行 `node scripts/inspect.mjs`，复核关联测试、文档及遗漏。功能、设计限制或调研结论变化时，即使没有代码改动也要更新相关说明。
- 交付时从实测提炼[技术贡献](docs/collaboration/技术贡献.md)，关联决策、验证和 Git 提交，不推测收益。
- [按功能交付](docs/collaboration/开发与交付.md#按功能提交)。提交前每轮 SPEC 送审后、接受前，主会话自动沿用原功能名执行 `node scripts/deliver.mjs prepare <功能名>`，列当轮待审文档和完整实现文件。保留原需求，依次追加更正。无需用户另行确认登记。整批接受后用 `run` 检查、回归、推送独立功能分支并提 PR。用户明确批准当前版本后才合并，禁止直推 `main`。用 `run <功能名> --watch-merge` 前台等待实际合并并同步本地 `main`，或合并后用 `sync`。只消除本批与合入版本完全一致的改动，保留并行工作。常规流程不用模型，异常或语义判断交给 AI。
- PR 创建成功后，主会话立即[回写 Backlog](docs/collaboration/开发与交付.md#回写-backlog)，无需等待合并。只改主检出的本地 `docs/backlog/README.md`，不暂存、不提交、不纳入本次 PR。
- 开发、调试、送审和每轮反馈只做当前功能及受影响范围的专项验证。提交前由主会话用 `node scripts/deliver.mjs run <功能名>` 对最终版本统一做一次全量回归，通过后再提交。不要在迭代期间或交付脚本前重复运行全量回归，包括 `node scripts/update.mjs` 和 `--check`。只用临时样例测试，保留用户页面。安装后核对服务重启和原网址资源。
- [实测资源自动清理](docs/engineering/开发与测试/实测资源清理.md)。按 worktree 登记自建资源，真实 Codex 测试使用 `withLiveTest`。成功或失败均立即停服、归档测试会话、核对工程成员后清理，Environment Cleanup Script 兜底。禁止按名称删除。归属不明或有其他会话时保留并报告。

## 按任务阅读

- 了解用法与需求，读[使用指南](README.md)和[产品说明](PRODUCT.md)。经用户确认暂缓的重要事项归入[暂缓事项](docs/backlog/README.md)。
- 修改界面，先读[设计说明](DESIGN.md)，再按[设计执行规范](docs/design-spec/README.md)验收。
- 开发前查[架构说明](ARCHITECTURE.md)与[工程记录](docs/engineering/README.md)，遵循[开发与交付](docs/collaboration/开发与交付.md)。
- 修改文档前读[协作规范](docs/collaboration/README.md)。改后运行 `node scripts/check-docs.mjs`，按[文档检查](docs/collaboration/文档检查.md)复核。通过 Forma 送审后不代替用户接受。
