/**
 * 只读插件注册表：klarkxy 收录目录与 npm 公共注册表。
 * 移植自 dsh-dev-index 的 PluginRegistry：保留输入校验、16 MiB 体量上限与 20 秒超时；
 * 不带凭据、不下载包、不执行代码。
 */
import { link, strings, summarizeManifest, type ManifestSummary } from './plugin-manifest.ts'

export const REGISTRY = 'https://registry.npmjs.org/'
export const CATALOG = 'https://klarkxy.github.io/dsh-plugins/plugins.json'
export const MAX_BYTES = 16 * 1024 * 1024
const REQUEST_TIMEOUT_MS = 20_000

const NAME = /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/
const VERSION = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*)(?:\.(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*))*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/
export const DIST_TAG = /^[a-zA-Z][a-zA-Z0-9._-]{0,63}$/

export const exactVersion = (value: unknown): value is string => typeof value === 'string' && VERSION.test(value)

const object = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value)
const string = (value: unknown): string | null => typeof value === 'string' ? value : null

export function packageName(value: unknown): string {
  if (typeof value !== 'string' || value.length > 214 || !NAME.test(value)) {
    throw new Error('请给出精确的 npm 包名，不要用网址、路径或 包名@版本 的写法。')
  }
  return value
}

function integer(value: number | undefined, fallback: number, min: number, max: number): number {
  if (value === undefined) value = fallback
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new Error(`需要 ${min} 到 ${max} 之间的整数。`)
  }
  return value
}

function closed(value: unknown, keys: string[], label: string): void {
  if (!object(value) || Object.keys(value).some(key => !keys.includes(key))) {
    throw new Error(`${label}参数无效。`)
  }
}

function text(value: unknown, label: string, max = 512): string {
  if (typeof value !== 'string' || !value.length || value.length > max || /[\x00-\x1f]/.test(value)) {
    throw new Error(`${label}无效。`)
  }
  return value
}

export interface SearchArgs {
  query: string
  source?: string
  limit?: number
  offset?: number
}

export interface VersionsArgs {
  package: string
  version?: string
  limit?: number
  offset?: number
}

export interface ManifestArgs {
  package: string
  version?: string
}

export type RegistryRead = { data: unknown; source: string; fetchedAt: string }

export type ResolvedVersion = {
  source: string
  fetchedAt: string
  package: string
  requested: string
  version: string
  manifest: Record<string, unknown>
  summary: ManifestSummary
  publishedAt: string | null
}

export class PluginRegistry {
  private readonly lifetime = new AbortController()
  private readonly fetcher: typeof fetch

  constructor(options: { fetcher?: typeof fetch } = {}) {
    this.fetcher = options.fetcher ?? ((...args) => globalThis.fetch(...args))
  }

  dispose(): void {
    this.lifetime.abort()
  }

