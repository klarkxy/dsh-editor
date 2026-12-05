# DSH Editor — Agent Guidelines

构建与测试命令见 `package.json`，基础文档链接与命名卫生由 `node scripts/check-docs.mjs` 校验。本文件仅保留无法机械化的产品与协作判断准则：

- **开工前阅读**：改动产品行为先读 [`docs/product-principles.md`](docs/product-principles.md) 与 [`docs/architecture.md`](docs/architecture.md)；涉及可见界面先读 [`docs/ui-agent-guide.md`](docs/ui-agent-guide.md) 与 [`docs/ui-design.md`](docs/ui-design.md)。
- **固定技术栈与权威边界**：固定 React / Electron / CodeMirror + Radix primitives 与自有「原稿」设计系统；DSH 是会话、模型、权限与运行时状态的权威，Editor 保持稿纸中心，不得为美化复制状态、改变审批/写入契约或破坏中文输入法。
- **文档与代码一致**：写或改 README 与指南前对照源码核实命令、快捷键与默认值；私有包（`dsh-editor-*`）README 用简体中文，公开 npm 包（`@klarkxy/*`）根 `README.md` 用英文且中文放 `docs/README.zh-CN.md`（不写“DSH Editor 预装/内置”等宿主耦合措辞）。
- **产品术语**：使用「文档概览」「小说工具」与 Quick / Chat / Thinking / Fantasy 四档模型命名；文档与代码注释不使用表情符号，保持 LF 换行。
