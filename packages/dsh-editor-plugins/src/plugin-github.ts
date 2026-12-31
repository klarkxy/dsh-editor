/**
 * 只读 GitHub 访问：匿名 REST，不带凭据、不跟随重定向、不下载代码。
 * 移植自 dsh-dev-index 的 GitHubClient，去掉 gh CLI 通道：Editor 不借用作者的本机登录。
 */
import { link, strings, summarizeManifest, type ManifestSummary } from './plugin-manifest.ts'

export const API_ROOT = 'https://api.github.com'
export const MAX_BYTES = 16 * 1024 * 1024
export const SEARCH_RESULT_CAP = 1_000
const PER_PAGE = 100
const REQUEST_TIMEOUT_MS = 15_000

const OWNER = /^[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,37}[a-zA-Z0-9])?$/
const REPO_NAME = /^[a-zA-Z0-9._-]{1,100}$/
const PATH_SEGMENT = /^[a-zA-Z0-9._-]+$/
const SHA = /^[0-9a-f]{40}$/i
const DSH_TOPICS = ['dsh', 'dsh-plugin', 'deepseek-harness', 'deepseek-harness-plugin']

export type GitHubErrorKind = 'not-found' | 'rate-limit' | 'redirect' | 'http' | 'invalid'

export class GitHubError extends Error {
  readonly kind: GitHubErrorKind

  constructor(kind: GitHubErrorKind, message: string) {
    super(message)
    this.name = 'GitHubError'
    this.kind = kind
  }
}

const object = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value)
const string = (value: unknown): string | null => typeof value === 'string' ? value : null

function closed(value: unknown, keys: string[], label: string): void {
  if (!object(value) || Object.keys(value).some(key => !keys.includes(key))) {
    throw new Error(`${label}参数无效。`)
  }
}

function integer(value: number | undefined, fallback: number, min: number, max: number): number {
  if (value === undefined) value = fallback
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new Error(`需要 ${min} 到 ${max} 之间的整数。`)
  }
  return value
}

