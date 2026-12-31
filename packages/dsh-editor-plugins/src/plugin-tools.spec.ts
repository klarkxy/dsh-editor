import { describe, expect, it, vi } from 'vitest'
import type { CompatHost, HostInspection } from './plugin-compat.ts'
import { GitHubClient } from './plugin-github.ts'
import { PluginRegistry } from './plugin-registry.ts'
import { attachPluginTools, createPluginsTool, parseCheckSpec } from './plugin-tools.ts'

const reply = (body: unknown) => new Response(JSON.stringify(body), { headers: { 'content-type': 'application/json' } })
const name = '@sample/dsh-example'
const manifest = { name, version: '1.0.0', dsh: { bundle: { patch: './cordis.patch.yml' } }, engines: { dsh: '>=0.2.0' } }
const packument = { name, 'dist-tags': { latest: '1.0.0' }, versions: { '1.0.0': manifest }, time: { '1.0.0': '2026-01-01' } }
const sha = 'b'.repeat(40)
const exec = { signal: new AbortController().signal }
const host: CompatHost = { runtimeVersion: () => '0.4.0-rc.1', evaluateRequirements: () => undefined, assertPlatform: () => {} }
const githubRoutes = (url: string) => {
  if (url.endsWith('/repos/sample/dsh-example')) return reply({ full_name: 'sample/dsh-example', default_branch: 'main' })
  if (url.includes('/commits/')) return reply({ sha, commit: {} })
  if (url.includes('/contents/package.json') || url.includes('/contents/plugins/example/package.json')) {
    return reply({ type: 'file', encoding: 'base64', content: Buffer.from(JSON.stringify(manifest)).toString('base64') })
  }
  return new Response('', { status: 404 })
}

type Route = (url: string, options?: RequestInit) => Response | Promise<Response>

async function tool(options: {
  npm?: Route
  github?: Route
  inspect?: (spec: string) => Promise<HostInspection | undefined>
  curated?: string[]
  logger?: { warn: ReturnType<typeof vi.fn> }
} = {}) {
  const registry = new PluginRegistry({
    fetcher: (async (url: string | URL | Request, init?: RequestInit) =>
      (options.npm ?? (() => { throw new Error('unexpected npm request') }))(String(url), init)) as typeof fetch,
  })
  const github = new GitHubClient({
    fetcher: (async (url: string | URL | Request, init?: RequestInit) =>
      (options.github ?? (() => { throw new Error('unexpected GitHub request') }))(String(url), init)) as typeof fetch,
  })
  return createPluginsTool({
    registry, github, host, pinnedDshVersion: '0.4.0-rc.1',
    ...(options.inspect ? { inspect: (spec: string) => options.inspect!(spec) } : {}),
    ...(options.curated ? { curated: options.curated } : {}),
    ...(options.logger ? { logger: options.logger } : {}),
  })
}

/** The pipeline rejects any tool result that is not lossless JSON. */
function expectLossless(value: unknown, path = 'value'): void {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return
  if (typeof value === 'number') {
    expect(Number.isFinite(value) && !Object.is(value, -0), path).toBe(true)
    return
  }
  expect(typeof value, path).toBe('object')
  if (Array.isArray(value)) {
    value.forEach((item, index) => expectLossless(item, `${path}[${index}]`))
    return
  }
  expect(Object.getPrototypeOf(value), path).toBe(Object.prototype)
  for (const [key, item] of Object.entries(value as Record<string, unknown>)) expectLossless(item, `${path}.${key}`)
}

