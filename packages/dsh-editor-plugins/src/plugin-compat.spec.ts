import { readFile } from 'node:fs/promises'
import { describe, expect, it } from 'vitest'
import { PINNED_DSH_VERSION, evaluateCompatibility, type CompatHost, type CompatInput, type HostInspection } from './plugin-compat.ts'

const name = '@sample/dsh-example'
const bundle = (extra: Record<string, unknown> = {}) => ({ name, version: '1.0.0', dsh: { bundle: { patch: './cordis.patch.yml' } }, ...extra })
const accepted: HostInspection = { status: 'accepted', kind: 'registry', name, version: '1.0.0', bundle: true, registry: null }

function host(options: { runtime?: string; unmet?: Record<string, string>; exempted?: boolean; requirementsError?: Error; platformError?: Error } = {}): CompatHost {
  const runtime = options.runtime ?? PINNED_DSH_VERSION
  return {
    runtimeVersion: () => runtime,
    evaluateRequirements: () => {
      if (options.requirementsError) throw options.requirementsError
      return options.unmet
        ? { name, version: '1.0.0', runtimeVersion: runtime, requirements: options.unmet, exempted: options.exempted ?? false }
        : undefined
    },
    assertPlatform: () => { if (options.platformError) throw options.platformError },
  }
}

const input = (overrides: Partial<CompatInput> = {}): CompatInput => ({
  manifest: bundle(), source: 'npm', inspection: accepted, curated: new Set([name]),
  pinnedDshVersion: PINNED_DSH_VERSION, platform: 'win32', ...overrides,
})
const codes = (report: { findings: { code: string }[] }) => report.findings.map(finding => finding.code)

