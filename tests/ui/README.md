# 工作台界面回归测试

在 `tests/ui/` 下使用 Node.js 22 或更高版本和 npm。首次运行先用锁文件安装依赖，再执行工作台和阅读器两组测试。

```sh
npm ci --ignore-scripts
npm test
```

## 单独验证阅读器

在本目录运行 `node --test reader.mjs`。脚本加载实际的独立预览页和编辑器，在 jsdom 中模拟服务响应。它检查前进和后退、位置恢复、错误页、过期请求，以及 HTML 预览在返回时保留原有隔离框架、打开其他链接时释放旧页面。

## 验证架构图

在仓库根目录运行 `node --test tests/images.test.mjs tests/nested-materials.test.mjs`。这组测试会启动本机回环服务，检查真实架构文档的图片和 HTML 链接、一次性预览地址、访问范围及子目录路径。

要检查图本身的交互，在 Forma 中绑定仓库根目录，打开[架构首页](../../ARCHITECTURE.md)，进入交互式架构图，切换主题、缩放并查看节点解释。后退再前进，确认主题和缩放仍然保留。详见[预览窗口的恢复规则](../../docs/engineering/文档与存储/恢复工作台.md#独立预览窗口)。

安装依赖后，测试无需联网或登录 Codex。界面测试使用模拟数据，服务测试使用临时任务。应用打包和仓库根目录的 `node --test tests/*.test.mjs` 均不依赖这里的 npm 包。
