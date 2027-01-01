# Backlog

## [Forma 正式发布与 Apple 开发者续费](正式发布与续费.md)

**说明**　请帮我判断 Forma 何时需要加入或续费 Apple Developer Program。目前只在自己的 Mac 上使用，本机签名已够用。准备首次通过 GitHub Releases 公开发布 DMG 或考虑续费时，请先读 docs/backlog/正式发布与续费.md，再按 Apple 官方资料核对最新费用、Developer ID 签名和公证要求。请对比连续续费和仅在发版时续费，说明停续对旧版安装和新版发布的影响，给出建议和首次发布前的验证清单。此次只做评估，不付费、不发布。

**提出时间**　未记录

## [只读清单 + Hook](../architecture/Codex%20协作/权限隔离.md#markdown-保护方案对比)

**说明**　请重新评估 Forma 能否在保护 Markdown 文件只读的同时，保留 Codex 对其他文件的写入权限。此前「只读清单 + Hook」对新稿存在保护空档，跨工程还需分别授权。先读 docs/architecture/Codex 协作/权限隔离.md。请核对 Codex 是否已支持按扩展名只读，以及新文件保护或 Hook 加载机制有无变化。如有变化，用临时样例验证已有文稿、新建文稿、其他文件写入和跨工程授权，说明能否替代当前的原生只读方案。如无变化，列出仍需等待的条件。此次只做评估，保留现有权限配置。

**提出时间**　未记录

[返回工程记录](../engineering/README.md)
