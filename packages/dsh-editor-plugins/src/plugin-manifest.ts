/**
 * 插件 package.json 的只读摘要：身份、DSH 声明与 Editor 侧声明。
 * 目录、npm 与 GitHub 三条读取路径共用同一份摘要，兼容性检查另读原始清单。
 */
import { isSafeEntryId, isSafePackageName } from './core.ts'

export type ManifestSummary = {
  name: string | null
  version: string | null
  description: string | null
  license: string | null
  engines: Record<string, string>
  dependencies: Record<string, string>
  peerDependencies: Record<string, string>
  deprecated: string | null
  homepage: string | null
  repository: { url: string | null; directory: string | null } | null
  /**
   * 官方插件管理器以 `dsh.bundle` 是否为对象判定是否为插件：
   * `@deepseek-ai/dsh-plugin-manager` 的 `inspectionOf` 要求 `typeof dsh.bundle === 'object'`，
   * `inspect` 对非对象返回 `not-a-bundle`。
   */
  bundleDeclared: boolean
  bundlePatch: string | null
  bundlePlatforms: string[] | null
  /** 带网页配置界面（`dsh.client`）。 */
  clientDeclared: boolean
  /** 带 Editor 元数据（`dshEditor`）。 */
  editorDeclared: boolean
  /** 声明进写作预设的工具入口 id（`<包名>/tools`）。 */
  editorToolInserts: string[]
  toolsExportDeclared: boolean
  hasPrepareScript: boolean
}

const object = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value)
const string = (value: unknown): string | null => typeof value === 'string' ? value : null

export function strings(value: unknown): Record<string, string> {
  if (!object(value)) return {}
  const entries: [string, string][] = []
  for (const [key, item] of Object.entries(value)) if (typeof item === 'string') entries.push([key, item])
  return Object.fromEntries(entries)
}

/** http(s) 链接；带凭据或其他协议的写法一律丢弃。 */
export function link(value: unknown): string | null {
  if (typeof value !== 'string') return null
  try {
    const url = new URL(value)
    return ['https:', 'http:'].includes(url.protocol) && !url.username && !url.password ? url.href : null
  } catch { return null }
}

/** npm 的 repository 字段是字符串或 `{ type, url, directory }`，url 常带 git+ 或 scp 写法。 */
export function repositoryRef(value: unknown): { url: string | null; directory: string | null } | null {
  let raw: string | null = null
  let directory: string | null = null
  if (typeof value === 'string') raw = value
  else if (object(value)) { raw = string(value.url); directory = string(value.directory) }
  if (!raw) return null
  const cleaned = raw.replace(/^git\+/, '').replace(/\.git$/, '').replace(/^git@github\.com:/, 'https://github.com/')
  const url = link(cleaned)
  if (!url && !directory) return null
  return { url, directory }
}

function exportTarget(value: unknown): string | undefined {
  if (typeof value === 'string' && value.trim()) return value
  if (!object(value)) return undefined
  for (const key of ['default', 'import', 'require', 'node']) {
    const target = value[key]
    if (typeof target === 'string' && target.trim()) return target
  }
  return undefined
}

/**
 * 写作预设工具入口的声明 id。与 preset-config 的 `declaredToolInserts` 同一套规则；
 * 远端清单只能核对导出声明，入口文件是否真的存在以安装结果为准。
 */
function editorToolInserts(raw: Record<string, unknown>, packageName: string | null): string[] {
  const dshEditor = object(raw.dshEditor) ? raw.dshEditor : {}
  const declarations = dshEditor.inserts
  if (!Array.isArray(declarations) || packageName === null) return []
  const declaredEntries = Array.isArray(dshEditor.entries)
    ? dshEditor.entries.flatMap((row) => (object(row) && typeof row.id === 'string' ? [row.id] : []))
    : []
  const inserts: string[] = []
  for (const declaration of declarations) {
    if (!object(declaration)) continue
    const id = declaration.id
    if (typeof id !== 'string' || !isSafeEntryId(id) || id === 'root' || id.startsWith('editor-preset-')) continue
    if (declaredEntries.includes(id)) continue
    if (declaration.name !== `${packageName}/tools`) continue
    if (declaration.requires !== undefined
      && (!Array.isArray(declaration.requires) || declaration.requires.some((entry) => typeof entry !== 'string' || !declaredEntries.includes(entry)))) continue
    inserts.push(id)
  }
  return inserts
}

/** `./tools` 导出目标是否合格；与 preset-config 的 `toolsExportExists` 同一套清理规则，只差磁盘核对。 */
function toolsExportDeclared(exportsMap: Record<string, unknown>): boolean {
  const target = exportTarget(exportsMap['./tools'])
  if (target === undefined) return false
  const cleaned = target.replace(/^\.\//, '').replaceAll('\\', '/')
  return Boolean(cleaned) && !cleaned.includes('..') && !cleaned.includes('://')
}

export function summarizeManifest(raw: unknown): ManifestSummary {
  const manifest = object(raw) ? raw : {}
  const dsh = object(manifest.dsh) ? manifest.dsh : {}
  const bundle = object(dsh.bundle) ? dsh.bundle : null
  const exportsMap = object(manifest.exports) ? manifest.exports : {}
  const scripts = object(manifest.scripts) ? manifest.scripts : {}
  const platforms = bundle && Array.isArray(bundle.platforms) ? bundle.platforms : null
  const name = string(manifest.name)
  const toolsExport = toolsExportDeclared(exportsMap)
  return {
    name,
    version: string(manifest.version),
    description: string(manifest.description),
    license: string(manifest.license),
    engines: strings(manifest.engines),
    dependencies: strings(manifest.dependencies),
    peerDependencies: strings(manifest.peerDependencies),
    deprecated: string(manifest.deprecated),
    homepage: link(manifest.homepage),
    repository: repositoryRef(manifest.repository),
    bundleDeclared: bundle !== null,
    bundlePatch: bundle ? string(bundle.patch) : null,
    bundlePlatforms: platforms ? platforms.filter((item): item is string => typeof item === 'string').slice(0, 20) : null,
    clientDeclared: object(dsh.client),
    editorDeclared: object(manifest.dshEditor),
    // 写作预设只收录安全包名、且声明了 `./tools` 导出的入口。
    editorToolInserts: toolsExport && name !== null && isSafePackageName(name) ? editorToolInserts(manifest, name) : [],
    toolsExportDeclared: toolsExport,
    hasPrepareScript: Boolean(string(scripts.prepare)?.trim()),
  }
}
