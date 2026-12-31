# dsh-editor-plugins

桌面「插件」页中的发现搜索适配，核心包，不可关闭。已安装清单、检查、进度、构建批准、取消、开关、卸载与配置由官方 DSH 插件管理器**服务**负责；插件清单卡片由本包 `catalog.list` 生成，UI 由编辑器外壳自托管（官方管理器 UI 已退役）。

写作搭档只有一个标准 preset，随桌面 profile 部署，不在插件页开关。归属及开关边界见[内置插件与设置](../../docs/builtin-plugins.md)。

## 发现插件

本包只提供 `marketplace.search`。留空搜索时返回发行策展的推荐项（`source: 'recommended'`，带 `origin: 'official' | 'community'`，规格 `npm:<包名>`）在前、native profile 仍保留的本机包在后；推荐包已有本地随附条目时去重保留本地。官方组为 `@deepseek-ai/dsh-notion`、`@deepseek-ai/dsh-tencent-docs`、`@deepseek-ai/dsh-linear` 三个官方连接器；社区组为 `@klarkxy/dsh-zhihu`、`@klarkxy/dsh-fxtwitter` 与 `dsh-zotero`，社区条目的 `stars` 是收录时该插件仓库的快照。本机 ASCII 关键词或能对上保留制品的未带版本 npm 包名时，推荐项与本机包用同一匹配过滤，命中的推荐排最前并视为本地命中，不发 GitHub 请求。本机包标题与简介来自发行目录，规格为 `link:` 加制品绝对路径。界面侧「发现」页在空搜索词时先列「官方插件」与「社区插件」两组，再列已被作者移除、可重新添加的随附本地包（「可重新添加的随附插件」）；已安装的随附包归在「已安装」页。结果的安装与启用状态读取官方管理器当前清单；未安装条目可点击「安装」，所选规格自动填入编辑器「添加插件」对话框，仍需在该对话框检查并确认安装。已安装条目可打开详情页配置。带精确版本的 `npm:` 规格与无本机命中时的 GitHub 远程搜索仍走原路径，仓库级结果过滤掉成员已被策展的 monorepo（`klarkxy/dsh-plugins`、`deepseek-ai/deepseek-harness`）；复制规格保留在「高级」中。

「发现」页进入时直接展示推荐、搜索与结果。网页搜索由 DSH 原生搜索工具承担，桌面发行组合只预装 `@klarkxy/dsh-deep-view`，其余公共插件保持按需安装；原推荐的网络搜索管理器已退役。

## 网络搜索与网页读取

`dsh-editor-plugins/web-fallback` 是宿主插件，在 `ctx.web` 上注册搜索提供者 `editor-web` 与读取提供者 `editor-web-fetch`；桌面 profile 的网络接缝已钉到这两个 id（见 `apps/desktop/resources/profile/cordis.patch.yml` 的 `web` 行）。

- 搜索：`llmProvider` 为 `deepseek-official` 或 `deepseek-account` 时先尝试 `deepseek-official`，再尝试 `deepseek-search-api`；其他路由顺序相反。候选已注册、可用且 `ready()` 没有返回 `false` 时直接委托，结果原样返回。官方搜索不可用时改用 DuckDuckGo Lite（`https://lite.duckduckgo.com/lite/`，无需 API Key），并在 `content` 中注明结果来自 DuckDuckGo；遇到 DuckDuckGo 人机验证（HTTP 202 或 `anomaly.js` / `anomaly-modal`）报 `WEB_PROVIDER_CHALLENGE`。
- 读取：任一官方搜索提供者可用且 `ready(undefined)` 没有返回 `false` 时，委托给官方 `http` 读取提供者（`http` 未注册时记录一条警告并改走 r.jina.ai，同样受转发闸门约束）。未连接时先请求 r.jina.ai（要求 HTTP 2xx、`code === 200` 且 `data.content` 非空，正文上限约 10 万字符）；解析到本机或内网地址的主机名、单标签主机名、IP 字面量、带用户名密码的 URL，以及查询串带密钥参数的 URL（参数名按分隔符与大小写分词后，某一段里出现 token、secret、passw、pwd、auth、session、sessid、sign、credential、jwt、bearer、otp、ticket、sso、verifier、csrf、xsrf、apikey、appkey、accesskey、privatekey、pincode 这些词，或某一段就是 key、sig、code、sid、pin、hash、salt、seed、nonce、pass、pw，末尾数字不计；author、design、assign、footprint、sessions、tickets、associate、lesson、authuser、signin、signed、tokenizer、secretary 这类只是形似的词照常读取；参数值里出现 JWT、带用户名密码的地址，或在 `?`、`&`、`#`、`;` 之后又出现密钥参数名，值被百分号编码时最多再解三层）不转发给第三方，直接交给 `http`；解析器对所有域名都返回 fake-ip 地址 198.18.0.0/15 时（本地代理常见）地址判断不成立，只按主机名形态拦截；主机名解析超过 5 秒或被调用方取消时同样留在本机；阅读器失败时回退到 `http`，调用方取消则以 `WEB_ABORTED` 结束。
- 官方提供者注册表从 `ctx.web` 的私有 `searchProviders` / `fetchProviders` Map 读取；运行时结构不符时按「官方未连接」处理，并通过 `ctx.logger.warn` 记录一次警告。

