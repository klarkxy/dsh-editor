/**
 * 安装前的 dsh-editor 兼容性检查。
 *
 * DSH 侧的版本与平台要求用官方 app-boot 的同一套判定，官方插件管理器安装时也用它；
 * Editor 侧只报告能静态确认的信号，「写作搭档能用上」的实测结论来自策展名单。
 * 静态检查通过不等于兼容：未策展的插件没有阻断项时判为未实测。
 */
import { CORE_PLUGIN_BUNDLE_NAMES, REQUIRED_CORE_BUNDLES, RETIRED_PLUGIN_PACKAGES } from '../../../apps/desktop/src/distribution-contract.ts'
import { summarizeManifest } from './plugin-manifest.ts'

export type CompatLevel = 'blocker' | 'warning' | 'info'
export type CompatFinding = { level: CompatLevel; code: string; message: string }
export type CompatVerdict = 'compatible' | 'incompatible' | 'unverified'

/** 发行钉住、策展实测所基于的 DSH 版本；与本包 peerDependencies 一致（由 spec 守护）。 */
export const PINNED_DSH_VERSION = '0.4.0-rc.1'

/** 官方插件管理器 `inspect` 的应答形状（只取本检查读到的字段）。 */
export type HostInspection =
  | { status: 'accepted'; kind: string; name?: string; version?: string; description?: string; bundle: unknown; registry: string | null; host?: string }
  | { status: 'refused'; problem: string; reason: string; registries?: (string | null)[] }

/** 官方 `evaluatePluginCompatibility` 的结论：未满足的要求与豁免状态。 */
export type RequirementIssue = {
  name: string
  version: string
  runtimeVersion: string
  requirements: Record<string, string>
  exempted: boolean
}

export interface CompatHost {
  runtimeVersion(): string
  /** 与官方插件管理器同一个判定；清单字段畸形时抛出。 */
  evaluateRequirements(manifest: object, exemptions: Readonly<Record<string, readonly string[]>>): RequirementIssue | undefined
  /** 与官方插件管理器同一个判定；平台不受支持或声明畸形时抛出。 */
  assertPlatform(platforms: unknown, platform: string): void
}

export interface CompatInput {
  /** 待安装版本的原始 package.json；读不到时为 null。 */
  manifest: Record<string, unknown> | null
  manifestError?: string
  source: 'npm' | 'github'
  /** 官方插件管理器对同一规格的检查结果；服务不可用时为 null。 */
  inspection?: HostInspection | null
  inspectionError?: string
  exemptions?: Readonly<Record<string, readonly string[]>>
  /** Editor 策展收录的包名。 */
  curated: ReadonlySet<string>
  /** 策展实测所基于的钉住 DSH 版本。 */
  pinnedDshVersion: string
  platform?: string
}

export type CompatReport = {
  verdict: CompatVerdict
  summary: string
  package: { name: string | null; version: string | null }
  runtimeVersion: string
  pinnedDshVersion: string
  host: {
    status: 'accepted' | 'refused' | 'unavailable'
    kind: string | null
    problem: string | null
    reason: string | null
    requirements: Record<string, string> | null
    exempted: boolean | null
    platform: string
  }
  editor: { curated: boolean; toolInserts: string[]; clientDeclared: boolean; editorDeclared: boolean }
  findings: CompatFinding[]
}

const object = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value)
const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error))
const requirementsText = (requirements: Record<string, string>): string =>
  Object.entries(requirements).map(([key, range]) => `${key}=${range}`).join('，')