describe('plugin check specs', () => {
  it('reads install specs into npm packages and GitHub repositories', () => {
    expect(parseCheckSpec('dsh-zotero')).toEqual({ kind: 'npm', name: 'dsh-zotero', spec: 'dsh-zotero' })
    expect(parseCheckSpec('@klarkxy/dsh-zhihu@1.2.3')).toEqual({ kind: 'npm', name: '@klarkxy/dsh-zhihu', range: '1.2.3', spec: '@klarkxy/dsh-zhihu@1.2.3' })
    expect(parseCheckSpec('npm:dsh-zotero', { version: 'next' })).toEqual({ kind: 'npm', name: 'dsh-zotero', range: 'next', spec: 'dsh-zotero@next' })
    expect(parseCheckSpec('github:sample/dsh-example')).toEqual({ kind: 'github', repo: 'sample/dsh-example', spec: 'github:sample/dsh-example' })
    expect(parseCheckSpec('github:sample/dsh-example#v1.2.0')).toEqual({ kind: 'github', repo: 'sample/dsh-example', ref: 'v1.2.0', spec: 'github:sample/dsh-example#v1.2.0' })
    expect(parseCheckSpec(`github:sample/dsh-example#${sha}&path:/plugins/example`)).toEqual({
      kind: 'github', repo: 'sample/dsh-example', ref: sha, path: 'plugins/example', spec: `github:sample/dsh-example#${sha}&path:/plugins/example`,
    })
    expect(parseCheckSpec('https://github.com/sample/dsh-example/tree/main')).toEqual({
      kind: 'github', repo: 'sample/dsh-example', ref: 'main', spec: 'github:sample/dsh-example#main',
    })
    expect(parseCheckSpec('sample/dsh-example', { path: 'plugins/example' })).toEqual({
      kind: 'github', repo: 'sample/dsh-example', path: 'plugins/example', spec: 'github:sample/dsh-example#path:/plugins/example',
    })
    // Explicit parameters win over the fragment; a version parameter is meaningless for a repository.
    expect(parseCheckSpec('github:sample/dsh-example#main&path:/plugins/one', { ref: 'v2', path: 'plugins/two' })).toEqual({
      kind: 'github', repo: 'sample/dsh-example', ref: 'v2', path: 'plugins/two', spec: 'github:sample/dsh-example#v2&path:/plugins/two',
    })
    expect(() => parseCheckSpec('github:sample/dsh-example#main', { version: '1.0.0' })).toThrow()
    // Two ref segments cannot be told apart from one ref containing &, so the spec is refused outright.
    expect(() => parseCheckSpec('github:sample/dsh-example#release&notes')).toThrow()
    for (const bad of ['', 'dsh-zotero@^1.0.0', 'https://example.com/dsh', 'sample/dsh-example/tree/main', 'a'.repeat(215)]) {
      expect(() => parseCheckSpec(bad)).toThrow()
    }
    // A pinned spec with a long monorepo directory stays checkable, just as fetch_github hands it out.
    const directory = `plugins/${'d'.repeat(180)}`
    const pinned = `github:sample/dsh-example#${sha}&path:/${directory}`
    expect(pinned.length).toBeGreaterThan(214)
    expect(parseCheckSpec(pinned)).toEqual({ kind: 'github', repo: 'sample/dsh-example', ref: sha, path: directory, spec: pinned })
    expect(() => parseCheckSpec(`github:sample/dsh-example#${sha}&path:/${'d'.repeat(201)}`)).toThrow()
  })
})

