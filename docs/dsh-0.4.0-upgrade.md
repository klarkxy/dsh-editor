# DSH 0.4.0 升级审计

日期：2026-12-27。目标版本 **0.4.0-rc.1**（npm `next` 通道），起点 `0.2.2-rc.5`（基线提交 `1fde810`）。上一轮升级审计见 [DSH 0.2.2 升级审计](dsh-0.2.2-upgrade.md)。

## 升级范围

- 版本锚点切换由 `node scripts/upgrade-dsh.mjs --to 0.4.0-rc.1 --skip-install` 完成，共改写 53 个文件 147 处版本钉住；历史升级文档保持原样，`apps/desktop/package.json` 的 `"version"` 保持 `0.5.2`，`CHANGELOG.md` 未修改。
- `scripts/upgrade-dsh.mjs` 的 `SKIP_REWRITE_PREFIXES` 新增 `docs/dsh-0.4.0-upgrade.md`；还原了 `docs/README.md` 与 `apps/desktop/resources/profile/cordis.patch.yml` 中两处被机械改写的历史 `0.2.2-rc.5` 说明，并将 `docs/ai-plugins-implementation.md` 的升级审计链接指向本文。
- 依赖闭包与 `pnpm.overrides` 审计（使用 pnpm `10.14.0`，与 `packageManager` 及 CI 一致）：
  - 全部既有 `@deepseek-ai/dsh-*` 钉住升级至 `0.4.0-rc.1`；核实 npm 仓库后移除已下线的 `@deepseek-ai/dsh-workflow`（npm 404），新增随上游拆回独立包的 `@deepseek-ai/dsh-client-ui-primitives@0.4.0-rc.1`。
  - `@deepseek-ai/cordis` 由 `4.1.0` 升级至 `4.3.0`（匹配 `0.4.0-rc.1` 要求的 `~4.3.0`）；`@deepseek-ai/schemastery` 由 `3.19.0` 升级至 `3.21.0`（匹配 `~3.21.0`）；`zod` 保持 `4.6.6`（与 `@deepseek-ai/dsh-llm@0.4.0-rc.1` 一致）；`playwright` 保持 `1.62.1`。
  - 删除旧 `pnpm-lock.yaml` 与旧 `@0.2.2-rc.5` 补丁后干净重装：锁文件内全部 382 个 `@deepseek-ai/dsh*` 包统一为 `0.4.0-rc.1`，`0.2.2-rc.5` 及更早 DSH 快照残留为 **0**；`@deepseek-ai/cordis`（`4.3.0`）、`@deepseek-ai/schemastery`（`3.21.0`）、`zod`（`4.6.6`）、`playwright`（`1.62.1`）均仅存在单一版本副本。
- `packages/dsh-editor-workbench/package.json` 的 `devDependencies` 新增 `@deepseek-ai/dsh-session-data@0.4.0-rc.1` 与 `@deepseek-ai/dsh-session-store@0.4.0-rc.1`，供单测按新会话数据层构造 `Session`。
- `packages/dsh-editor-shell/package.json` 与 `packages/dsh-manuscript/package.json` 的共享库依赖 `@klarkxy/dsh-plugin-kit` 由 `0.1.0` 升级至 `0.8.13`（引入传递依赖 `@klarkxy/dsh-model-route@0.3.9`；`runtimeDependencies` 保持不变，打包脚本递归复制依赖闭包）；锁文件复核无旧版本残留且各关键包均仅单一副本。

## 补丁处置

删除全部 3 张 `@0.2.2-rc.5` 旧补丁，对照已安装的 `0.4.0-rc.1` 制品逐张重评并重建：

