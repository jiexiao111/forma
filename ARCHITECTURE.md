# Forma 的本地优先架构

Forma 以 Mac 上的 Markdown 文件为准。「所有文件」主窗口、Codex 侧栏和独立浏览器共用 Web 编辑器。只要本地服务在运行，即使 Codex 暂时不可用，也能在主窗口或独立浏览器中编辑和保存。

![Forma 架构图。macOS 原生应用提供入口，两个入口共用 Web 工作台，本地服务负责文件读写和 Codex 协作。](docs/architecture/forma-architecture.svg)

[打开交互式架构图](docs/architecture/forma-architecture.html)

## 一次改稿如何回到原文件

1. **macOS 应用**管理本地服务，提供 Dock 主窗口和菜单栏快捷操作。用户在「所有文件」中选中《操作指南》，点击「在 Codex 中打开」，选中第一段，将[润色要求发到主聊](docs/architecture/Codex%20协作/改稿与审阅.md)。
2. **本地服务**核对任务、文档和版本。Codex 可以参考全文，修改范围限于第一段。用户此时可以切到另一篇文档。
3. **Web 工作台**在《操作指南》上标出待审建议。同一会话完整覆盖旧建议时，只保留新版待审。用户可在原文或任务中[集中审阅](docs/architecture/Codex%20协作/改稿与审阅.md)。批量接受逐篇写入并跳过冲突，批量拒绝会移除选中的冲突建议。重新生成只更新待审建议。启用[关键决策索引](docs/collaboration/关键决策.md)后，收齐本项接受记录才更新。启用技术贡献表后复用同一组记录，工程依据另行核对。

## 关键边界

**文件树按磁盘路径展开。** 「所有文件」合并工程、已选目录和单篇授权。会话关联不增加文件层级。只打开单篇不会授权相邻文件。

**一条已关联的 Codex 会话对应一个工作台。** 工作台有专属地址，分别记录可为空的目录和文档。重开时恢复这两项选择。多条会话可共用一份原稿，各自选篇。从「所有文件」返回时按会话和地址复用标签。旧地址对应多条会话时，先[识别 Codex 选中的会话](docs/architecture/Codex%20协作/会话关联.md)，无法确认时再由用户选择。

**会话权限决定 Codex 能否直接写文件。** 绑定已有会话保留原权限，不能保证立即只读。需要保护原稿时新建只读会话。由 Forma 核对任务和版本后[接收多篇建议](docs/architecture/文档与存储/任务与目录.md)，正文经用户接受才写入。创建目录和保存指定文本素材由服务直接完成。

## [架构场景](docs/architecture/README.md)

[系统组成](docs/architecture/系统组成/README.md) · [文档与存储](docs/architecture/文档与存储/README.md) · [Codex 协作](docs/architecture/Codex%20协作/README.md) · [素材与引用](docs/architecture/素材与引用/README.md)

实现流程、异常处理、实机验证和隔离实验见 [Codex 工程记录](docs/engineering/README.md)。[查看产品设计](PRODUCT.md)