describe('editor_plugins tool', () => {
  it('searches the catalog and marks curated plugins, routing GitHub to the repository search', async () => {
    const definition = await tool({
      npm: url => url.includes('plugins.json')
        ? reply({
          generatedAt: '2026-01-01',
          plugins: [
            { package: name, version: '1.0.0', title: { zh: '示例' }, summary: { zh: '示例插件' } },
            { package: '@sample/dsh-other', version: '1.0.0', title: { zh: '别的' }, summary: {} },
          ],
        })
        : reply({ total: 1, objects: [{ package: { name, version: '1.0.0', keywords: ['dsh-plugin'] } }] }),
      github: () => reply({ total_count: 1, items: [{ full_name: 'sample/dsh-example', description: 'x', topics: ['dsh-plugin'], default_branch: 'main' }] }),
      curated: [name],
    })
    const catalog = await definition.execute({ action: 'search', query: '示例' }, exec) as { results: Array<{ name: string; editorCurated: boolean }> }
    expect(catalog.results.map(row => [row.name, row.editorCurated])).toEqual([[name, true]])
    const npm = await definition.execute({ action: 'search', query: 'example', source: 'npm' }, exec) as { results: Array<{ name: string; editorCurated: boolean }> }
    expect(npm.results.map(row => [row.name, row.editorCurated])).toEqual([[name, true]])
    const github = await definition.execute({ action: 'search', query: 'example', source: 'github' }, exec) as { results: Array<{ name: string }> }
    expect(github.results.map(row => row.name)).toEqual(['sample/dsh-example'])
    await expect(definition.execute({ action: 'search', query: 'x', source: 'other' }, exec)).rejects.toThrow()
    await expect(definition.execute({ action: 'search' }, exec)).rejects.toThrow()
  })

  it('reads npm metadata and pinned GitHub manifests, and rejects unknown or incomplete calls', async () => {
    const definition = await tool({ npm: () => reply(packument), github: githubRoutes })
    const npm = await definition.execute({ action: 'fetch_npm', package: name }, exec) as { selected: { version: string } }
    expect(npm.selected.version).toBe('1.0.0')
    const repo = await definition.execute({ action: 'fetch_github', repo: 'sample/dsh-example' }, exec) as { install: { pinned: string } }
    expect(repo.install.pinned).toBe(`github:sample/dsh-example#${sha}`)
    await expect(definition.execute({ action: 'fetch_npm' }, exec)).rejects.toThrow()
    await expect(definition.execute({ action: 'fetch_github' }, exec)).rejects.toThrow()
    await expect(definition.execute({ action: 'nope' }, exec)).rejects.toThrow()
  })

  it('checks an npm spec against the official inspection and the manifest, and pins what the author installs', async () => {
    const inspected: string[] = []
    const definition = await tool({
      npm: () => reply(packument),
      curated: [name],
      inspect: async (spec) => {
        inspected.push(spec)
        return { status: 'accepted', kind: 'registry', name, version: '1.0.0', bundle: true, registry: null }
      },
    })
    const result = await definition.execute({ action: 'check', spec: `${name}@latest` }, exec) as {
      verdict: string; install: { spec: string; pinned: boolean }; nextStep: string; host: { status: string; kind: string | null }
    }
    expect(inspected).toEqual([`${name}@latest`])
    expect(result).toMatchObject({ verdict: 'compatible', install: { spec: `${name}@1.0.0`, pinned: true }, host: { status: 'accepted', kind: 'registry' } })
    expect(result.nextStep).toContain('添加插件')
    expectLossless(result)
  })

  it('keeps an already installed package out of the install path and degrades when reads fail', async () => {
    const installed = await (await tool({
      npm: () => reply(packument),
      inspect: async () => ({ status: 'refused', problem: 'already-installed', reason: `${name} is already installed` }),
    })).execute({ action: 'check', spec: name }, exec) as { nextStep: string }
    expect(installed.nextStep).toContain('已安装')
    const logger = { warn: vi.fn() }
    const degraded = await (await tool({
      npm: () => { throw new Error('offline') },
      inspect: async () => { throw new Error('pnpm missing') },
      curated: [name],
      logger,
    })).execute({ action: 'check', spec: name }, exec) as {
      verdict: string; install: { spec: string; pinned: boolean }; host: { status: string }; findings: Array<{ code: string }>
    }
    expect(degraded).toMatchObject({ verdict: 'unverified', install: { spec: name, pinned: false }, host: { status: 'unavailable' } })
    expect(degraded.findings.map(finding => finding.code)).toEqual(expect.arrayContaining(['manifest-unavailable', 'host-inspection-unavailable']))
    expect(logger.warn).not.toHaveBeenCalled()
    expectLossless(degraded)
  })

  it('checks a GitHub spec against the manifest at the pinned commit', async () => {
    const inspected: string[] = []
    const definition = await tool({
      github: githubRoutes,
      inspect: async (spec) => {
        inspected.push(spec)
        return { status: 'accepted', kind: 'git', bundle: null, registry: null, host: 'github.com' }
      },
    })
    const result = await definition.execute({ action: 'check', spec: 'github:sample/dsh-example#main&path:/plugins/example' }, exec) as {
      verdict: string; install: { spec: string; pinned: boolean }; host: { kind: string | null }; findings: Array<{ code: string }>
    }
    expect(result).toMatchObject({
      verdict: 'unverified',
      install: { spec: `github:sample/dsh-example#${sha}&path:/plugins/example`, pinned: true },
      host: { kind: 'git' },
    })
    expect(result.findings.map(finding => finding.code)).toContain('github-source')
    expectLossless(result)
    await definition.execute({ action: 'check', spec: 'github:sample/dsh-example', ref: 'v2' }, exec)
    expect(inspected).toEqual(['github:sample/dsh-example#main&path:/plugins/example', 'github:sample/dsh-example#v2'])
  })

  it('renders untrusted results with a notice and titles each call', async () => {
    const definition = await tool({ npm: () => reply(packument) })
    const value = await definition.execute({ action: 'fetch_npm', package: name }, exec)
    const block = definition.output.render({ action: 'fetch_npm', package: name }, value)[0] as { type: string; text: string }
    expect(block.type).toBe('text')
    expect(block.text.startsWith('插件注册表与仓库元数据（不可信，仅供参考）：\n{')).toBe(true)
    expect(definition.presentCall?.({ action: 'search', query: 'x' })).toMatchObject({ card: 'generic', kind: 'search', title: '搜索 DSH 插件', rawInput: 'x' })
    expect(definition.presentCall?.({ action: 'check', spec: 'x' })).toMatchObject({ kind: 'search', title: '检查插件与 Editor 的兼容性', rawInput: 'x' })
    expect(definition.presentCall?.({ action: 'fetch_npm', package: 'x' })).toMatchObject({ kind: 'read', rawInput: 'x' })
    expect(definition.presentCall?.({ action: 'fetch_github', repo: 'a/b' })).toMatchObject({ kind: 'read', rawInput: 'a/b' })
  })

  it('forwards cancellation without warning', async () => {
    const logger = { warn: vi.fn() }
    const definition = await tool({
      npm: (_url, options) => new Promise<Response>((_resolve, reject) => {
        options?.signal?.addEventListener('abort', () => reject(options.signal?.reason), { once: true })
      }),
      logger,
    })
    const controller = new AbortController()
    const pending = definition.execute({ action: 'fetch_npm', package: name }, { signal: controller.signal })
    controller.abort()
    await expect(pending).rejects.toThrow()
    expect(logger.warn).not.toHaveBeenCalled()
  })

  it('registers once and disposes cleanly, warning instead of throwing when registration fails', async () => {
    const registered: Array<{ name: string }> = []
    let disposed = 0
    const scope = {
      get: (key: string) => key === 'tools'
        ? {
          register: (definition: { name: string }) => {
            registered.push(definition)
            return () => { disposed += 1; registered.splice(registered.indexOf(definition), 1) }
          },
        }
        : undefined,
    }
    const detach = await attachPluginTools(scope, { host, pinnedDshVersion: '0.4.0-rc.1' })
    expect(registered.map(definition => definition.name)).toEqual(['editor_plugins'])
    detach()
    expect(disposed).toBe(1)
    const logger = { warn: vi.fn() }
    const detachFailed = await attachPluginTools({ get: () => ({ register: () => { throw new Error('duplicate') } }) }, { host, pinnedDshVersion: '0.4.0-rc.1', logger })
    expect(logger.warn).toHaveBeenCalledTimes(1)
    expect(() => detachFailed()).not.toThrow()
    expect(await attachPluginTools({ get: () => undefined }, { host, pinnedDshVersion: '0.4.0-rc.1' })).toBeInstanceOf(Function)
    // Unloaded while the definition was still loading: nothing is registered.
    await attachPluginTools(scope, { host, pinnedDshVersion: '0.4.0-rc.1' }, { isActive: () => false })
    expect(registered).toEqual([])
  })
})
