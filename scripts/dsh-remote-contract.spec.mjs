import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { runInNewContext } from 'node:vm'
import { describe, expect, it } from 'vitest'
import { LONG_CACHE_RETENTION_PROTOCOLS as SHELL_LONG_CACHE_RETENTION_PROTOCOLS } from '../packages/dsh-editor-shell/src/client/settings-models-protocols.ts'
import { resolveDshInstallation } from './dsh-cli.mjs'

const installation = resolveDshInstallation()
const requireFromDsh = createRequire(join(installation.packageRoot, 'package.json'))

function packageRoot(name) {
  return dirname(requireFromDsh.resolve(`${name}/package.json`))
}

async function importTypertClient(name) {
  const file = join(packageRoot(name), 'lib', 'typert.remote-client.js')
  const mod = await import(pathToFileURL(file).href)
  return mod.default
}

describe('DSH 0.4.0-rc.1 remote and runtime contracts', () => {
  it('forwards model and credential invalidation events in api-remotes', async () => {
    const entry = requireFromDsh.resolve('@deepseek-ai/dsh-api-remotes')
    const remotes = await import(pathToFileURL(entry).href)
    const events = new Set(remotes.API_REMOTE_FORWARDED_EVENTS.map((item) => item.event))
    expect(events.has('llm/models-updated')).toBe(true)
    expect(events.has('credentials/record-updated')).toBe(true)
    expect(events.has('auxiliary-model/changed')).toBe(true)
  })

  it('exposes models/catalog on settings-controller and removes session/modelCatalog', async () => {
    const settings = await importTypertClient('@deepseek-ai/dsh-api-settings-controller')
    expect(Object.hasOwn(settings.methods, 'models/catalog')).toBe(true)
    expect(Object.hasOwn(settings.methods, 'models/initializeDefaultModel')).toBe(true)

    const session = await importTypertClient('@deepseek-ai/dsh-api-session-controller')
    expect(Object.hasOwn(session.methods, 'session/modelCatalog')).toBe(false)
    expect(Object.hasOwn(session.methods, 'session/updateQueue')).toBe(true)
    expect(Object.hasOwn(session.methods, 'session/resumeQueue')).toBe(true)
  })

  it('requires WorkspaceLocation { path } for workspaceFiles/readBytes and absolute path for officeKit/render', async () => {
    const wsFiles = await importTypertClient('@deepseek-ai/dsh-api-workspace-files')
    const readBytes = wsFiles.methods['workspaceFiles/readBytes']
    expect(readBytes).toBeDefined()
    const locationParam = readBytes.parameters.find((param) => param.name === 'location')
    expect(locationParam).toBeDefined()
    const locationSchema = locationParam.codec.create()
    expect(locationSchema.safeParse({ path: '/tmp/sample.pdf' }).success).toBe(true)
    expect(locationSchema.safeParse('/tmp/sample.pdf').success).toBe(false)

    const officeKit = await importTypertClient('@deepseek-ai/dsh-office-kit')
    expect(Object.hasOwn(officeKit.methods, 'officeKit/render')).toBe(true)
    const officeIndex = readFileSync(join(packageRoot('@deepseek-ai/dsh-office-kit'), 'lib', 'index.js'), 'utf8')
    expect(officeIndex).toContain('Office path must be absolute.')
  })

  it('includes waiting-authorization in mcp-client connection status', () => {
    const mcpRoot = packageRoot('@deepseek-ai/dsh-mcp-client')
    const types = readFileSync(join(mcpRoot, 'lib', 'types', 'types.d.ts'), 'utf8')
    const runtime = readFileSync(join(mcpRoot, 'lib', 'index.js'), 'utf8')
    expect(types).toContain("state: 'waiting-authorization';")
    expect(runtime).toContain('state: "waiting-authorization"')
  })

  it('assembles text, reasoning, tool-call, and finish chunks via BlockAssembler', async () => {
    const llmEntry = requireFromDsh.resolve('@deepseek-ai/dsh-llm')
    const { BlockAssembler } = await import(pathToFileURL(llmEntry).href)
    expect(typeof BlockAssembler).toBe('function')

    const assembler = new BlockAssembler()
    assembler.push({ type: 'block-start', index: 0, blockType: 'text' })
    assembler.push({ type: 'text-delta', index: 0, text: 'hello' })
    assembler.push({ type: 'block-end', index: 0, block: { type: 'text', text: 'hello' } })
    assembler.push({ type: 'block-start', index: 1, blockType: 'reasoning' })
    assembler.push({ type: 'reasoning-delta', index: 1, text: 'internal' })
    assembler.push({ type: 'block-end', index: 1, block: { type: 'reasoning', text: 'internal' } })
    assembler.push({ type: 'finish', reason: { kind: 'stop' } })

    expect(assembler.finish).toEqual({ kind: 'stop' })
    expect(assembler.blocks()).toEqual([
      { type: 'text', text: 'hello' },
      { type: 'reasoning', text: 'internal' },
    ])

    const truncated = new BlockAssembler()
    truncated.push({ type: 'block-start', index: 0, blockType: 'tool-call' })
    truncated.push({ type: 'tool-call-delta', index: 0, id: 'call-1', name: 'write', argumentsDelta: '{"a":' })
    truncated.push({ type: 'finish', reason: { kind: 'max-tokens' } })
    expect(truncated.blocks()).toEqual([])

    const failed = new BlockAssembler()
    failed.push({ type: 'finish', reason: { kind: 'error', failure: { code: 'TEST', message: 'boom' } } })
    expect(failed.finish).toEqual({ kind: 'error', failure: { code: 'TEST', message: 'boom' } })
  })

  it('keeps supportsLongCacheRetention aligned with desktop migration and shell protocol allowlists', () => {
    const piAiIndex = readFileSync(
      join(packageRoot('@deepseek-ai/dsh-llm-pi-ai'), 'lib', 'index.js'),
      'utf8',
    )
    const gateDeclarations = [...piAiIndex.matchAll(/^const [A-Z0-9_]+_COMPAT_GATE = \{[\s\S]*?\n\};/gm)]
      .map((match) => match[0])
    const compatGatesDecl = piAiIndex.match(/^const COMPAT_GATES = \{[\s\S]*?\n\};/m)?.[0]
    expect(gateDeclarations.length).toBeGreaterThan(0)
    expect(compatGatesDecl).toBeDefined()
    const compatGates = runInNewContext(`${gateDeclarations.join('\n')}\n${compatGatesDecl}\nCOMPAT_GATES`)
    const allProtocols = Object.keys(compatGates)
    expect(allProtocols.length).toBeGreaterThan(0)
    const upstreamProtocols = new Set(
      Object.entries(compatGates)
        .filter(([, gate]) => gate.supportsLongCacheRetention === 'offer')
        .map(([protocol]) => protocol),
    )
    expect(upstreamProtocols.size).toBeGreaterThan(0)
    expect(compatGates['google-generative-ai']?.supportsLongCacheRetention).not.toBe('offer')

    const migrationSource = readFileSync(
      join(import.meta.dirname, '..', 'apps', 'desktop', 'src', 'settings-migration.ts'),
      'utf8',
    )
    const migrationDecl = migrationSource.match(/const LONG_CACHE_RETENTION_PROTOCOLS\s*=\s*(new Set\(\[[\s\S]*?\]\))/)?.[1]
    expect(migrationDecl).toBeDefined()
    const desktopProtocols = runInNewContext(`new Set([...${migrationDecl}])`)
    expect([...desktopProtocols].sort()).toEqual([...upstreamProtocols].sort())
    expect([...SHELL_LONG_CACHE_RETENTION_PROTOCOLS].sort()).toEqual([...upstreamProtocols].sort())
  })
})
