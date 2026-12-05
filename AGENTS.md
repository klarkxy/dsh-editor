# AGENTS.md

Build and test commands live in `package.json`; LF line endings and entry-doc link integrity are enforced by `node scripts/check-docs.mjs`. Irreducible judgment calls only:

- **Read before editing**: Read [`docs/product-principles.md`](docs/product-principles.md) and [`docs/architecture.md`](docs/architecture.md) before changing product behavior; read [`docs/ui-agent-guide.md`](docs/ui-agent-guide.md) and [`docs/ui-design.md`](docs/ui-design.md) before any visible UI change.
- **Fixed stack & authority**: Stay on React / Electron / CodeMirror + Radix primitives and the repo's custom "Manuscript" design system. DSH is the authority for sessions, models, permissions, and runtime state; keep Editor manuscript-centric and never duplicate state, alter approval/write contracts, or break Chinese IME input for styling.
- **Docs accuracy & package language split**: Verify commands, shortcuts, and defaults against source code before editing docs. Private packages (`dsh-editor-*`) use Simplified Chinese `README.md`; public npm packages (`@klarkxy/*`) use English root `README.md` with Simplified Chinese in `docs/README.zh-CN.md`, avoiding DSH-Editor-specific coupling language.
- **Terminology & style**: Use exact product terms ("文档概览", "小说工具") and model tiers (`Quick` / `Chat` / `Thinking` / `Fantasy`). No emojis in docs or code comments; keep LF line endings.