  private async read(url: string, caller?: AbortSignal): Promise<RegistryRead> {
    const signal = AbortSignal.any([this.lifetime.signal, AbortSignal.timeout(REQUEST_TIMEOUT_MS), ...(caller ? [caller] : [])])
    signal.throwIfAborted()
    const response = await this.fetcher(url, { signal, redirect: 'error', credentials: 'omit', headers: { accept: 'application/json' } })
    if (signal.aborted) { await response.body?.cancel(); signal.throwIfAborted() }
    if (!response.ok) {
      await response.body?.cancel()
      throw new Error(`注册表返回 HTTP ${response.status}；未推断任何包或版本。`)
    }
    if (response.headers.get('content-type')?.split(';')[0].trim() !== 'application/json') {
      await response.body?.cancel()
      throw new Error('注册表没有返回 JSON。')
    }
    if (Number(response.headers.get('content-length')) > MAX_BYTES) {
      await response.body?.cancel()
      throw new Error('注册表元数据超过 16 MiB 上限。')
    }
    if (!response.body) throw new Error('注册表没有返回正文。')
    const reader = response.body.getReader()
    const chunks: Uint8Array[] = []
    let size = 0
    let complete = false
    try {
      while (true) {
        signal.throwIfAborted()
        const chunk = await reader.read()
        if (chunk.done) { complete = true; break }
        size += chunk.value.byteLength
        if (size > MAX_BYTES) throw new Error('注册表元数据超过 16 MiB 上限。')
        chunks.push(chunk.value)
      }
    } finally {
      if (!complete) await reader.cancel()
      reader.releaseLock()
    }
    signal.throwIfAborted()
    return {
      data: JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks))),
      source: url,
      fetchedAt: new Date().toISOString(),
    }
  }

  async search(args: SearchArgs, signal?: AbortSignal) {
    closed(args, ['query', 'source', 'limit', 'offset'], '插件搜索')
    const query = text(args.query, '搜索词', 200).trim()
    if (!query) throw new Error('搜索词不能为空。')
    const limit = integer(args.limit, 10, 1, 20)
    const offset = integer(args.offset, 0, 0, 10_000)
    const source = args.source === undefined ? 'catalog' : args.source
    if (!['catalog', 'npm'].includes(source)) throw new Error('搜索来源只能是 catalog 或 npm。')
    if (source === 'catalog') {
      const { data, ...meta } = await this.read(CATALOG, signal)
      if (!object(data) || !Array.isArray(data.plugins)) throw new Error('插件目录无效。')
      const terms = [...new Intl.Segmenter('zh', { granularity: 'word' }).segment(query.toLowerCase())]
        .filter(part => part.isWordLike).map(part => part.segment)
      if (!terms.length) throw new Error('请用可检索的词或包名。')
      const matches = (data.plugins as unknown[]).map(raw => {
        const p = raw as Record<string, unknown>
        const name = packageName(p.package)
        if (!exactVersion(p.version)) throw new Error('目录中的版本无效。')
        const title = object(p.title) ? p.title : {}
        const summary = object(p.summary) ? p.summary : {}
        const haystack = [name, string(title.zh) ?? '', string(title.en) ?? '',
          string(summary.zh) ?? '', string(summary.en) ?? '', string(p.category) ?? ''].join(' ').toLowerCase()
        const score = (name.toLowerCase() === query.toLowerCase() ? 1000 : 0)
          + terms.filter(term => haystack.includes(term)).length
        return { p, name, score }
      }).filter(item => item.score > 0)
        .sort((a, b) => b.score - a.score || a.name.localeCompare(b.name))
      return {
        ...meta, searchScope: 'klarkxy 收录目录中已发布的插件',
        catalogGeneratedAt: string(data.generatedAt), query, total: matches.length, offset,
        nextOffset: offset + limit < matches.length ? offset + limit : null,
        results: matches.slice(offset, offset + limit).map(({ p, name }) => {
          const title = object(p.title) ? p.title : {}
          const summary = object(p.summary) ? p.summary : {}
          const page = object(p.page) ? p.page : {}
          return {
            name, version: p.version as string,
            title: { zh: string(title.zh), en: string(title.en) },
            summary: { zh: string(summary.zh), en: string(summary.en) },
            npm: `https://www.npmjs.com/package/${name}`, repository: link(p.repository),
            page: { zh: link(page.zh), en: link(page.en) },
            verification: 'catalog-entry; recheck exact version with fetch_npm',
          }
        }),
      }
    }
    const url = new URL('-/v1/search', REGISTRY)
    url.search = new URLSearchParams({ text: `${query} keywords:dsh-plugin`, size: String(limit), from: String(offset) }).toString()
    const { data, ...meta } = await this.read(url.href, signal)
    const total = object(data) ? data.total : undefined
    if (!object(data) || !Array.isArray(data.objects) || !Number.isSafeInteger(total) || (total as number) < 0) {
      throw new Error('npm 搜索应答无效。')
    }
    const page = data.objects.slice(0, limit)
    const results = page.filter(item => {
      const pkg = object(item) && object(item.package) ? item.package : {}
      const name = string(pkg.name) ?? ''
      const keywords = Array.isArray(pkg.keywords) ? pkg.keywords : []
      return /(?:^|[/\-])dsh(?:[-/]|$)/i.test(name)
        || keywords.some(k => ['dsh', 'dsh-plugin', 'deepseek-harness', 'deepseek-harness-plugin'].includes(String(k)))
    }).map(item => {
      const p = (item as Record<string, unknown>).package
      if (!object(p) || !exactVersion(p.version)) throw new Error('npm 搜索结果中的包无效。')
      const name = packageName(p.name)
      const links = object(p.links) ? p.links : {}
      return {
        name, version: p.version, description: string(p.description),
        npm: `https://www.npmjs.com/package/${name}`,
        homepage: link(links.homepage), repository: link(links.repository),
        verification: 'candidate-only',
      }
    })
    return {
      ...meta, searchScope: 'npm 上带 dsh-plugin 关键词的原始候选（用 fetch_npm 核对确切版本）',
      query, total: total as number, offset,
      nextOffset: page.length && offset + page.length < (total as number) ? offset + page.length : null,
      results,
    }
  }

  /** 解析包名与版本（精确版本或 dist-tag，默认 latest）并读出该版本的原始清单。 */
  private async resolve(args: ManifestArgs, signal?: AbortSignal): Promise<ResolvedVersion & { data: unknown; packument: Record<string, unknown>; tags: Record<string, string>; time: Record<string, unknown> }> {
    closed(args, ['package', 'version'], '插件版本查询')
    const name = packageName(args.package)
    const requested = args.version === undefined ? 'latest' : args.version
    if (typeof requested !== 'string' || (!exactVersion(requested) && !DIST_TAG.test(requested))) {
      throw new Error('版本必须是精确版本号或 npm dist-tag，不能是范围。')
    }
    const { data, ...meta } = await this.read(`${REGISTRY}${encodeURIComponent(name)}`, signal)
    if (!object(data) || data.name !== name || !object(data.versions)) {
      throw new Error('npm 包元数据无效。')
    }
    const manifests = data.versions
    const tags = strings(data['dist-tags'])
    const version = exactVersion(requested) ? requested : Object.hasOwn(tags, requested) ? tags[requested] : undefined
    if (!version || !exactVersion(version) || !Object.hasOwn(manifests, version)) {
      throw new Error(`${name} 没有发布 ${requested} 这个版本或标签。`)
    }
    const manifest = manifests[version]
    if (!object(manifest) || manifest.name !== name || manifest.version !== version) {
      throw new Error('npm 版本身份与请求的包不一致。')
    }
    const time = object(data.time) ? data.time : {}
    return {
      ...meta, data, package: name, requested, version, manifest,
      summary: summarizeManifest(manifest),
      publishedAt: string(time[version]),
      packument: data, tags, time,
    }
  }

  /** 某个确切版本的原始 package.json，供安装前兼容性检查使用。 */
  async manifest(args: ManifestArgs, signal?: AbortSignal): Promise<ResolvedVersion> {
    const { data: _data, packument: _packument, tags: _tags, time: _time, ...resolved } = await this.resolve(args, signal)
    return resolved
  }

  async versions(args: VersionsArgs, signal?: AbortSignal) {
    closed(args, ['package', 'version', 'limit', 'offset'], '插件版本查询')
    const limit = integer(args.limit, 25, 1, 100)
    const offset = integer(args.offset, 0, 0, 100_000)
    const { data: _data, packument, tags, time, ...resolved } = await this.resolve({ package: args.package, version: args.version }, signal)
    const manifests = packument.versions as Record<string, unknown>
    const versions = Object.keys(manifests).filter(exactVersion).sort((a, b) =>
      (string(time[b]) ?? '').localeCompare(string(time[a]) ?? '') || a.localeCompare(b))
    return {
      source: resolved.source, fetchedAt: resolved.fetchedAt,
      package: resolved.package, requested: resolved.requested, distTags: tags, totalVersions: versions.length, offset,
      order: 'publication time descending, then version string',
      nextOffset: offset + limit < versions.length ? offset + limit : null,
      versions: versions.slice(offset, offset + limit).map(v => {
        const entry = manifests[v]
        return { version: v, publishedAt: string(time[v]), deprecated: object(entry) ? string(entry.deprecated) : null }
      }),
      selected: {
        ...resolved.summary, source: 'npm', publishedAt: resolved.publishedAt,
        npm: `https://www.npmjs.com/package/${resolved.package}/v/${resolved.version}`,
      },
      notice: '注册表元数据（不可信，仅供参考）。安装与运行时兼容由官方插件管理器裁决。',
    }
  }
}
