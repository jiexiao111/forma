# SPEC 自动交付

接受正文和批准合并是两次决定。只有显式启动交付才会推送。脚本在本机运行，不调用大模型，不安装应用，不合并 PR。

## 送审后登记一次

确认已安装支持[逐条接受回执](../Codex%20协作/决策复核.md#续改和失效)的正式版。原普通会话在绑定任务的仓库根目录，按[交付约定](../../collaboration/开发与交付.md#按功能提交)核对完整批次和当前 `origin/main`。趁全部建议还在待审，给出一行可公开的标题、本批全部文档和本功能独占的实现、资源与测试。示例仅说明输入格式。

```sh
node scripts/deliver.mjs prepare spec-receipts <<'JSON'
{"title":"核对 SPEC 接受回执","documents":["AGENTS.md"],"files":["service/spec.mjs","tests/delivery-receipts.test.mjs"]}
JSON
```

功能名用小写英文、数字和短横线。文档限仓库根目录或 `docs/` 下的 Markdown。其他位置的文档、隐藏路径或脚本不支持的文件交 AI 处理。纯文档的 `files` 传空数组。不要列自动索引。同篇混有其他改稿、一个源文件包含多项工作或无法确认归属，先交给 AI 拆分。不要按工作区全选。

`scripts/delivery/scope.mjs` 核对建议归属、拟稿和索引预告。`scripts/delivery/flow.mjs` 在本工作树的 Git 目录下保存范围、摘要、建议编号和进度。每批登记一次，不复制原话、稿件或凭据。

## 接受后运行

```sh
node scripts/deliver.mjs check spec-receipts
node scripts/deliver.mjs run spec-receipts
```

`check` 可选，只验证。通常直接执行 `run`。也可提前启动 `run spec-receipts --wait`，每五秒查本机回执，遇到分步写入会短暂重读一次，收齐后自动交付。待审期间按 Ctrl+C 取消等待。无需再发起对话。

1. `scripts/delivery/receipts.mjs` 对照任务、会话和每条接受记录。逐篇比对正式正文、实现和测试，索引只允许预告的变化。拒绝后手工补字无法证明接受。登记稿、分次核对与保存共用 UTF-8 编码规则。`tests/delivery-receipts.test.mjs` 验证 BOM 和 CRLF 保留。模拟最后一条写入后中断，独立检查不补回执，服务重开文档核实后才通过。
2. `scripts/delivery/git.mjs` 在独立工作树核对暂存内容，运行影响分析、文档检查和服务与界面回归。涉及应用输入时运行 `node scripts/update.mjs --check`，包含三轮隔离验证。只豁免两张自动索引的篇幅提醒。保留原工作树、暂存区和其他会话改动。
3. 核对远端基线和同名分支。通过后提交，复核[技术贡献](技术贡献归档.md)的 Git 关联，仅在远端分支不存在时新建 `codex/<功能名>`。`scripts/delivery/github.mjs` 向同一 GitHub 仓库的 `main` 提 PR。Git 需要推送权限，PR 接口使用 `GH_TOKEN`、`GITHUB_TOKEN` 或 Git 的 HTTPS 凭据。

## 读懂结果

- `pending` 退出码 2，仍有待审或已取消等待。
- `needs-ai` 退出码 1，交给 AI 查看阶段、原因和已完成步骤。要求调整、旧版缺回执、文件或基线变化、检查有待判断项及网络异常均停止。脚本不会自行上传诊断或启动模型。
- `awaiting-approval` 返回提交、分支和链接。用户批准当前版本并实际合入后才[同步本地 main](合并后同步.md)。交付时加 `--watch-merge` 可接续等待。重跑复用已核对的提交和 PR。GitHub 明确拒绝创建时可在恢复权限后重跑。结果不明时只查远端，不重复请求创建。

若已调整需求，停止旧等待。尚未提交的改稿重新送审后用新功能名登记，若已提交或已有 PR，交给 AI 沿用原分支和 PR。不要手改登记记录。

`tests/deliver.test.mjs` 用临时 Forma 数据和本地 Git 远端验证隔离、等待重读、失败中止和重跑。嵌套回归用替身。`tests/delivery-github.test.mjs` 模拟 GitHub 响应。实际交付 PR #12 时，脚本创建了 PR，未自动合并。

[审阅边界](../../architecture/Codex%20协作/改稿与审阅.md) · [返回开发与测试](README.md)