## 写作搭档的插件工具

本包在 Host 的 `tools` 服务可用时注册只读原生工具 `editor_plugins`（src/plugin-tools.ts），检索能力移植自公共插件 `@klarkxy/dsh-dev-index` 的 `dsh_plugins`，不依赖该插件：

- `search`：在 klarkxy 收录目录（默认）、npm 公共注册表或 GitHub 仓库中找候选；目录与 npm 结果带 `editorCurated` 标记。
- `fetch_npm` / `fetch_github`：读某个 npm 包确切版本的元数据；把仓库钉到确切提交并读出 `package.json` 与 `dsh.plugin.json`。
- `check`：安装前检查一个规格能否被 DSH Editor 兼容，给出 `compatible` / `incompatible` / `unverified`、逐条依据与可安装的规格。

DSH 版本与平台要求用官方 `@deepseek-ai/dsh-app-boot` 的 `evaluatePluginCompatibility` 与 `assertBundlePlatform`，与官方插件管理器安装时是同一套判定，并读取 profile 的版本豁免；主机是否接受该规格读官方 `pluginManager.inspect`。Editor 侧只报告静态可确认的信号（策展收录、退役与内置名单、`dshEditor.inserts` 写作预设工具入口、`dsh.client` 配置界面）：有静态阻断时判为 `incompatible`；其余情形（未策展、来自 GitHub 提交、运行版本偏离钉住版本、清单读不到或版本要求未满足）判为 `unverified`，「写作搭档能用上」以实测为准（src/plugin-compat.ts）。

GitHub 访问为匿名 REST，不借用本机 `gh` 登录，因此没有 dsh-dev-index 的 `github-code` 代码搜索。工具不安装插件：把 `install.spec` 交给作者，由作者在「设置 → 插件 → 添加插件」中检查并确认。工具模块与可选 peer `@deepseek-ai/dsh-tools` 惰性加载，加载或注册失败只记警告，不影响本核心包。

## 架构指针

官方 Host 服务 `pluginManager` 的 `listPlugins` / `listBundles` 是已安装清单的唯一权威；本包不提供 inventory RPC。有限核心守卫就地包装这两份列表以标记只读，并拒绝直接 `setPluginEnabled` / `setBundleEnabled` / `removeBundle`（src/core-lock.ts），dispose 时恢复原方法。`/dsh-editor-plugins` 有 `catalog.list` 与 `marketplace.search`（src/index.ts、src/contracts.ts）。旧版 `<dshHome>/dsh-plugins.json` 中残留的 `presets` 记录读取时忽略。

宿主恢复、官方管理器核心守卫、宿主控制入口与退役名单分别投影自 `apps/desktop/src/distribution-contract.json` 的独立属性。未知包不因使用官方命名空间或 Editor 前缀而成为核心。该纯数据在本包构建时内联，运行时不依赖源码目录；退役的私有安装、检查、卸载和清单实现已删除。

内部入口 `dsh-editor-plugins/preset-config` 导出 `syncPresetDeclarations(home, profileDir)`，由桌面部署和插件运行时共同生成按需插件的工具入口声明。工具入口来自 native profile 实际已选、且非发行包的 bundle，而不是遗留 `installed` 名单；应用自有 preset 目录按 owner marker 纪律部署。此入口不注册 RPC、不启动插件；独立产物为 `lib/preset-config.js` 与 `lib/preset-config.d.ts`。

## 钉住宿主的客户端图

当前桌面宿主固定为 DSH `0.4.0-rc.1`。原生 client-hmr 会同步客户端模块图。编辑器插件页订阅 Host 变更事件刷新清单。

本仓库插件的独立安装步骤见[插件目录](../README.md)，发布与市场收录见[发布维护](../PUBLISHING.md)。
