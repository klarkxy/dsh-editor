/** Official bundles the Editor surfaces. Others stay hidden unless the author already enabled them, or installed a removable copy. */
export const EDITOR_OFFICIAL_BUNDLES: ReadonlySet<string> = new Set(['@deepseek-ai/dsh-experimental-voice-input-bundle'])
export type RecommendedOrigin = 'official' | 'community'
export type RecommendedPlugin = {
  packageName: string
  title: string
  description: string
  /** Repository directory the desktop external-link allowlist accepts; omitted when the plugin has no such page. */
  homepage?: string
  origin: RecommendedOrigin
  /** Stars of the plugin's own GitHub repository when curated; omitted for monorepo members. */
  stars?: number
}
/**
 * Public plugins whose tools reach the writing partner inside the Editor shell.
 * Every entry was installed and enabled on the pinned DSH in a real desktop run;
 * plugins that only work through official web chrome, need a model terminal or
 * subagent, or fail the host compatibility check stay out.
 */
export const RECOMMENDED_PLUGINS: readonly RecommendedPlugin[] = [
  /* 桌面端的外链白名单只放行 github.com 等域名;「插件主页」指向仓库目录,
     不指向 klarkxy.github.io 发布站(桌面端点会被 navigation.ts 拦截)。 */
  { packageName: '@deepseek-ai/dsh-notion', title: 'Notion', description: '在对话中使用 Notion 页面、数据库及其他已授权的内容；安装后在「连接器」中授权账号。', homepage: 'https://github.com/deepseek-ai/deepseek-harness/tree/master/packages/connector/notion', origin: 'official' },
  { packageName: '@deepseek-ai/dsh-tencent-docs', title: '腾讯文档', description: '在对话中使用你有权限的腾讯文档内容；安装后在「连接器」中授权账号。', homepage: 'https://github.com/deepseek-ai/deepseek-harness/tree/master/packages/connector/tencent-docs', origin: 'official' },
  { packageName: '@deepseek-ai/dsh-linear', title: 'Linear', description: '在对话中使用 Linear 的议题、项目与评论；安装后在「连接器」中授权账号。', homepage: 'https://github.com/deepseek-ai/deepseek-harness/tree/master/packages/connector/linear', origin: 'official' },
  { packageName: '@klarkxy/dsh-zhihu', title: '知乎', description: '让写作搭档检索知乎内容、热榜与直答，用于查证和取材。', homepage: 'https://github.com/klarkxy/dsh-plugins/tree/main/plugins/dsh-zhihu', origin: 'community' },
  { packageName: '@klarkxy/dsh-fxtwitter', title: 'X / Twitter 读取', description: '让写作搭档读取 X/Twitter 的帖子、推文串、回复会话、账号资料与文章列表，用于查证和取材；无需登录或 API Key。', homepage: 'https://github.com/klarkxy/dsh-plugins/tree/main/plugins/dsh-fxtwitter', origin: 'community' },
  { packageName: 'dsh-zotero', title: 'Zotero 文献库', description: '让写作搭档检索、阅读并引用你 Zotero 文库里的论文；需要本机运行 Zotero 7。', homepage: 'https://github.com/Vncntvx/dsh-zotero', origin: 'community', stars: 112 },
]
/** Monorepos whose usable members are curated above; their repo-level search hits are not installable plugins. */
export const HIDDEN_DISCOVERY_REPOS: ReadonlySet<string> = new Set(['klarkxy/dsh-plugins', 'deepseek-ai/deepseek-harness'])
