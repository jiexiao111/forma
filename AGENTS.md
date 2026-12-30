# Forma 协作约定

## 核心规则

- 一次讨论一个主题。方案确认后直接记录，后续调整更新原文。范围内自主实现，改变产品行为或范围前先与用户确认。
- 实施者负责[同步文档](docs/collaboration/文档维护.md)。开发前核对 Git 工作区，交付前运行 `node scripts/inspect.mjs`，复核关联测试、文档及遗漏。功能、设计限制或调研结论变化时，即使没有代码改动也要更新相关说明。
- 改动应用、服务或工作台时，统一通过 `node scripts/update.mjs` 交付。并发请求自动排队，重复请求合并。Forma Test 隔离验证和回归测试全部通过后才按需安装。保留现有页面，不用真实文档或会话测试。安装后确认服务重启、原网址加载新版资源，内容相同时保留原服务。

## 按任务阅读

- 了解用法与需求，读[使用指南](README.md)和[产品说明](PRODUCT.md)。经用户确认暂缓的重要事项归入[暂缓事项](docs/backlog/README.md)。
- 修改界面，先读[设计说明](DESIGN.md)，再按[设计执行规范](docs/design-spec/README.md)验收。
- 开发前查[架构说明](ARCHITECTURE.md)与[工程记录](docs/engineering/README.md)，遵循[开发与交付](docs/collaboration/开发与交付.md)。
- 修改文档前读[协作规范](docs/collaboration/README.md)。改后运行 `node scripts/check-docs.mjs`，按[文档检查](docs/collaboration/文档检查.md)复核。通过 Forma 送审后不代替用户接受。