| 补丁 | 处置 | 依据 |
| --- | --- | --- |
| `@deepseek-ai__dsh-web-frontend@0.2.2-rc.5.patch` -> `@deepseek-ai__dsh-client-ui-primitives@0.4.0-rc.1.patch` | 移除旧目标，最小化回迁至 `dsh-client-ui-primitives` | `0.4.0-rc.1` 中 `dsh-web-frontend/dist/assets/index-B-Ft6Qw2.css` 仅保留 4,242 字节壳层启动样式，不再内联 primitives CSS；原两处 11px/17px 规则（`compactList .item` 与 `Tag`）回迁至 `@deepseek-ai/dsh-client-ui-primitives@0.4.0-rc.1` 的 `lib/client.js` 第 529 行。删除 `dsh-web-frontend` 补丁，并在 `dsh-client-ui-primitives@0.4.0-rc.1` 上恢复完全等价的 11px/17px -> 12px/18px 两处改动。 |
| `@deepseek-ai__dsh-experimental-client-ui-voice-input@0.4.0-rc.1.patch` | 移植，意图不变 | 上游 `0.4.0-rc.1` 制品仍在挂载/可见时直接调用 `acquire()`，不含 `wanted` 状态门控与预览开关。按新压缩产物重建全部 6 处 hunk：`wanted` 状态门控、`wanted && !document.hidden && !capture` 条件、effect 依赖补 `wanted`、设备行增加「测试麦克风 / 停止测试」按钮及中英文文案。由 `scripts/voice-input-patch.spec.mjs` 校验安装制品。 |
| `@deepseek-ai__dsh-client-ui-settings-account@0.4.0-rc.1.patch` | 移植并适配 `Portal` 包装 | 上游 `0.4.0-rc.1` 仍在控制器 `state.status === 'loading'` 时将 `visible` 设为 `true`，并通过 `Portal` 渲染全屏 `OnboardingSurface` 加载遮罩。补丁将 `visible` 收敛为 `displayed !== null`，并在 `displayed === null` 时直接 `return null`，保留真实 onboarding 路径与 `onboardingLoading` 文案。由 `scripts/desktop-onboarding-patch.spec.mjs` 校验安装制品。 |

三张补丁经 `pnpm install`（pnpm `10.14.0`）应用干净，零警告、零漂移。

## 上游 Breaking Changes 与 API 适配核对

对照 `dsh-v0.4.0-rc.1` 发布说明与已安装制品的 `.d.ts` / 运行时代码逐项排查：

