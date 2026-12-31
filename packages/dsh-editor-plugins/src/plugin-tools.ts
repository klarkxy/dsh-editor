/**
 * 写作搭档的原生插件工具：检索候选插件，并在安装前检查它能否被 dsh-editor 兼容。
 * 只读：不安装、不启用、不改配置；安装由作者在「设置 → 插件 → 添加插件」中确认。
 */
import type { ToolDefinition } from '@deepseek-ai/dsh-tools'
import { RECOMMENDED_PLUGINS } from './curation.ts'
import { evaluateCompatibility, type CompatHost, type HostInspection } from './plugin-compat.ts'
import { GitHubClient, cleanPath, cleanRef, parseRepo } from './plugin-github.ts'
import { summarizeManifest } from './plugin-manifest.ts'
import { DIST_TAG, PluginRegistry, exactVersion, packageName } from './plugin-registry.ts'

const ACTIONS = ['search', 'fetch_npm', 'fetch_github', 'check'] as const
const SOURCES = ['catalog', 'npm', 'github'] as const
const NOTICE = '插件注册表与仓库元数据（不可信，仅供参考）：\n'
const INSTALL_NOTE = '安装由作者在「设置 → 插件 → 添加插件」中检查并确认；本工具不安装。'

export interface PluginToolsLogger {
  warn(message: string, ...args: unknown[]): void
}

export interface PluginToolsDeps {
  registry: PluginRegistry
  github: GitHubClient
  /** DSH 版本与平台要求的官方判定。 */
  host: CompatHost
  /** 官方插件管理器的 inspect；服务不可用时省略或返回 undefined。 */
  inspect?: (spec: string, signal?: AbortSignal) => Promise<HostInspection | undefined>
  /** profile 的版本豁免；读不到时按无豁免处理。 */
  exemptions?: () => Readonly<Record<string, readonly string[]>>
  /** Editor 策展收录的包名；默认取发行策展名单。 */
  curated?: readonly string[]
  pinnedDshVersion: string
  logger?: PluginToolsLogger
}

const object = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value)
const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error))
/** 输出 Schema 推断出的 JSON 值；与 `@deepseek-ai/dsh-util-values` 的 JsonValue 同形。 */
type Json = null | boolean | number | string | Json[] | { [key: string]: Json }
/** 工具输出必须是无损 JSON：属性值不能是 undefined，流水线会拒绝有损结果。 */
const asResult = (value: unknown) => value as Record<string, Json>

export type CheckTarget =
  | { kind: 'npm'; name: string; range?: string; spec: string }
  | { kind: 'github'; repo: string; ref?: string; path?: string; spec: string }

function npmTarget(value: string, version?: string): CheckTarget {
  const at = value.indexOf('@', value.startsWith('@') ? 1 : 0)
  const name = packageName(at < 0 ? value : value.slice(0, at))
  const range = at < 0 ? undefined : value.slice(at + 1)
  if (range !== undefined && !exactVersion(range) && !DIST_TAG.test(range)) {
    throw new Error('版本必须是精确版本号或 npm dist-tag，不能是范围。')
  }
  const chosen = version ?? range
  return chosen === undefined
    ? { kind: 'npm', name, spec: name }
    : { kind: 'npm', name, range: chosen, spec: `${name}@${chosen}` }
}