export function parseRepo(value: unknown): { owner: string; name: string } {
  if (typeof value !== 'string' || !value.trim()) {
    throw new Error('请给出 GitHub 仓库：owner/repo、github.com 网址或 github:owner/repo 规格。')
  }
  let text = value.trim().replace(/^github:/i, '')
  const url = /^(?:https?:\/\/)?(?:www\.)?github\.com\/([^?#]+)$/i.exec(text)
  if (url) text = url[1]
  text = text.replace(/\/+$/, '').replace(/\.git$/i, '')
  const parts = text.split('/')
  if (parts.length !== 2) {
    throw new Error('请用 owner/repo；monorepo 子目录放在 path 参数里。')
  }
  const [owner, name] = parts
  if (!OWNER.test(owner) || !REPO_NAME.test(name) || name === '.' || name === '..') {
    throw new Error('GitHub 所有者或仓库名无效。')
  }
  return { owner, name }
}

export function cleanPath(value: unknown): string {
  if (value === undefined) return ''
  if (typeof value !== 'string') throw new Error('path 无效。')
  const trimmed = value.trim().replace(/^\/+|\/+$/g, '')
  if (!trimmed) return ''
  const segments = trimmed.split('/')
  if (trimmed.length > 200 || segments.some(segment => !segment || segment === '.' || segment === '..' || !PATH_SEGMENT.test(segment))) {
    throw new Error('path 无效；请用 plugins/dsh-dev-index 这样的简单目录段。')
  }
  return segments.join('/')
}

export function cleanRef(value: unknown): string | undefined {
  if (value === undefined) return undefined
  const ref = typeof value === 'string' ? value.trim() : ''
  if (!ref || ref.length > 128 || /[\x00-\x1f ~^:?*[\]\\]/.test(ref) || ref.includes('..') || ref.includes('@{')
    || ref.startsWith('/') || ref.startsWith('-') || ref.endsWith('/') || ref.endsWith('.')) {
    throw new Error('ref 无效；请用分支、标签或提交 SHA。')
  }
  return ref
}

function searchTerms(value: unknown): string[] {
  if (typeof value !== 'string' || !value.trim()) throw new Error('搜索词不能为空。')
  if (value.length > 200) throw new Error('搜索词太长。')
  // 去掉 GitHub 限定符语法，避免输入注入或破坏限定符。
  const words = value.replace(/[:"'()&|!]/g, ' ').split(/\s+/).filter(Boolean).slice(0, 8)
    .map(word => word.slice(0, 24))
  if (!words.length) throw new Error('请用可检索的词或仓库名。')
  return words
}

function buildQuery(words: string[], extra: string[]): string {
  let query = [...words, ...extra].join(' ')
  while (query.length > 240 && words.length > 1) {
    words.pop()
    query = [...words, ...extra].join(' ')
  }
  return query
}

function splitFullName(value: unknown): { owner: string; name: string } | null {
  if (typeof value !== 'string') return null
  const parts = value.split('/')
  if (parts.length !== 2 || !OWNER.test(parts[0]) || !REPO_NAME.test(parts[1]) || parts[1] === '.' || parts[1] === '..') return null
  return { owner: parts[0], name: parts[1] }
}

function isDshRepository(item: unknown): boolean {
  if (!object(item)) return false
  const parsed = splitFullName(item.full_name)
  if (!parsed) return false
  if (/(?:^|[-_.])dsh(?:[-_.]|$)/i.test(parsed.name)) return true
  const topics = Array.isArray(item.topics) ? item.topics : []
  if (topics.some(topic => DSH_TOPICS.includes(String(topic).toLowerCase()))) return true
  const description = string(item.description)
  if (description && /deepseek[ -]?harness|dsh[ -]?plugin/i.test(description)) return true
  return false
}

function topicList(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  return value.filter((topic): topic is string => typeof topic === 'string').slice(0, 20)
}

function licenseKey(value: unknown): string | null {
  const key = object(value) ? string(value.spdx_id) : null
  return key && key !== 'NOASSERTION' ? key : null
}

function safeCount(value: unknown): number {
  return typeof value === 'number' && Number.isSafeInteger(value) ? value : 0
}

function repositoryResult(item: unknown) {
  const repo = item as Record<string, unknown>
  const fullName = string(repo.full_name) as string
  return {
    name: fullName,
    description: string(repo.description),
    url: `https://github.com/${fullName}`,
    homepage: link(repo.homepage),
    topics: topicList(repo.topics),
    license: licenseKey(repo.license),
    stars: safeCount(repo.stargazers_count),
    pushedAt: string(repo.pushed_at),
    archived: repo.archived === true,
    defaultBranch: string(repo.default_branch),
    verification: 'candidate-only',
  }
}

function manifestSummary(raw: unknown) {
  if (!object(raw)) throw new GitHubError('invalid', 'dsh.plugin.json 不是 JSON 对象。')
  const contributes = object(raw.contributes) ? raw.contributes : {}
  const tools = Array.isArray(contributes.tools)
    ? contributes.tools.filter((tool): tool is string => typeof tool === 'string').slice(0, 50)
    : []
  return { id: string(raw.id), engines: strings(raw.engines), tools }
}

export interface GitHubSearchArgs {
  query: string
  limit?: number
  offset?: number
}

export interface GitHubFetchArgs {
  repo: string
  path?: string
  ref?: string
}

export type ResolvedRepository = {
  source: string
  fetchedAt: string
  repository: {
    fullName: string
    renamedFrom: string | null
    url: string
    description: string | null
    homepage: string | null
    topics: string[]
    license: string | null
    stars: number
    pushedAt: string | null
    archived: boolean
    disabled: boolean
    defaultBranch: string
  }
  resolved: { requestedRef: string | null; ref: string; sha: string; committedAt: string | null }
  /** 钉住提交上的原始 package.json；仓库该目录没有时为 null。 */
  packageJson: unknown | null
  /** 钉住提交上的原始 dsh.plugin.json；没有时为 null。 */
  pluginManifest: unknown | null
}

export class GitHubClient {
  private readonly lifetime = new AbortController()
  private readonly fetcher: typeof fetch

  constructor(deps: { fetcher?: typeof fetch } = {}) {
    this.fetcher = deps.fetcher ?? ((...args) => globalThis.fetch(...args))
  }

  dispose(): void {
    this.lifetime.abort()
  }

  private merged(signal?: AbortSignal): AbortSignal {
    return AbortSignal.any([this.lifetime.signal, AbortSignal.timeout(REQUEST_TIMEOUT_MS), ...(signal ? [signal] : [])])
  }

  private async request(path: string, signal?: AbortSignal): Promise<unknown> {
    const merged = this.merged(signal)
    merged.throwIfAborted()
    const response = await this.fetcher(`${API_ROOT}/${path}`, {
      signal: merged, redirect: 'manual', credentials: 'omit',
      headers: { accept: 'application/vnd.github+json', 'user-agent': 'dsh-editor', 'x-github-api-version': '2022-11-28' },
    })
    if (merged.aborted) { await response.body?.cancel(); merged.throwIfAborted() }
    if (response.status >= 300 && response.status < 400) {
      // 不跟随重定向；仓库改名作为数据返回。
      await response.body?.cancel()
      const moved = /\/repos\/([a-zA-Z0-9-]+\/[a-zA-Z0-9._-]+)/.exec(response.headers.get('location') ?? '')
      throw new GitHubError('redirect', moved
        ? `GitHub 仓库已改名为 ${moved[1]}；请用新名称重试。`
        : 'GitHub 返回了意外的重定向。')
    }
    if (response.status === 404) {
      await response.body?.cancel()
      throw new GitHubError('not-found', 'GitHub 资源不存在（404）；匿名访问看不到私有仓库。')
    }
    if (response.status === 403 || response.status === 429) {
      await response.body?.cancel()
      const reset = Number(response.headers.get('x-ratelimit-reset'))
      if (response.headers.get('x-ratelimit-remaining') === '0' && Number.isFinite(reset) && reset > 0) {
        throw new GitHubError('rate-limit', `GitHub 匿名接口限流，${new Date(reset * 1000).toISOString()} 重置；请稍后再试。`)
      }
      throw new GitHubError('http', `GitHub 接口拒绝了请求（HTTP ${response.status}）。`)
    }
    if (!response.ok) {
      await response.body?.cancel()
      throw new GitHubError('http', `GitHub 接口返回 HTTP ${response.status}。`)
    }
    if (response.headers.get('content-type')?.split(';')[0].trim() !== 'application/json') {
      await response.body?.cancel()
      throw new GitHubError('invalid', 'GitHub 接口没有返回 JSON。')
    }
    if (Number(response.headers.get('content-length')) > MAX_BYTES) {
      await response.body?.cancel()
      throw new GitHubError('invalid', 'GitHub 应答超过 16 MiB 上限。')
    }
    if (!response.body) throw new GitHubError('invalid', 'GitHub 接口没有返回正文。')
    const reader = response.body.getReader()
    const chunks: Uint8Array[] = []
    let size = 0
    let complete = false
    try {
      while (true) {
        merged.throwIfAborted()
        const chunk = await reader.read()
        if (chunk.done) { complete = true; break }
        size += chunk.value.byteLength
        if (size > MAX_BYTES) throw new GitHubError('invalid', 'GitHub 应答超过 16 MiB 上限。')
        chunks.push(chunk.value)
      }
    } finally {
      if (!complete) await reader.cancel()
      reader.releaseLock()
    }
    merged.throwIfAborted()
    try {
      return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)))
    } catch {
      throw new GitHubError('invalid', 'GitHub 接口返回的 JSON 无效。')
    }
  }

  async searchRepos(args: GitHubSearchArgs, signal?: AbortSignal) {
    closed(args, ['query', 'limit', 'offset'], 'GitHub 仓库搜索')
    const words = searchTerms(args.query)
    const limit = integer(args.limit, 10, 1, 20)
    // offset 1000 会请求第 11 页，GitHub 一律拒绝（422）。
    const offset = integer(args.offset, 0, 0, SEARCH_RESULT_CAP - 1)
    const query = buildQuery(words, ['dsh', 'in:name,description,topics'])
    const page = Math.floor(offset / PER_PAGE) + 1
    const inPage = offset % PER_PAGE
    const path = `search/repositories?q=${encodeURIComponent(query)}&per_page=${PER_PAGE}&page=${page}`
    const data = await this.request(path, signal)
    if (!object(data) || !Array.isArray(data.items)) {
      throw new GitHubError('invalid', 'GitHub 搜索应答无效。')
    }
    const totalRaw = data.total_count
    if (typeof totalRaw !== 'number' || !Number.isSafeInteger(totalRaw) || totalRaw < 0) {
      throw new GitHubError('invalid', 'GitHub 搜索应答无效。')
    }
    const total = Math.min(totalRaw, SEARCH_RESULT_CAP)
    const raw = (data.items as unknown[]).slice(inPage, inPage + limit)
    return {
      source: `${API_ROOT}/${path}`, fetchedAt: new Date().toISOString(), transport: 'anonymous',
      searchScope: 'GitHub 上名称、主题或简介带 DSH 标记的原始仓库候选（上限 1000 条；用 fetch_github 核对插件清单）',
      query: args.query, total: totalRaw, offset,
      nextOffset: raw.length > 0 && offset + raw.length < total ? offset + raw.length : null,
      results: raw.filter(isDshRepository).map(repositoryResult),
    }
  }

  /** 把仓库（可选子目录与 ref）钉到确切提交，并读出该提交上的两份清单。 */
  async resolve(args: GitHubFetchArgs, signal?: AbortSignal): Promise<ResolvedRepository> {
    closed(args, ['repo', 'path', 'ref'], 'GitHub 仓库读取')
    const requested = parseRepo(args.repo)
    const directory = cleanPath(args.path)
    const refInput = cleanRef(args.ref)

    // 1. 仓库元数据；改名由 GitHub 的重定向报出，这里不跟随。
    const repo = await this.request(`repos/${requested.owner}/${requested.name}`, signal)
    const parsed = object(repo) ? splitFullName(repo.full_name) : null
    if (!parsed) throw new GitHubError('invalid', 'GitHub 仓库身份无效。')
    const fullName = `${parsed.owner}/${parsed.name}`
    const requestedName = `${requested.owner}/${requested.name}`
    const renamedFrom = fullName.toLowerCase() !== requestedName.toLowerCase() ? requestedName : null
    const defaultBranch = string((repo as Record<string, unknown>).default_branch)
    if (!defaultBranch) throw new GitHubError('invalid', '仓库没有默认分支。')
    const repoRecord = repo as Record<string, unknown>

    // 2. 把请求的 ref（或默认分支）钉到确切提交。
    const ref = refInput ?? defaultBranch
    const encodedRef = ref.split('/').map(encodeURIComponent).join('/')
    const commit = await this.request(`repos/${parsed.owner}/${parsed.name}/commits/${encodedRef}`, signal)
    const sha = object(commit) ? string(commit.sha) : null
    if (!sha || !SHA.test(sha)) {
      throw new GitHubError('invalid', 'GitHub 没有把该 ref 解析为提交 SHA。')
    }
    const commitMeta = object(commit) && object(commit.commit) ? commit.commit : {}
    const committedAt = object(commitMeta.committer) ? string(commitMeta.committer.date) : null

    // 3. 该提交上的 package.json 与 dsh.plugin.json；任一都可能不存在。
    const base = directory ? `${directory}/` : ''
    const [packageJson, pluginManifest] = await Promise.all([
      this.readJsonFile(parsed.owner, parsed.name, `${base}package.json`, sha, signal),
      this.readJsonFile(parsed.owner, parsed.name, `${base}dsh.plugin.json`, sha, signal),
    ])

    return {
      source: `${API_ROOT}/repos/${parsed.owner}/${parsed.name}`,
      fetchedAt: new Date().toISOString(),
      repository: {
        fullName, renamedFrom,
        url: `https://github.com/${fullName}`,
        description: string(repoRecord.description),
        homepage: link(repoRecord.homepage),
        topics: topicList(repoRecord.topics),
        license: licenseKey(repoRecord.license),
        stars: safeCount(repoRecord.stargazers_count),
        pushedAt: string(repoRecord.pushed_at),
        archived: repoRecord.archived === true,
        disabled: repoRecord.disabled === true,
        defaultBranch,
      },
      resolved: { requestedRef: refInput ?? null, ref, sha, committedAt },
      packageJson,
      pluginManifest,
    }
  }

  async fetchPlugin(args: GitHubFetchArgs, signal?: AbortSignal) {
    const { packageJson, pluginManifest, ...rest } = await this.resolve(args, signal)
    const packageInfo: ManifestSummary | null = packageJson === null ? null : summarizeManifest(packageJson)
    const manifestInfo = pluginManifest === null ? null : manifestSummary(pluginManifest)
    const directory = cleanPath(args.path)
    const specBase = `github:${rest.repository.fullName}`
    return {
      ...rest,
      transport: 'anonymous',
      package: packageInfo,
      pluginManifest: manifestInfo,
      install: {
        pinned: directory ? `${specBase}#${rest.resolved.sha}&path:/${directory}` : `${specBase}#${rest.resolved.sha}`,
        latest: directory ? `${specBase}#path:/${directory}` : specBase,
        requiresBuildAllowance: packageInfo ? packageInfo.hasPrepareScript : null,
        note: '安装由官方插件管理器执行。带 prepare 脚本的包需要作者批准构建脚本，批准后包的代码会在智能体沙箱之外运行。',
      },
      notice: 'GitHub 仓库元数据（不可信，仅供参考；运行时兼容以实际安装为准）。',
    }
  }

  private async readJsonFile(owner: string, name: string, filePath: string, ref: string, signal?: AbortSignal): Promise<unknown | null> {
    const encoded = filePath.split('/').map(encodeURIComponent).join('/')
    let data: unknown
    try {
      data = await this.request(`repos/${owner}/${name}/contents/${encoded}?ref=${encodeURIComponent(ref)}`, signal)
    } catch (error) {
      if (error instanceof GitHubError && error.kind === 'not-found') return null
      throw error
    }
    if (Array.isArray(data)) throw new GitHubError('invalid', `${filePath} 是目录，不是文件。`)
    if (!object(data) || data.type !== 'file') {
      throw new GitHubError('invalid', `GitHub 没有返回 ${filePath} 的文件内容。`)
    }
    if (data.encoding !== 'base64' || typeof data.content !== 'string') {
      throw new GitHubError('invalid', `${filePath} 超过 GitHub 的 1 MB 内联内容上限。`)
    }
    const text = Buffer.from(data.content.replace(/\s/g, ''), 'base64').toString('utf8')
    try {
      return JSON.parse(text)
    } catch {
      throw new GitHubError('invalid', `${filePath} 不是有效的 JSON。`)
    }
  }
}