- **`session.retain()` 强制 `facets: { conversation: true }`**：`dsh-api-session-controller@0.4.0-rc.1` 与 `dsh-client-ui-conversation` / `dsh-client-ui-chat` 现要求持有会话流时声明 `facets: { conversation: true }`，否则 `retainedFacets.conversation` 为 0、对话实时流不推送。更新 `packages/dsh-editor-shell/src/dsh-compat.ts` 扩展 `EditorSessions['retain']` 选项签名，在 `packages/dsh-editor-shell/src/client/ui-workspace.ts` 的 `MainSessionSelection` 对 `'mainView'` 传入 `facets: { conversation: true }`（`'workspaceOperation'` 保持不传），并在 `packages/dsh-editor-shell/src/client/ui-workspace.spec.ts` 补充断言。
- **Cordis 4.3.0 移除 `ctx.root` 字符串属性**：根上下文改由符号键 `ctx[Context.root]` 访问。更新 `packages/dsh-editor-plugins/src/index.ts` 将 `import type { Context }` 改为值导入，以 `host[Context.root]` 调用 `reconcileProfilePatches`；同步更新 `packages/dsh-editor-plugins/src/index.spec.ts` 测试桩。全仓扫描确认无其他 `ctx.root` / `host.root` 访问。
- **`dsh-system-prompt` 的 `AssembledSection` 新增必填 `order: number`**：更新 `packages/dsh-editor-workbench/src/context/project-context-hooks.ts`，为追加的三段编辑器上下文赋予位于 `DEPLOYMENT_PERSONA_SUFFIX`（`10200`）之后的固定稳定排序值：`dsh-editor:global-preferences`（`10300`）、`dsh-editor:project-rules`（`10310`）、`dsh-editor:handoff`（`10320`）；同步更新 `packages/dsh-editor-workbench/src/context/project-context-hooks.spec.ts` 夹具。
- **`dsh-session` 运行时 `Session` 类迁出至 `dsh-session-store` / `dsh-session-data`**：`@deepseek-ai/dsh-session` 现仅导出接口、校验函数与常量，具体类 `Session` 迁入 `@deepseek-ai/dsh-session-store` 并通过 `Session.fromData(new ArraySessionData(checkSessionLog(...), ...), { mode })` 构造。仓库生产代码仅以 `import type { Session }` 使用类型，无影响；更新 `packages/dsh-editor-workbench/src/context/project-context-hooks.spec.ts` 测试辅助以适配新契约。
- **`dsh-deepseek-chat-import` 迁入 `dsh-web-app` 且新增 `agents` / `sessionData` 依赖**：`0.4.0-rc.1` 的 `dsh-web-app` 已默认挂载 `deepseek-chat-import` 行（且 `DeepseekChatImportService.inject` 新增 `"agents"` 与 `"sessionData"`）。更新 `packages/dsh-editor-shell/src/index.ts`，在 `loader.entries()` 已存在启用的 `deepseek-chat-import` 行时不再重复挂载，避免启动期路由竞争；同步在 `packages/dsh-editor-shell/src/client/chat-import-dialog.spec.ts` 补齐 `AgentsService` 与 `SessionDataService` 测试桩。
- **宿主自定义 RPC 路由准入迁移（移除 `connection.requestRejection`）**：`0.4.0-rc.1` 的 `@deepseek-ai/dsh-client-connection` 移除 `requestRejection(req)`，改由 `dsh-host-webserver` 通过 `auth: 'required'` 调用 `ctx.connection.admit(req)` 并将 `peer: PeerScope` 作为第 3 参数传入 `handler(req, res, peer)`。
  - 修复 `packages/dsh-manuscript/src/rpc/channel.ts`（及 `src/host.ts`、`src/host-api.ts`）：显式注册 `auth: 'required'`，实现严格 Fail-Closed 准入链（优先校验 `peer` 的 `signal.aborted` -> 401 与 `principal.kind !== 'owner'` -> 403，并组合 `AbortSignal.any([abort.signal, peer.signal])`；其次回落 `ctx.connection.admit(req)`；再次兼容旧版 `ctx.connection.requestRejection(req)`；三者皆无时强制返回 `503` + `cache-control: no-store`，消除可选链静默放行风险）。
  - 升级 `@klarkxy/dsh-plugin-kit` 至 `0.8.13`（内置 `auth: 'required'` + `peer` / `requestRejection` 兼容与 503 Fail-Closed），消除 `/dsh-editor-shell/*` 路由永久 503 问题；同步补强 `packages/dsh-manuscript/src/rpc/channel.spec.ts`、`packages/dsh-editor-shell/src/index.spec.ts` 与 `packages/dsh-editor-workbench/src/index.spec.ts`。
