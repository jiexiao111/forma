# SPEC 自动交付

接受正文和批准合并是两次决定。只有显式启动交付才会推送。脚本在本机运行，不调用大模型，不安装应用，不合并 PR。

## 送审后登记一次

用支持[逐条接受回执](../Codex%20协作/决策复核.md#续改和失效)的正式版，在原普通会话绑定的仓库根目录[核对范围](../../collaboration/开发与交付.md#按功能提交)。待审时列明公开标题、整批文档和独占文件。

```sh
node scripts/deliver.mjs prepare spec-receipts <<'JSON'
{"title":"核对 SPEC 接受回执","documents":["AGENTS.md"],"files":["service/spec.mjs","tests/delivery-receipts.test.mjs"]}
JSON
```

功能名用小写英文、数字和短横线。`documents` 收根目录和 `docs/` 下的 Markdown，也收 `skills/<技能名>/SKILL.md`。`scripts/skill-document.mjs` 统一校验 Skill 路径。拒绝隐藏路径、符号链接和越界路径。`files` 只列本批实现、资源和测试，纯文档传空数组。自动索引不用列。混改先拆分。

`scripts/delivery/scope.mjs` 和 `scripts/delivery/flow.mjs` 核对建议、拟稿与索引，在本地 Git 目录登记，不存原稿或原话。

**接受后补登记**仅限保留可信原送审稿的已有文档。`prepare` 增传 `recovery`，含原 `group`、`spec` 与逐篇 `documents`。`scripts/delivery/recover.mjs` 从 Git 基线重放，核对决策、原话、逐篇编号、字节和索引。回执不保存改稿内容，不能从现稿倒推。缺项、续改或部分接受即停。

`tests/delivery-recover.test.mjs` 用临时 Forma 资料库核对接受前后的清单。

## 接受后运行

```sh
node scripts/deliver.mjs check spec-receipts
node scripts/deliver.mjs run spec-receipts
```

整批接受后 `run`，`check` 只验证。加 `--wait` 只等回执，每五秒检查一次，写入中会重读，Ctrl+C 取消。

**前置交付**在登记时传 `after`。`slug` 指向本工作树已登记且接受的功能。已发布时加 `commit` 固定远端跟踪分支提交。`scripts/delivery/predecessor.mjs` 核对预期合并结果。索引同键冲突即停。实际主线须包含指定提交且整树一致。只有一个直接后批且整批接受时核实其登记与回执，只复制前批索引到隔离副本。

1. `scripts/delivery/receipts.mjs` 逐条核对会话和接受回执，再比对正文、实现、测试及预告索引。拒绝后补字无效。`tests/delivery-receipts.test.mjs` 验证 BOM、CRLF 与中断恢复。
2. `scripts/delivery/git.mjs` 在隔离工作树核对范围、影响和文档，回归服务与界面。应用变更用 `node scripts/update.mjs --check` 做三轮隔离验证。只豁免两张索引的篇幅提醒，保留原工作树和暂存区。
3. 核对远端基线和分支后提交，复核[技术贡献](技术贡献归档.md)关联。只新建 `codex/<功能名>` 分支。`scripts/delivery/github.mjs` 向原仓库 `main` 提 PR。须有推送权限及 `GH_TOKEN`、`GITHUB_TOKEN` 或 Git HTTPS 凭据。

## 读懂结果

- `pending` 退出码 2，仍待审、已取消等待或需先合入前置交付并同步 `main`。
- `needs-ai` 退出码 1。AI 核对阶段、原因与进度。基线、范围、回执或检查异常均停止，不自动上传诊断。
- `awaiting-approval` 返回提交、分支和链接。批准并实际合入后才[同步本地 main](合并后同步.md)。加 `--watch-merge` 接续等待。重跑复用已核实的提交和 PR。创建结果不明时只查远端。

需求变化先停等待。未提交则重审后换名登记，已提交则沿用原分支与 PR。不要手改记录。

`tests/deliver.test.mjs` 用临时 Forma 和本地 Git 远端验证混合登记、前置合入和重试，嵌套回归用替身。`tests/delivery-github.test.mjs` 模拟 GitHub。PR #12 实测创建后未自动合并。

[审阅边界](../../architecture/Codex%20协作/改稿与审阅.md) · [返回开发与测试](README.md)
