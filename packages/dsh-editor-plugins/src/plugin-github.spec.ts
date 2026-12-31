import { describe, expect, it } from 'vitest'
import { API_ROOT, GitHubClient, GitHubError, cleanPath, cleanRef, parseRepo } from './plugin-github.ts'

const reply = (body: unknown, init: ResponseInit = {}) => new Response(JSON.stringify(body), { headers: { 'content-type': 'application/json' }, ...init })
const file = (value: unknown) => ({ type: 'file', encoding: 'base64', content: Buffer.from(JSON.stringify(value)).toString('base64') })
const sha = 'a'.repeat(40)
const repo = (fullName: string, extra: Record<string, unknown> = {}) => ({
  full_name: fullName, default_branch: 'main', description: '示例插件', topics: ['dsh-plugin'], stargazers_count: 12,
  pushed_at: '2026-01-01T00:00:00Z', archived: false, disabled: false, license: { spdx_id: 'MIT' }, ...extra,
})

function client(routes: (url: string) => Response) {
  const calls: string[] = []
  const github = new GitHubClient({
    fetcher: (async (url: string | URL | Request) => { calls.push(String(url)); return routes(String(url)) }) as typeof fetch,
  })
  return { github, calls }
}

describe('GitHub plugin client', () => {
  it('parses repository, path and ref forms strictly', () => {
    expect(parseRepo('sample/dsh-example')).toEqual({ owner: 'sample', name: 'dsh-example' })
    expect(parseRepo('github:sample/dsh-example')).toEqual({ owner: 'sample', name: 'dsh-example' })
    expect(parseRepo('https://github.com/sample/dsh-example.git/')).toEqual({ owner: 'sample', name: 'dsh-example' })
    for (const bad of ['', 'sample', 'sample/dsh-example/tree/main', '../etc', 'sample/..', 'https://example.com/sample/dsh-example']) {
      expect(() => parseRepo(bad)).toThrow()
    }
    expect(cleanPath(' /plugins/dsh-example/ ')).toBe('plugins/dsh-example')
    expect(cleanPath(undefined)).toBe('')
    for (const bad of ['../x', 'plugins//x', 'plugins/./x', 'plugins/x y', 'a'.repeat(201)]) {
      expect(() => cleanPath(bad)).toThrow()
    }
    expect(cleanRef('v1.2.0')).toBe('v1.2.0')
    expect(cleanRef(undefined)).toBeUndefined()
    for (const bad of ['', 'feature branch', 'a..b', '-x', 'x/', 'refs/@{x}', 'a'.repeat(129)]) {
      expect(() => cleanRef(bad)).toThrow()
    }
  })

  it('searches repositories anonymously, strips qualifiers and keeps only DSH candidates', async () => {
    const items: Record<string, unknown>[] = Array.from({ length: 8 }, (_, index) => ({
      full_name: `acme/dsh-tool-${index}`, description: 'x', stargazers_count: index, topics: [], default_branch: 'main',
    }))
    items[2] = { full_name: 'acme/topic-tool', description: '', stargazers_count: 3, topics: ['dsh-plugin'], default_branch: 'main' }
    items[3] = { full_name: 'acme/unrelated', description: 'nothing', stargazers_count: 0, topics: ['writing'], default_branch: 'main' }
    items[4] = { full_name: 'acme/dsh-tool-4', description: 'x', stargazers_count: 4, topics: [], default_branch: 'main' }
    const { github, calls } = client(url => reply({ total_count: 8, items }))
    const result = await github.searchRepos({ query: 'memory "inject"', offset: 2, limit: 3 })
    expect(decodeURIComponent(calls[0]!)).toContain('memory inject dsh in:name,description,topics')
    expect(calls[0]).toContain('per_page=100&page=1')
    expect(result.results.map(row => row.name)).toEqual(['acme/topic-tool', 'acme/dsh-tool-4'])
    expect(result).toMatchObject({ transport: 'anonymous', total: 8, offset: 2, nextOffset: 5 })
    await expect(github.searchRepos({ query: 'x', offset: 1000 })).rejects.toThrow(/整数/)
  })

  it('pins a repository to a commit and reads both manifests at that commit', async () => {
    const packageJson = { name: '@sample/dsh-example', version: '1.0.0', dsh: { bundle: { patch: './cordis.patch.yml' } }, scripts: { prepare: 'node prepare.mjs' } }
    const pluginManifest = { id: 'example', engines: { dsh: '>=0.2.0' }, contributes: { tools: ['a', 1, 'b'] } }
    const { github, calls } = client(url => {
      if (url.endsWith('/repos/sample/dsh-example')) return reply(repo('sample/dsh-example'))
      if (url.includes('/commits/main')) return reply({ sha, commit: { committer: { date: '2026-02-01T00:00:00Z' } } })
      if (url.includes(`/contents/plugins/dsh-example/package.json?ref=${sha}`)) return reply(file(packageJson))
      if (url.includes(`/contents/plugins/dsh-example/dsh.plugin.json?ref=${sha}`)) return reply(file(pluginManifest))
      return new Response('missing', { status: 404 })
    })
    const result = await github.fetchPlugin({ repo: 'sample/dsh-example', path: 'plugins/dsh-example' })
    expect(result).toMatchObject({
      transport: 'anonymous',
      repository: { fullName: 'sample/dsh-example', renamedFrom: null, defaultBranch: 'main', stars: 12, license: 'MIT', archived: false, disabled: false },
      resolved: { requestedRef: null, ref: 'main', sha, committedAt: '2026-02-01T00:00:00Z' },
      install: {
        pinned: `github:sample/dsh-example#${sha}&path:/plugins/dsh-example`,
        latest: 'github:sample/dsh-example#path:/plugins/dsh-example',
        requiresBuildAllowance: true,
      },
    })
    expect(result.package).toMatchObject({ name: '@sample/dsh-example', version: '1.0.0', bundleDeclared: true, hasPrepareScript: true })
    expect(result.pluginManifest).toEqual({ id: 'example', engines: { dsh: '>=0.2.0' }, tools: ['a', 'b'] })
    expect(calls.every(url => url.startsWith(API_ROOT))).toBe(true)
  })

  it('treats a missing manifest as absent and reports a renamed repository', async () => {
    const { github } = client(url => {
      if (url.endsWith('/repos/old/dsh-example')) return reply(repo('new/dsh-example'))
      if (url.includes('/commits/')) return reply({ sha, commit: { committer: {} } })
      if (url.includes('/contents/package.json')) return reply(file({ name: 'dsh-example', version: '1.0.0' }))
      return new Response('missing', { status: 404 })
    })
    const result = await github.fetchPlugin({ repo: 'old/dsh-example' })
    expect(result.repository).toMatchObject({ fullName: 'new/dsh-example', renamedFrom: 'old/dsh-example' })
    expect(result.resolved).toMatchObject({ committedAt: null })
    expect(result.pluginManifest).toBeNull()
    expect(result.package).toMatchObject({ name: 'dsh-example', bundleDeclared: false, hasPrepareScript: false })
    expect(result.install).toMatchObject({ pinned: `github:new/dsh-example#${sha}`, latest: 'github:new/dsh-example', requiresBuildAllowance: false })
  })

  it('classifies GitHub failures instead of returning partial data', async () => {
    const cases: [() => Response, string, RegExp][] = [
      [() => new Response('', { status: 404 }), 'not-found', /404/],
      [() => new Response('', { status: 301, headers: { location: 'https://api.github.com/repos/new/dsh-example' } }), 'redirect', /new\/dsh-example/],
      [() => new Response('', { status: 403, headers: { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': '1700000000' } }), 'rate-limit', /2023-11-14T22:13:20.000Z/],
      [() => new Response('', { status: 403 }), 'http', /HTTP 403/],
      [() => new Response('<html>', { headers: { 'content-type': 'text/html' } }), 'invalid', /没有返回 JSON/],
      [() => new Response('{oops', { headers: { 'content-type': 'application/json' } }), 'invalid', /JSON 无效/],
    ]
    for (const [route, kind, message] of cases) {
      const { github } = client(() => route())
      const error = await github.searchRepos({ query: 'x' }).catch((reason: unknown) => reason)
      expect(error).toBeInstanceOf(GitHubError)
      expect((error as GitHubError).kind).toBe(kind)
      expect((error as GitHubError).message).toMatch(message)
    }
  })

  it('refuses directory listings, oversized inline content and invalid file JSON', async () => {
    const base = (contents: () => Response) => client(url => {
      if (url.endsWith('/repos/sample/dsh-example')) return reply(repo('sample/dsh-example'))
      if (url.includes('/commits/')) return reply({ sha, commit: {} })
      if (url.includes('/contents/package.json')) return contents()
      return new Response('', { status: 404 })
    })
    await expect(base(() => reply([])).github.fetchPlugin({ repo: 'sample/dsh-example' })).rejects.toThrow(/是目录/)
    await expect(base(() => reply({ type: 'file', encoding: 'none', content: 'x' })).github.fetchPlugin({ repo: 'sample/dsh-example' })).rejects.toThrow(/1 MB/)
    await expect(base(() => reply({ type: 'file', encoding: 'base64', content: Buffer.from('{oops').toString('base64') })).github.fetchPlugin({ repo: 'sample/dsh-example' }))
      .rejects.toThrow(/不是有效的 JSON/)
  })

  it('never sends credentials and never follows redirects', async () => {
    const seen: RequestInit[] = []
    const github = new GitHubClient({
      fetcher: (async (_url: string | URL | Request, options?: RequestInit) => {
        seen.push(options ?? {})
        return reply({ total_count: 0, items: [] })
      }) as typeof fetch,
    })
    await github.searchRepos({ query: 'x' })
    expect(seen[0]).toMatchObject({ redirect: 'manual', credentials: 'omit' })
  })

  it('caller cancellation and disposal abort GitHub requests', async () => {
    for (const stop of ['caller', 'dispose']) {
      let started!: () => void
      const ready = new Promise<void>(resolve => { started = resolve })
      const github = new GitHubClient({
        fetcher: ((_url: string, options?: RequestInit) => new Promise<Response>((_resolve, reject) => {
          options?.signal?.addEventListener('abort', () => reject(options.signal?.reason), { once: true })
          started()
        })) as typeof fetch,
      })
      const caller = new AbortController()
      const pending = github.searchRepos({ query: 'x' }, caller.signal)
      const rejected = expect(pending).rejects.toThrow()
      await ready
      if (stop === 'caller') caller.abort(); else github.dispose()
      await rejected
    }
  })
})