- **`dsh-workspace` `WorkspaceEntity` 移除 `workspace.path`**：`0.4.0-rc.1` 的 `workspaceRegistry.resolveByPath()` 返回的 `WorkspaceEntity` 不再直接暴露 `path`，规范目录改由 `workspaceRegistry.environments.mainDirectory(workspace.defaultEnvironmentId)` 提供，会话归属优先通过 `workspace.accounts(sessionId)` 判定。在 `packages/dsh-manuscript/src/host.ts` 新增 `workspaceDirectory(registry, workspace)`（经 `host-api.ts` 导出）并适配 `resolveWorkspaceAccess` 与 `packages/dsh-editor-workbench/src/rpc/project.ts`（`project.inspect`），同步保留旧测试桩的 `workspace.path` 兼容，在 `packages/dsh-manuscript/src/index.spec.ts` 补齐回归单测。
- **`uiSession.sessionStatus` 拆为独立子服务 `uiSession:sessionStatus`**：`0.4.0-rc.1` 将 `sessionStatus` 迁入 `@deepseek-ai/dsh-client-ui-session-status` 并作为 Cordis 子服务 `uiSession:sessionStatus` 提供，未声明注入时 `Chat` 读取 `ctx.uiSession?.sessionStatus` 会抛 `cannot get property "uiSession:sessionStatus" without inject`。更新 `packages/dsh-editor-shell/src/client.ts`（`inject` 新增 `'uiSession:sessionStatus'`）、`packages/dsh-editor-shell/package.json`（`dsh.client.inject` 新增 `'@deepseek-ai/dsh-client-ui-session-status'`）及 `packages/dsh-editor-shell/src/client.spec.ts`。
- **`dsh-client-ui-react` 升级至 React 19 导致 `dsh-manuscript` 内联 React 18 `jsx-runtime` 启动失败**：`packages/dsh-manuscript/tsdown.config.ts` 两个浏览器打包入口（`client.inner`、`client-editor-core`）原先仅将 `['react']` 列入 `neverBundle`，导致构建产物内联了 React 18 的 `react/jsx-runtime`；在 `0.4.0-rc.1`（React 19，移除 `__SECRET_INTERNALS_DO_NOT_USE_OR_YOU_WILL_BE_FIRED.ReactCurrentDispatcher`）原生 `web` 宿主中加载 `dsh-manuscript/client.js` 时报 `import failed: Cannot read properties of undefined (reading 'ReactCurrentDispatcher')`。将两处 `neverBundle` 补齐为 `['react', 'react-dom', 'react/jsx-runtime']`（与其余全部客户端包一致），重建后核实两产物均不再残留 React 18 内部符号。
- **发版 CI 外部插件 E2E 夹具版本升级**：`e2e/plugin-matrix.mjs` 将按需外部夹具 `@klarkxy/dsh-zhihu` 由 `0.1.10` 升至 `0.3.20`（依赖 `@klarkxy/dsh-plugin-kit@0.8.13`，并适配 `0.3.20` 的 `cordis.patch.yml` 直接声明 `zhihu` / `zhihu-tools` / `zhihu-study` 三条 profile 入口的契约）；`e2e/ai-plugins-standalone.mjs` 将 `@klarkxy/dsh-web-search-manager` 由 `0.1.11` 升至 `0.4.7`（依赖 `@klarkxy/dsh-plugin-kit@0.8.9`）。
- **官方设计变量清单刷新**：运行 `node scripts/scan-dsw-vars.mjs` 重新生成 `packages/dsh-editor-shell/src/design-system/dsw-vars.ts`（纯 LF，共 467 个变量；较前版新增 `--dsw-alias-appearance-selected-border`、`--dsw-alias-appearance-selected-fill`、`--dsw-alias-bg-presentation-stage`，移除 `--dsw-alias-fill-l1`、`--dsw-alias-fill-l2`）。同步更新 `packages/dsh-editor-shell/src/design-system/compat.ts`（移除过期项、归类 3 项新增颜色别名）及 `docs/ui-design.md` 统计（467 总计 / 143 映射 / 324 pending）。
- **其余 0.4.0-rc.1 变更排查（均无受影响调用）**：
  - `@deepseek-ai/dsh-agent-tool-presentation` 移除、`workflow` / `Ralph` 移除：全仓与 `agent-presets` 均无引用（overrides 已清理 `@deepseek-ai/dsh-workflow`）。
  - `ctx.on()` / `ctx.once()` 仅接受 `EventOptions` 对象：全仓无第三参传 boolean 的调用。
  - `AgentLoop.create` -> `agents.create`、`agent/request-error` -> `agent/request-finish`、`MessageSourceMap` 迁至 `@deepseek-ai/dsh-llm/types`、`workspace/session-stop`、`agentCarrier`：全仓无受影响调用。
  - `account.watch()` 事件壳（`{ type, state }`）、`sessionStats` 投影字段、`compaction-basic` 策略 schema（`thresholdRatio` / `headroomTokens` / `maxTokens`）：均与现行代码完全兼容。

## 上游 Profile 新增行处置

对比 `@deepseek-ai/dsh-base@0.4.0-rc.1` 与 `@deepseek-ai/dsh-web-app@0.4.0-rc.1` 的 `cordis.patch.yml`，在 `apps/desktop/resources/profile/cordis.patch.yml` 按 [产品原则](product-principles.md) 显式收敛，并逐项核实各依赖边均为可选或已成对禁用，避免产生 Cordis pending fiber：