export function evaluateCompatibility(input: CompatInput, host: CompatHost): CompatReport {
  const findings: CompatFinding[] = []
  const platform = input.platform ?? process.platform
  const runtimeVersion = host.runtimeVersion()
  const manifest = input.manifest
  const summary = manifest ? summarizeManifest(manifest) : null
  const inspection = input.inspection ?? null
  const accepted = inspection?.status === 'accepted' ? inspection : null
  const refused = inspection?.status === 'refused' ? inspection : null
  const name = summary?.name ?? accepted?.name ?? null
  const version = summary?.version ?? accepted?.version ?? null
  const curated = name !== null && input.curated.has(name)
  let issue: RequirementIssue | undefined
  let bundleMissing = false

  if (!manifest || !summary) {
    findings.push({
      level: 'warning', code: 'manifest-unavailable',
      message: `读不到待安装版本的 package.json（${input.manifestError ?? '原因未知'}）；无法核对 DSH 版本要求与 Editor 侧声明。`,
    })
  } else {
    bundleMissing = !summary.bundleDeclared
    if (bundleMissing) {
      findings.push({ level: 'blocker', code: 'not-a-bundle', message: 'package.json 没有声明 dsh.bundle，不是 DSH 插件包。' })
    }
    try {
      issue = host.evaluateRequirements(manifest, input.exemptions ?? {})
    } catch (error) {
      findings.push({
        level: 'blocker', code: 'invalid-manifest',
        message: `清单的 engines 或 peerDependencies 无法解析（${messageOf(error)}）；官方插件管理器安装时会报错。`,
      })
    }
    if (issue && !issue.exempted) {
      findings.push({
        level: 'blocker', code: 'incompatible-dsh-version',
        message: `插件声明的 DSH 版本要求不满足当前 DSH ${runtimeVersion}（${requirementsText(issue.requirements)}）；官方插件管理器会拒绝安装。`,
      })
    } else if (issue) {
      findings.push({
        level: 'warning', code: 'version-exempted',
        message: `插件声明的 DSH 版本要求不满足当前 DSH ${runtimeVersion}（${requirementsText(issue.requirements)}），但作者已为这个版本组合开启豁免；存在崩溃与数据丢失风险。`,
      })
    }
    const dsh = object(manifest.dsh) ? manifest.dsh : {}
    const bundle = object(dsh.bundle) ? dsh.bundle : {}
    try {
      host.assertPlatform(bundle.platforms, platform)
    } catch (error) {
      const unsupported = error instanceof Error && error.name === 'UnsupportedBundlePlatformError'
      findings.push({
        level: 'blocker', code: 'unsupported-platform',
        message: unsupported
          ? `插件不支持当前平台 ${platform}（${messageOf(error)}）。`
          : `dsh.bundle.platforms 声明无效（${messageOf(error)}）；官方插件管理器安装时会报错。`,
      })
    }
    if (name !== null && RETIRED_PLUGIN_PACKAGES.has(name)) {
      findings.push({ level: 'blocker', code: 'retired-in-editor', message: '该插件在 DSH Editor 中已退役，写作搭档不再使用它。' })
    }
    if (name !== null && (CORE_PLUGIN_BUNDLE_NAMES.has(name) || REQUIRED_CORE_BUNDLES.has(name))) {
      findings.push({ level: 'blocker', code: 'core-package', message: '该包随 Editor 发行内置，不需要也不能作为插件安装。' })
    }
    if (curated) {
      // 策展实测覆盖的是 npm 发布的包；仓库提交（可能是 fork 或改动过的代码）没有实测过。
      if (input.source === 'github') {
        findings.push({ level: 'info', code: 'curated', message: 'Editor 策展收录的是 npm 发布的这个包；这个 GitHub 提交未经实测。' })
      } else {
        findings.push(runtimeVersion === input.pinnedDshVersion
          ? { level: 'info', code: 'curated', message: 'Editor 策展收录：已在钉住的 DSH 桌面版实测安装并启用，写作搭档能用上。' }
          : { level: 'warning', code: 'curated-stale', message: `Editor 策展收录时的实测基于 DSH ${input.pinnedDshVersion}，当前运行 ${runtimeVersion}；需要重新实测。` })
      }
    }
    if (summary.editorToolInserts.length > 0) {
      findings.push({
        level: 'info', code: 'editor-tool-inserts',
        message: `声明了写作预设工具入口（${summary.editorToolInserts.join('、')}）与 ./tools 导出；安装并启用对应条目后写作预设会收录它，入口文件是否存在以安装结果为准。`,
      })
    } else {
      findings.push({
        level: 'info', code: 'no-editor-tool-inserts',
        message: '未声明写作预设工具入口（dshEditor.inserts）；工具能否到达写作搭档要装后实测。',
      })
    }
    if (summary.clientDeclared) {
      findings.push({
        level: 'info', code: 'client-declared',
        message: '带网页配置界面：注册到 plugins.* 配置槽位的表单会出现在 Editor 的插件详情页；挂到官方界面其他位置的部分不会出现。',
      })
    }
    if (summary.deprecated) {
      findings.push({ level: 'warning', code: 'deprecated', message: `npm 标记该版本已弃用：${summary.deprecated}` })
    }
    if (input.source === 'github' && summary.hasPrepareScript) {
      findings.push({ level: 'warning', code: 'prepare-script', message: '仓库带 prepare 脚本；从 GitHub 安装需要作者批准构建脚本。' })
    }
  }

  if (input.source === 'npm' && accepted && accepted.version && version && accepted.version !== version) {
    findings.push({
      level: 'warning', code: 'registry-mismatch',
      message: `官方插件管理器解析到的版本是 ${accepted.version}，公共注册表读到的是 ${version}；清单检查与 install.spec 都以后者为准。`,
    })
  }
  if (refused) {
    if (refused.problem === 'already-installed') {
      findings.push({ level: 'info', code: 'already-installed', message: '该包已安装；请作者在「设置 → 插件」中启用或配置，不要重复安装。' })
    } else if (input.source === 'github') {
      // 官方 inspect 对 git 规格只做形式检查，不读交给作者的那个钉住提交；它的拒绝不构成阻断。
      findings.push({
        level: 'warning', code: 'host-undecided',
        message: `官方插件管理器对 GitHub 规格只做形式检查，这次没有通过（${refused.problem}：${refused.reason}）；主机侧结论以安装对话框为准。`,
      })
    } else if (['invalid-spec', 'not-a-package', 'not-a-bundle'].includes(refused.problem)) {
      if (!(bundleMissing && refused.problem === 'not-a-bundle')) {
        findings.push({ level: 'blocker', code: 'host-refused', message: `官方插件管理器会拒绝这个规格：${refused.reason}` })
      }
    } else {
      findings.push({
        level: 'warning', code: 'host-undecided',
        message: `官方插件管理器暂时无法裁决（${refused.problem}：${refused.reason}）；主机侧结论以安装对话框为准。`,
      })
    }
  } else if (!inspection) {
    findings.push({
      level: 'info', code: 'host-inspection-unavailable',
      message: input.inspectionError
        ? `官方插件管理器检查未完成（${input.inspectionError}）；主机侧裁决以安装对话框为准。`
        : '当前组合没有官方插件管理器服务；主机侧裁决以安装对话框为准。',
    })
  }
  if (input.source === 'github') {
    findings.push({
      level: 'info', code: 'github-source',
      message: 'GitHub 规格的版本与平台要求由官方插件管理器在安装后裁决；这里只做清单层面的检查。',
    })
  }

  const blockers = findings.filter(finding => finding.level === 'blocker')
  const installed = refused?.problem === 'already-installed'
  // 「兼容」只给策展实测过的 npm 包：清单可读、运行版本就是实测版本、且没有未满足的版本要求。
  const verified = curated && input.source === 'npm' && manifest !== null && issue === undefined && runtimeVersion === input.pinnedDshVersion
  const verdict: CompatVerdict = blockers.length > 0 ? 'incompatible' : verified ? 'compatible' : 'unverified'
  const summaryText = verdict === 'incompatible'
    ? `与 DSH Editor 不兼容：${blockers[0]?.message ?? ''}`
    : verdict === 'compatible'
      ? (installed ? 'Editor 已实测兼容；该包已安装，无需再装。' : 'Editor 已实测兼容，可以请作者安装。')
      : '未发现静态阻断，但 Editor 未实测；安装后需确认写作搭档能用上。'

  return {
    verdict,
    summary: summaryText,
    package: { name, version },
    runtimeVersion,
    pinnedDshVersion: input.pinnedDshVersion,
    host: {
      status: inspection ? inspection.status : 'unavailable',
      kind: accepted?.kind ?? null,
      problem: refused?.problem ?? null,
      reason: refused?.reason ?? null,
      requirements: issue ? issue.requirements : null,
      exempted: issue ? issue.exempted : null,
      platform,
    },
    editor: {
      curated,
      toolInserts: summary?.editorToolInserts ?? [],
      clientDeclared: summary?.clientDeclared ?? false,
      editorDeclared: summary?.editorDeclared ?? false,
    },
    findings,
  }
}