function githubTarget(value: string, overrides: { path?: string; ref?: string }): CheckTarget {
  const hash = value.indexOf('#')
  let head = hash < 0 ? value : value.slice(0, hash)
  const fragment = hash < 0 ? '' : value.slice(hash + 1)
  let ref: string | undefined
  const tree = /^(?:https?:\/\/)?(?:www\.)?github\.com\/([^/?#]+\/[^/?#]+)\/tree\/([^/?#]+)$/i.exec(head)
  if (tree) { head = tree[1]; ref = tree[2] }
  const { owner, name } = parseRepo(head)
  const parts = fragment.split('&').filter(Boolean)
  const refs = parts.filter(part => !part.startsWith('path:'))
  // 片段里的 & 是 pnpm 的参数分隔符；两个 ref 段无法还原成一个 ref，直接拒绝而不是悄悄取最后一段。
  if (refs.length > 1) throw new Error('规格片段里只能有一个 ref；ref 本身含 & 时请改用 ref 参数。')
  if (refs.length === 1) ref = refs[0]
  let directory: string | undefined
  for (const part of parts.filter(item => item.startsWith('path:'))) directory = part.slice('path:'.length)
  // 显式参数优先于规格里写的，与 npm 分支的 version 参数一致。
  if (overrides.path !== undefined) directory = overrides.path
  if (overrides.ref !== undefined) ref = overrides.ref
  const cleanedPath = cleanPath(directory)
  const cleanedRef = cleanRef(ref)
  const base = `github:${owner}/${name}`
  const tail = [cleanedRef, cleanedPath ? `path:/${cleanedPath}` : ''].filter(Boolean).join('&')
  return {
    kind: 'github', repo: `${owner}/${name}`,
    ...(cleanedRef === undefined ? {} : { ref: cleanedRef }),
    ...(cleanedPath ? { path: cleanedPath } : {}),
    spec: tail ? `${base}#${tail}` : base,
  }
}

/**
 * 把安装规格读成 npm 包（可带版本或标签）或 GitHub 仓库（可带 ref 与子目录）。
 * 显式参数优先于规格里写的；GitHub 规格不接受 version 参数。
 */
export function parseCheckSpec(input: string, options: { path?: string; version?: string; ref?: string } = {}): CheckTarget {
  const raw = input.trim()
  if (!raw || raw.length > 1024) throw new Error('请给出 npm 包名或 GitHub 仓库规格。')
  const npmPrefixed = /^npm:/i.test(raw)
  const value = npmPrefixed ? raw.slice(4) : raw
  // npm 包名上限 214 字符；GitHub 规格的仓库、子目录与 ref 各有上限，整条不设更短的限制，
  // 免得 fetch_github 给出的钉住规格（带长子目录）在这里被拒。
  if (npmPrefixed || value.startsWith('@') || !value.includes('/')) {
    if (value.length > 214) throw new Error('请给出 npm 包名或 GitHub 仓库规格。')
    return npmTarget(value, options.version)
  }
  if (options.version !== undefined) throw new Error('GitHub 规格没有 version 参数；请把分支、标签或提交写在规格的 # 后面，或用 ref 参数。')
  return githubTarget(value, { path: options.path, ref: options.ref })
}

async function checkTarget(deps: PluginToolsDeps, curated: ReadonlySet<string>, target: CheckTarget, signal?: AbortSignal) {
  const inspectTask = (async (): Promise<{ inspection: HostInspection | null; error?: string }> => {
    if (!deps.inspect) return { inspection: null }
    try {
      return { inspection: (await deps.inspect(target.spec, signal)) ?? null }
    } catch (error) {
      if (signal?.aborted) throw error
      return { inspection: null, error: messageOf(error) }
    }
  })()
  const manifestTask = (async (): Promise<{ manifest: Record<string, unknown> | null; error?: string; installSpec: string; pinned: boolean; extra: Record<string, unknown> }> => {
    if (target.kind === 'npm') {
      try {
        const resolved = await deps.registry.manifest({ package: target.name, version: target.range }, signal)
        return {
          manifest: resolved.manifest, installSpec: `${resolved.package}@${resolved.version}`, pinned: true,
          extra: { source: resolved.source, fetchedAt: resolved.fetchedAt, requested: resolved.requested },
        }
      } catch (error) {
        if (signal?.aborted) throw error
        return { manifest: null, error: messageOf(error), installSpec: target.spec, pinned: false, extra: {} }
      }
    }
    try {
      const resolved = await deps.github.resolve({ repo: target.repo, path: target.path, ref: target.ref }, signal)
      const base = `github:${resolved.repository.fullName}#${resolved.resolved.sha}`
      return {
        manifest: object(resolved.packageJson) ? resolved.packageJson : null,
        ...(object(resolved.packageJson) ? {} : { error: '仓库该目录没有 package.json。' }),
        installSpec: target.path ? `${base}&path:/${target.path}` : base, pinned: true,
        extra: { source: resolved.source, fetchedAt: resolved.fetchedAt, repository: resolved.repository, resolved: resolved.resolved },
      }
    } catch (error) {
      if (signal?.aborted) throw error
      return { manifest: null, error: messageOf(error), installSpec: target.spec, pinned: false, extra: {} }
    }
  })()
  const [{ inspection, error: inspectionError }, { manifest, error: manifestError, installSpec, pinned, extra }] = await Promise.all([inspectTask, manifestTask])
  let exemptions: Readonly<Record<string, readonly string[]>> = {}
  try { exemptions = deps.exemptions?.() ?? {} } catch { exemptions = {} }
  const report = evaluateCompatibility({
    manifest, manifestError, source: target.kind, inspection, inspectionError, exemptions,
    curated, pinnedDshVersion: deps.pinnedDshVersion,
  }, deps.host)
  const installed = report.findings.some(finding => finding.code === 'already-installed')
  const nextStep = report.verdict === 'incompatible'
    ? '不要请作者安装这个规格；说明阻断原因，或换一个插件。'
    : installed
      ? '该包已安装；请作者在「设置 → 插件」中启用或配置，不要重复安装。'
      : `把 install.spec 交给作者，在「设置 → 插件 → 添加插件」中检查并确认安装。${report.verdict === 'unverified' ? '装后请作者确认写作搭档确实能用上。' : ''}`
  return {
    spec: target.spec,
    install: { spec: installSpec, pinned, note: INSTALL_NOTE },
    ...extra,
    ...report,
    manifest: manifest ? summarizeManifest(manifest) : null,
    nextStep,
    notice: '兼容性结论只覆盖静态可判定的部分；DSH 侧的最终裁决属于官方插件管理器。',
  }
}

/**
 * 工具定义在挂载时才加载 `@deepseek-ai/dsh-tools`：它是可选 peer，Host 没有它时
 * 核心包仍要能加载，只是没有这个工具。
 */
export async function createPluginsTool(deps: PluginToolsDeps): Promise<ToolDefinition> {
  const { defineTool } = await import('@deepseek-ai/dsh-tools')
  const curated = new Set(deps.curated ?? RECOMMENDED_PLUGINS.map(item => item.packageName))
  const withCurated = (result: { results: unknown[] }) => ({
    ...result,
    results: result.results.map(row => (object(row) && typeof row.name === 'string' ? { ...row, editorCurated: curated.has(row.name) } : row)),
  })
  return defineTool({
    name: 'editor_plugins',
    description: '检索 DSH 插件，并在安装前检查它能否被 DSH Editor 兼容（只读）。search：在 klarkxy 收录目录、npm 或 GitHub 上找候选；fetch_npm：读某个 npm 包确切版本的元数据；fetch_github：把仓库钉到确切提交并读出清单；check：检查一个安装规格，给出 compatible / incompatible / unverified 结论与可安装的规格。本工具不安装插件：把 install.spec 交给作者，由作者在「设置 → 插件 → 添加插件」中检查并确认安装。',
    parameters: {
      action: { type: 'string', enum: ACTIONS, required: true, description: '要执行的操作。' },
      query: { type: 'string', description: 'search：关键词或包名，1–200 字符（必填）。' },
      source: { type: 'string', enum: SOURCES, description: 'search：默认 catalog（klarkxy 收录目录）；npm 为公共注册表候选；github 为仓库候选。' },
      limit: { type: 'integer', description: 'search / fetch_npm：每页条数；search 为 1–20（默认 10），fetch_npm 为 1–100（默认 25）。' },
      offset: { type: 'integer', description: 'search / fetch_npm：默认 0；用 nextOffset 继续翻页。' },
      package: { type: 'string', description: 'fetch_npm：精确的 npm 包名（必填）。' },
      version: { type: 'string', description: 'fetch_npm / check（npm 规格）：精确版本号或 dist-tag；默认 latest。参数优先于规格里写的 @版本。' },
      repo: { type: 'string', description: 'fetch_github：owner/repo、github.com 网址或 github:owner/repo（必填）。' },
      path: { type: 'string', description: 'fetch_github / check：monorepo 子目录；默认仓库根目录。check 里参数优先于规格片段里的 &path:。' },
      ref: { type: 'string', description: 'fetch_github / check（GitHub 规格）：分支、标签或提交；默认默认分支。check 里参数优先于规格片段里的 #ref。' },
      spec: { type: 'string', description: 'check：安装规格，npm 包名（可带 @版本）或 github:owner/repo（可带 #ref 与 &path:/子目录），也可给 github.com 仓库网址（必填）。' },
    },
    output: {
      schema: { type: 'object', additionalProperties: true },
      render: (_args, value) => [{ type: 'text' as const, text: NOTICE + JSON.stringify(value) }],
    },
    // fetch_github 与 check 需要最长预算（目录与 npm 读取各 20 秒，官方 inspect 另有预算）。
    timeoutMs: 60_000,
    isConcurrencySafe() { return true },
    presentCall: args => {
      if (args.action === 'fetch_npm') return { card: 'generic', kind: 'read', title: '读取插件 npm 元数据', rawInput: args.package }
      if (args.action === 'fetch_github') return { card: 'generic', kind: 'read', title: '查看 GitHub 插件仓库', rawInput: args.repo }
      if (args.action === 'check') return { card: 'generic', kind: 'search', title: '检查插件与 Editor 的兼容性', rawInput: args.spec }
      return { card: 'generic', kind: 'search', title: '搜索 DSH 插件', rawInput: args.query }
    },
    async execute(args, exec) {
      const action = String(args.action ?? '')
      try {
        switch (args.action) {
          case 'search': {
            if (typeof args.query !== 'string') throw new Error('search 需要 query。')
            const source = typeof args.source === 'string' ? args.source : 'catalog'
            if (!(SOURCES as readonly string[]).includes(source)) throw new Error('搜索来源只能是 catalog、npm 或 github。')
            const rest = { query: args.query, limit: args.limit, offset: args.offset }
            if (source === 'github') return asResult(await deps.github.searchRepos(rest, exec.signal))
            return asResult(withCurated(await deps.registry.search({ ...rest, source }, exec.signal)))
          }
          case 'fetch_npm':
            if (typeof args.package !== 'string') throw new Error('fetch_npm 需要精确的包名。')
            return asResult(await deps.registry.versions({ package: args.package, version: args.version, limit: args.limit, offset: args.offset }, exec.signal))
          case 'fetch_github':
            if (typeof args.repo !== 'string') throw new Error('fetch_github 需要 repo。')
            return asResult(await deps.github.fetchPlugin({ repo: args.repo, path: args.path, ref: args.ref }, exec.signal))
          case 'check':
            if (typeof args.spec !== 'string') throw new Error('check 需要 spec。')
            return asResult(await checkTarget(deps, curated, parseCheckSpec(args.spec, { path: args.path, version: args.version, ref: args.ref }), exec.signal))
          default:
            throw new Error(`未知操作 "${action}"；可用 ${ACTIONS.join('、')}。`)
        }
      } catch (error) {
        if (!exec.signal?.aborted) deps.logger?.warn('editor_plugins %s failed: %s', action, messageOf(error))
        throw error
      }
    },
  })
}

export interface ToolsScope {
  get(name: string): unknown
}

/**
 * 在 tools 服务可用时注册工具并创建只读客户端；加载或注册失败只记警告，不影响核心插件。
 * `isActive` 在异步加载期间被卸载时返回 false，此时不再注册。
 */
export async function attachPluginTools(
  scope: ToolsScope,
  deps: Omit<PluginToolsDeps, 'registry' | 'github'>,
  options: { isActive?: () => boolean } = {},
): Promise<() => void> {
  const tools = scope.get('tools') as { register?: (tool: unknown) => () => void } | undefined
  if (!tools || typeof tools.register !== 'function') return () => {}
  const registry = new PluginRegistry()
  const github = new GitHubClient()
  const release = () => { registry.dispose(); github.dispose() }
  try {
    const definition = await createPluginsTool({ ...deps, registry, github })
    if (options.isActive?.() === false) { release(); return () => {} }
    const dispose = tools.register(definition)
    return () => { dispose(); release() }
  } catch (error) {
    release()
    deps.logger?.warn('editor_plugins 工具加载或注册失败：%s', messageOf(error))
    return () => {}
  }
}

/** 官方 app-boot 的版本、平台与豁免读取；与官方插件管理器安装时用的是同一套函数。 */
export async function loadCompatHost(profileDir: string): Promise<CompatHost & { exemptions(): Readonly<Record<string, readonly string[]>> }> {
  const boot = await import('@deepseek-ai/dsh-app-boot')
  return {
    runtimeVersion: () => boot.getDshRuntimeVersion(),
    evaluateRequirements: (manifest, exemptions) => boot.evaluatePluginCompatibility(manifest, exemptions),
    assertPlatform: (platforms, platform) => boot.assertBundlePlatform(platforms, platform),
    exemptions: () => boot.readProfileVersionExemptions(profileDir),
  }
}