| 行 | 所属 | 处置 | 依据 |
| --- | --- | --- | --- |
| `auxiliary-model`、`auxiliary-model-session-title` | dsh-base | 保留上游默认（升级后复核启用） | 初次升级曾保守禁用；复核 `dsh-auxiliary-model` 与 `dsh-session-title-first-prompt-llm` / `dsh-current-title` 后重新启用，避免缺省偏好行告警并支持按需公共插件通过原生 `bindSlot` 解析辅助模型。`ui-settings-models` 仍保持禁用。 |
| `auxiliary-model-timeline-report`、`auxiliary-model-translation`、`auxiliary-model-auto-review` | dsh-base | `disabled: true` | 对应内置任务未进入写作台，继续禁用。 |
| `session-search-sqlite` | dsh-base / dsh-web-app | `disabled: true` | 面向官方侧栏会话全文检索（web-app 开启后台 `warmup: true`）；Editor 已禁 `ui-workspace` 并使用自有作品搜索，`session-controller` 仅可选读取。 |
| `cli-account`、`upstream-skills` | dsh-base | `disabled: true` | 面向外部编码 CLI 账号与上游 CLI 技能注册，不进入写作工作区；无保留组件依赖。 |
| `desktop-product-telemetry`、`product-analytics` | dsh-web-app | `disabled: true` | 上游在 `profileContext.name === 'desktop'` 时默认启用并上报为 `deepseek-harness-desktop`，第三方写作应用不应上报官方桌面遥测；保留的 `ui-conversation`/`ui-chat`/`ui-settings-account` 均通过 `ctx.get('productAnalytics')?.track(...)` 可选调用。 |
| `subagent-model-selection-settings` | dsh-web-app | `disabled: true` | 子代理默认模型设置命名空间；Editor 已禁 `ui-subagent` 与 `ui-settings-subagent`。 |
| `open-in-app`、`ui-open-in-app` | dsh-web-app | `disabled: true` | 外部 IDE/终端探测与打开菜单，与 Editor 自有文件树和写作定位冲突。 |
| `mcp-account`、`ui-connector-account` | dsh-web-app | 保留上游默认 | 升级时曾随官方插件页成对关闭；现由 Editor 自托管的「连接器」分区经 `connectorAccounts` Remote 驱动账号与授权，`ui-plugin-manager` 仍禁用，`cli-account` 仍禁用。 |
| `ui-sidebar-files`、`ui-session-panel` | dsh-web-app | `disabled: true` | 重复的右栏文件树与官方会话头环境浮层，由 Editor 左栏文件树与壳层接管。 |
| `device-hub`、`ui-device-info`、`remote-connection` | dsh-web-app | `disabled: true` | 多设备与远程配对功能，挂载于已禁用的官方设置壳层；`authentication-token` 对 `deviceHub` 为可选挂接。 |
| `workspace-changes` | dsh-web-app | `disabled: true` | 按轮次采集 git 工作区变更，仅服务于已禁用的 `ui-deliverables` 编码交付卡片。 |
| `action-cards`、`client-ui-action-cards`、`creation-recommendations`、`client-ui-creation-recommendations`、`plugin-recommendations`、`client-ui-plugin-recommendations` | dsh-web-app | `disabled: true` | 官方回答尾部的个性化创建/插件推荐卡片，指向已禁用的官方对话尾槽与插件管理器，成组关闭。 |
| `tool-registry-native`、`session-checkpoint-policy`、`session-environment` | dsh-base | 保留上游默认 | 核心工具执行器（取代 `tool-executor-native`）、会话持久化检查点与工作区目录绑定基础设施。 |
| `ui-session-status`、`ui-code-viewer`、`deepseek-chat-import` | dsh-web-app | 保留上游默认 | 分别被保留的 `ui-conversation`、资料预览 `ui-sidebar-documentpreview` 与 Editor 对话导入模块消费。 |
| `tool-registry-ptc`、`tool-session-control`、`tool-result-pruner` | dsh-base / dsh-web-app | 跟随上游默认（已禁用） | 上游默认已关闭，无需额外覆写。 |

后续变更：Editor 的 DeepSeek 对话导入模块已移除（见 `CHANGELOG.md` 的「未发布」段）；`deepseek-chat-import` 仍按上游默认挂载，现无 Editor 消费方。`mcp-account` 与 `ui-connector-account` 改为保留上游默认，以支持「连接器」分区；`web` 行新增 `searchProvider: editor-web` 与 `fetchProvider: editor-web-fetch` 配置，指向 Editor 自带的组合提供者。

## 验证记录

