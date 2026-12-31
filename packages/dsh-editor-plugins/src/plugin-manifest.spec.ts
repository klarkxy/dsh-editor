import { describe, expect, it } from 'vitest'
import { repositoryRef, summarizeManifest } from './plugin-manifest.ts'

describe('plugin manifest summary', () => {
  it('reads identity, DSH declarations and Editor declarations', () => {
    const summary = summarizeManifest({
      name: '@sample/dsh-example',
      version: '1.2.3',
      description: '示例',
      license: 'MIT',
      engines: { dsh: '>=0.2.0-rc.2', node: '>=22' },
      dependencies: { helper: '^1.0.0' },
      peerDependencies: { '@deepseek-ai/dsh-tools': '>=0.2.0-rc.2' },
      deprecated: 'use 2.x',
      homepage: 'https://example.com',
      repository: { type: 'git', url: 'git+https://github.com/sample/dsh-example.git', directory: 'plugins/example' },
      dsh: { bundle: { patch: './cordis.patch.yml', platforms: ['darwin', 'linux'] }, client: { platform: 'web' } },
      dshEditor: { role: 'feature', entries: [{ id: 'example' }], inserts: [{ id: 'example-tools', name: '@sample/dsh-example/tools', requires: ['example'] }] },
      exports: { '.': './lib/index.js', './tools': { import: './lib/tools.js' } },
      scripts: { prepare: 'node scripts/prepare.mjs' },
    })
    expect(summary).toMatchObject({
      name: '@sample/dsh-example', version: '1.2.3', description: '示例', license: 'MIT',
      engines: { dsh: '>=0.2.0-rc.2', node: '>=22' },
      dependencies: { helper: '^1.0.0' },
      peerDependencies: { '@deepseek-ai/dsh-tools': '>=0.2.0-rc.2' },
      deprecated: 'use 2.x', homepage: 'https://example.com/',
      bundleDeclared: true, bundlePatch: './cordis.patch.yml', bundlePlatforms: ['darwin', 'linux'],
      clientDeclared: true, editorDeclared: true, editorToolInserts: ['example-tools'],
      toolsExportDeclared: true, hasPrepareScript: true,
    })
    expect(summary.repository).toEqual({ url: 'https://github.com/sample/dsh-example', directory: 'plugins/example' })
  })

  it('keeps only tool inserts the writing preset would accept', () => {
    const inserts = (rows: unknown, extra: Record<string, unknown> = {}) =>
      summarizeManifest({
        name: '@sample/dsh-example',
        exports: { './tools': './lib/tools.js' },
        dshEditor: { entries: [{ id: 'example' }], inserts: rows },
        ...extra,
      }).editorToolInserts
    const declared = [{ id: 'example-tools', name: '@sample/dsh-example/tools' }]
    expect(inserts(declared)).toEqual(['example-tools'])
    expect(inserts([{ id: 'example-tools', name: '@sample/dsh-example/tools', requires: ['example'] }])).toEqual(['example-tools'])
    // requires must name declared entries
    expect(inserts([{ id: 'example-tools', name: '@sample/dsh-example/tools', requires: ['missing'] }])).toEqual([])
    expect(inserts([{ id: 'example-tools', name: '@sample/dsh-example/tools', requires: 'example' }])).toEqual([])
    // an entry cannot insert itself; reserved ids and other subpaths are not tool inserts
    expect(inserts([{ id: 'example', name: '@sample/dsh-example/tools' }])).toEqual([])
    expect(inserts([{ id: 'root', name: '@sample/dsh-example/tools' }])).toEqual([])
    expect(inserts([{ id: 'editor-preset-x', name: '@sample/dsh-example/tools' }])).toEqual([])
    expect(inserts([{ id: 'example-study', name: '@sample/dsh-example/study' }])).toEqual([])
    expect(inserts([{ id: '../evil', name: '@sample/dsh-example/tools' }])).toEqual([])
    expect(inserts('nope')).toEqual([])
    // the preset also skips packages without a usable ./tools export target and unsafe package names
    expect(inserts(declared, { exports: {} })).toEqual([])
    expect(inserts(declared, { exports: { './tools': '../shared/tools.js' } })).toEqual([])
    expect(inserts(declared, { exports: { './tools': 'https://cdn.example.com/tools.js' } })).toEqual([])
    expect(inserts(declared, { exports: { './tools': './' } })).toEqual([])
    expect(inserts(declared, { name: '@sample/../evil' })).toEqual([])
    expect(inserts(declared, { name: 'a'.repeat(121) })).toEqual([])
    expect(summarizeManifest({ name: '@sample/dsh-example' }).editorToolInserts).toEqual([])
  })

  it('reports a non-bundle, missing fields and unsafe links as null or empty', () => {
    const summary = summarizeManifest({
      name: 'plain-lib',
      dsh: { bundle: './cordis.patch.yml' },
      homepage: 'javascript:bad',
      repository: 42,
      exports: { './tools': 7 },
      scripts: { prepare: '   ' },
    })
    expect(summary).toMatchObject({
      name: 'plain-lib', version: null, bundleDeclared: false, bundlePatch: null, bundlePlatforms: null,
      clientDeclared: false, editorDeclared: false, editorToolInserts: [], toolsExportDeclared: false,
      hasPrepareScript: false, homepage: null, repository: null,
    })
    expect(summarizeManifest(null)).toMatchObject({ name: null, bundleDeclared: false })
    expect(summarizeManifest('x')).toMatchObject({ name: null, bundleDeclared: false })
  })

  it('normalizes repository forms', () => {
    expect(repositoryRef('git@github.com:sample/dsh-example.git')).toEqual({ url: 'https://github.com/sample/dsh-example', directory: null })
    expect(repositoryRef('https://github.com/sample/dsh-example')).toEqual({ url: 'https://github.com/sample/dsh-example', directory: null })
    // A repository field without a URL names no repository, directory or not.
    expect(repositoryRef({ directory: 'plugins/example' })).toBeNull()
    expect(repositoryRef('javascript:bad')).toBeNull()
    expect(repositoryRef(42)).toBeNull()
  })
})