describe('plugin compatibility', () => {
  it('accepts a curated plugin only on the pinned runtime with no unmet requirement', () => {
    const report = evaluateCompatibility(input(), host())
    expect(report.verdict).toBe('compatible')
    expect(report.summary).toContain('已实测兼容')
    expect(codes(report)).toEqual(['curated', 'no-editor-tool-inserts'])
    expect(report).toMatchObject({
      package: { name, version: '1.0.0' },
      runtimeVersion: PINNED_DSH_VERSION,
      host: { status: 'accepted', kind: 'registry', problem: null, reason: null, requirements: null, exempted: null, platform: 'win32' },
      editor: { curated: true, toolInserts: [], clientDeclared: false, editorDeclared: false },
    })
  })

  it('never calls a plugin compatible without a curated desktop run', () => {
    expect(evaluateCompatibility(input({ curated: new Set() }), host()).verdict).toBe('unverified')
    const unreadable = evaluateCompatibility(input({ curated: new Set(), manifest: null, manifestError: 'offline' }), host())
    expect(unreadable).toMatchObject({ verdict: 'unverified', host: { status: 'accepted' } })
    expect(codes(unreadable)).toContain('manifest-unavailable')
    // Curation verified the published npm package, not a repository commit that carries its name.
    const fromGitHub = evaluateCompatibility(input({ source: 'github' }), host())
    expect(fromGitHub.verdict).toBe('unverified')
    expect(fromGitHub.findings.find(finding => finding.code === 'curated')?.message).toContain('GitHub 提交未经实测')
  })

  it('blocks unmet DSH version requirements and reports the exemption state', () => {
    const blocked = evaluateCompatibility(input(), host({ unmet: { 'engines.dsh': '>=0.5.0' } }))
    expect(blocked.verdict).toBe('incompatible')
    expect(codes(blocked)).toContain('incompatible-dsh-version')
    expect(blocked.host).toMatchObject({ requirements: { 'engines.dsh': '>=0.5.0' }, exempted: false })
    expect(blocked.summary).toContain('engines.dsh=>=0.5.0')
    const exempted = evaluateCompatibility(input(), host({ unmet: { 'engines.dsh': '>=0.5.0' }, exempted: true }))
    expect(exempted.verdict).toBe('unverified')
    expect(codes(exempted)).toContain('version-exempted')
  })

  it('blocks malformed requirements, unsupported platforms and non-bundles', () => {
    const malformed = evaluateCompatibility(input(), host({ requirementsError: new Error('Plugin manifest engines.dsh must be a string') }))
    expect(malformed.verdict).toBe('incompatible')
    expect(codes(malformed)).toContain('invalid-manifest')
    const unsupported = evaluateCompatibility(input(), host({
      platformError: Object.assign(new Error('Bundle supports Host platforms darwin; the DSH Host is running win32'), { name: 'UnsupportedBundlePlatformError' }),
    }))
    expect(unsupported.verdict).toBe('incompatible')
    expect(unsupported.findings.find(finding => finding.code === 'unsupported-platform')?.message).toContain('不支持当前平台')
    const badPlatforms = evaluateCompatibility(input(), host({ platformError: new Error('dsh.bundle.platforms must be a nonempty list of Node platform names or wsl') }))
    expect(badPlatforms.findings.find(finding => finding.code === 'unsupported-platform')?.message).toContain('声明无效')
    const plain = evaluateCompatibility(input({ manifest: { name, version: '1.0.0' } }), host())
    expect(plain.verdict).toBe('incompatible')
    expect(codes(plain)).toContain('not-a-bundle')
  })

  it('blocks packages the Editor retired or ships itself', () => {
    const retired = evaluateCompatibility(input({ manifest: bundle({ name: '@klarkxy/dsh-memory' }), inspection: null }), host())
    expect(retired.verdict).toBe('incompatible')
    expect(codes(retired)).toContain('retired-in-editor')
    const core = evaluateCompatibility(input({ manifest: bundle({ name: 'dsh-editor-shell' }), inspection: null }), host())
    expect(core.verdict).toBe('incompatible')
    expect(codes(core)).toContain('core-package')
  })

  it('keeps host refusals apart from compatibility', () => {
    const installed = evaluateCompatibility(input({
      inspection: { status: 'refused', problem: 'already-installed', reason: `${name} is already installed` },
    }), host())
    expect(installed.verdict).toBe('compatible')
    expect(codes(installed)).toContain('already-installed')
    expect(installed.summary).toContain('已安装')
    const invalid = evaluateCompatibility(input({
      inspection: { status: 'refused', problem: 'invalid-spec', reason: 'not a package name the registry accepts' },
    }), host())
    expect(invalid.verdict).toBe('incompatible')
    expect(codes(invalid)).toContain('host-refused')
    const undecided = evaluateCompatibility(input({
      curated: new Set(), inspection: { status: 'refused', problem: 'unknown', reason: 'pnpm view timed out' },
    }), host())
    expect(undecided.verdict).toBe('unverified')
    expect(codes(undecided)).toContain('host-undecided')
    const noManager = evaluateCompatibility(input({ curated: new Set(), inspection: null }), host())
    expect(noManager.host.status).toBe('unavailable')
    expect(codes(noManager)).toContain('host-inspection-unavailable')
    // The official inspection of a git spec never reads the pinned commit, so its refusal cannot block.
    const gitRefused = evaluateCompatibility(input({
      curated: new Set(), source: 'github',
      inspection: { status: 'refused', problem: 'not-a-bundle', reason: 'x declares no dsh.bundle' },
    }), host())
    expect(gitRefused.verdict).toBe('unverified')
    expect(codes(gitRefused)).toContain('host-undecided')
    expect(codes(gitRefused)).not.toContain('host-refused')
    const failed = evaluateCompatibility(input({ curated: new Set(), inspection: null, inspectionError: 'boom' }), host())
    expect(failed.findings.find(finding => finding.code === 'host-inspection-unavailable')?.message).toContain('boom')
    // A manifest without a bundle is reported once even when the manager refuses it too.
    const both = evaluateCompatibility(input({
      manifest: { name: 'x', version: '1.0.0' },
      inspection: { status: 'refused', problem: 'not-a-bundle', reason: 'x declares no dsh.bundle' },
    }), host())
    expect(codes(both).filter(code => code === 'not-a-bundle' || code === 'host-refused')).toEqual(['not-a-bundle'])
  })

  it('reports Editor-side signals without turning them into a verdict', () => {
    const signals = evaluateCompatibility(input({
      curated: new Set(),
      source: 'github',
      manifest: bundle({
        dsh: { bundle: { patch: './cordis.patch.yml' }, client: { platform: 'web' } },
        dshEditor: { entries: [{ id: 'example' }], inserts: [{ id: 'example-tools', name: `${name}/tools`, requires: ['example'] }] },
        exports: { './tools': './lib/tools.js' },
        deprecated: 'use 2.x',
        scripts: { prepare: 'node prepare.mjs' },
      }),
    }), host())
    expect(signals.verdict).toBe('unverified')
    expect(codes(signals)).toEqual(['editor-tool-inserts', 'client-declared', 'deprecated', 'prepare-script', 'github-source'])
    expect(signals.editor).toEqual({ curated: false, toolInserts: ['example-tools'], clientDeclared: true, editorDeclared: true })
  })

  it('downgrades a curated plugin when the runtime moved and flags a registry mismatch', () => {
    const stale = evaluateCompatibility(input(), host({ runtime: '0.5.0' }))
    expect(stale.verdict).toBe('unverified')
    expect(codes(stale)).toContain('curated-stale')
    const mismatch = evaluateCompatibility(input({ curated: new Set(), inspection: { ...accepted, version: '1.1.0' } }), host())
    expect(codes(mismatch)).toContain('registry-mismatch')
    // A git inspection carries no registry version to compare with.
    const gitVersion = evaluateCompatibility(input({ curated: new Set(), source: 'github', inspection: { ...accepted, kind: 'git', version: '1.1.0' } }), host())
    expect(codes(gitVersion)).not.toContain('registry-mismatch')
  })

  it('pins the verified runtime to the package peer dependencies', async () => {
    const manifest = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8')) as { peerDependencies: Record<string, string> }
    expect(manifest.peerDependencies['@deepseek-ai/dsh-app-boot']).toBe(PINNED_DSH_VERSION)
    expect(manifest.peerDependencies['@deepseek-ai/dsh-tools']).toBe(PINNED_DSH_VERSION)
  })
})