- `resolveDshInstallation()`：解析到工作区 `@deepseek-ai/dsh@0.4.0-rc.1`（`source: 'workspace'`）。
- `pnpm-lock.yaml` 核验：382 个 `@deepseek-ai/dsh*` 包统一为 `0.4.0-rc.1`，`0.2.2-rc.5` 及更早 DSH 快照残留为 0；`@deepseek-ai/cordis`（`4.3.0`）、`@deepseek-ai/schemastery`（`3.21.0`）、`zod`（`4.6.6`）、`playwright`（`1.62.1`）、`@klarkxy/dsh-plugin-kit`（`0.8.13`）、`@klarkxy/dsh-model-route`（`0.3.9`）均仅单一副本。
- `pnpm build`（pnpm `10.14.0`）：全部 12 个工作区包构建通过。
- `pnpm typecheck`（pnpm `10.14.0`）：全部 12 个工作区包类型检查通过。
- 单元测试：
  - 首轮全量 `pnpm test --pool=forks --maxWorkers=1 --testTimeout=20000`（240 文件 / 2,158 项）结合修复后定向全套复跑：RPC 准入与工作区适配相关套件（`dsh-manuscript` 35/35 文件 289 项、`dsh-editor-workbench` 27/27 文件 298 项、`dsh-editor-plugins` 12/12 文件 113 项、`dsh-editor-shell` 的 `index.spec.ts` / `client.spec.ts` / `ui-workspace.spec.ts` / `chat-import-dialog.spec.ts` / `chat-import.spec.ts`、`apps/desktop/test/desktop-profile.spec.ts`、`apps/desktop/test/runtime-packaging.spec.ts`、`scripts/plugin-manifest.spec.mjs`、`scripts/runtime-dependencies.spec.mjs`）均全部通过。
- 补丁专项断言：`pnpm exec vitest run scripts/voice-input-patch.spec.mjs scripts/desktop-onboarding-patch.spec.mjs` 2/2 文件、4/4 项全部通过；另对已安装 `@deepseek-ai/dsh-client-ui-primitives@0.4.0-rc.1/lib/client.js` 核实两处 11px/17px 规则已替换为 12px/18px。
- 桌面真机与发版 CI 全套 7 组 E2E（均基于 pnpm `10.14.0` 构建与 `prepare-desktop-dev.mjs`）：
  - `pnpm test:e2e:desktop`：全 4 阶段（`first-run-home`、`configured-home`、`multi-window` 首次与重启恢复）全部通过（`ok: true`，`graceful=true`，`portReleased: true`，零 503，零浏览器报错）。
  - `node e2e/core-loop.mjs`：`ok: true`，`failures: []`。
  - `node e2e/compositions.mjs`：`ok: true`，`failures: []`（8/8 检查项通过）。
  - `pnpm pack:plugins && node e2e/plugin-matrix.mjs`：`states 4`（`01-manuscript-only`、`07-zhihu-only`、`08-empty`、`13-all-public`）、`transitions 6`、`issues 0`，`zhihuUsageRetained: true`，零浏览器报错。
  - `node e2e/missing-private-plugin.mjs`：`ok: true`，`dsh: 0.4.0-rc.1`，`healthy.ok: true`，两项私有宿主缺失负向门禁均拦截成功。
  - `node e2e/writing-shortcuts.mjs`：`ok: true`，4/4 检查项通过。
  - `node e2e/ai-plugins-standalone.mjs`：`ok: true`，4/4 检查项通过，`errors: []`。
- `node scripts/check-docs.mjs`：通过（3 份入口文档链接与 LF 检查均通过）。
- `node scripts/scan-dsw-vars.mjs --check`：通过（`dsw-vars.ts is current (467 variables).`）。
- `node --experimental-strip-types scripts/check-ui-design.mjs`：21/21 项通过。
- `node --test scripts/external-plugins.test.mjs`（10/10 通过）、`node --test scripts/check-ui-drift.test.mjs`（12/12 通过）、`node scripts/check-ui-drift.mjs --base 1fde810`（无新增字面量违规）。
- `git diff --check`：退出码 0，无空白/冲突标记错误；全部修改与新增文件已核实为纯 LF 行尾且零 emoji。

已知待后续跟进项（非 `release.yml` 发版门禁套件）：
- `e2e/writing-models.mjs` 钉住的外部插件旧版本（`current-title@0.1.7` / `mood@0.1.6` / `recap@0.1.7` / `zhihu@0.1.10`）仍依赖 `@klarkxy/dsh-plugin-kit@0.1.0`，在 `0.4.0-rc.1` 上会命中同源 `requestRejection` 503，后续运行该套件前需同步升级至适配 `0.4.0-rc.1` 的新版。

## 0.4.0-rc.1 升级后审计修复

在首轮 `0.4.0-rc.1` 升级之后，对照已安装的上游包 `.d.ts` 与运行时实现完成复核，并收敛以下契约差异：

- **模型目录与转发事件**：`session/modelCatalog` 已从 `@deepseek-ai/dsh-api-session-controller` 移除并迁移至 `@deepseek-ai/dsh-api-settings-controller` 的 `models/catalog`（需要 Cordis 注入 `remote:models`）；`@deepseek-ai/dsh-api-remotes` 转发事件包含 `llm/models-updated`、`credentials/record-updated` 与 `auxiliary-model/changed`。
- **工作区文件与 Office 预览**：`workspaceFiles/readBytes` 首个业务参数为 `WorkspaceLocation` 对象（`{ path, hostId? }`），拒绝裸字符串；`officeKit/render` 强制要求绝对路径（`Office path must be absolute.`）。
- **MCP 授权等待状态**：`@deepseek-ai/dsh-mcp-client` 的 `McpConnectionStatus` 新增 `state: 'waiting-authorization'`。
- **LLM 流式分块装配**：`bot/summary.ts` 对齐 `@deepseek-ai/dsh-llm` 的 `StreamChunk` 与 `BlockAssembler` 契约，避免将 `reasoning-delta` 混入正文或遗漏 `tool-call-delta` / `finish.reason` 错误与截断分支。
- **Profile 与辅助模型收敛**：`apps/desktop/resources/profile/cordis.patch.yml` 重新启用核心 `auxiliary-model` 与 `auxiliary-model-session-title`（`dsh-session-title-first-prompt-llm` 与按需插件 `dsh-current-title` 均通过 `bindSessionTitleModel` 依赖该偏好行，否则触发缺省行告警）；保留 `ui-settings-models`、`auxiliary-model-timeline-report`、`auxiliary-model-translation`、`auxiliary-model-auto-review` 与 `session-search-sqlite` 禁用，并移除 3 条上游已下线的 ID（`ui-settings-plugin-inventory`、`ui-workflow-run`、`ui-settings-plugins`）。
- **`cacheRetention` 迁移收紧**：`apps/desktop/src/settings-migration.ts` 的 `migratePiAiCacheRetention` 改为仅对上游 `@deepseek-ai/dsh-llm-pi-ai` `COMPAT_GATES` 声明 `supportsLongCacheRetention` 的协议（`openai-completions`、`openai-responses`、`azure-openai-responses`、`openai-codex-responses`、`anthropic-messages`）及对应省略 `api` 的内置 provider 回填 `'long'`，不再向 Gemini（`google-generative-ai`、`google-vertex`）等不支持协议盲目写入；用户显式配置的 `cacheRetention` 一律保留。
- **`session-search-sqlite` `cjk_fts` 说明**：`0.4.0-rc.1` 已支持 CJK bigram/unigram 匹配（`cjk_fts`），不再受早期 `unicode61` 分词限制；但按[产品原则](product-principles.md)「不引入后台索引」边界，仍保持禁用。
- **上游契约回归测试与 E2E 更新**：新增 `scripts/dsh-remote-contract.spec.mjs`，直接加载已安装 `@deepseek-ai/*` 制品校验 `API_REMOTE_FORWARDED_EVENTS`、`models/catalog`、`session/updateQueue`、`session/resumeQueue`、`workspaceFiles/readBytes`、`officeKit/render`、`waiting-authorization`、`BlockAssembler` 与 `supportsLongCacheRetention` 契约；同步将 `e2e/settings-lifecycle.mjs` 从已移除的 `dsh-client-modules` 命令式样式提取迁移为校验 `dsh-client-ui-renderer` 的 `DocumentStyles`（`data-plugin` / `data-path`）归属行为。
