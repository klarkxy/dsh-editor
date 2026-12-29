import { describe, expect, it } from 'vitest'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { parse } from 'yaml'
import { migratePiAiCacheRetention, migrateUiBotSettings } from '../src/settings-migration.js'

async function profile(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-pi-ai-migration-'))
  return dir
}

async function providersOf(dir: string): Promise<Record<string, Record<string, unknown>>> {
  const rows = parse(await readFile(join(dir, 'cordis.patch.yml'), 'utf8')) as Array<{ id?: string; config?: { providers?: Record<string, Record<string, unknown>> } }>
  return rows.find((row) => row.id === 'llm-pi-ai')?.config?.providers ?? {}
}

const PATCH = `- id: llm-pi-ai
  name: '@deepseek-ai/dsh-llm-pi-ai'
  config:
    providers:
      openai:
        api: openai-completions
        baseURL: https://api.example.com
        models: []
      anthropic-custom:
        api: anthropic-messages
        baseURL: https://anthropic.example.com
        models: []
      builtin-responses:
        models: []
      anthropic:
        models: []
      gemini:
        api: google-generative-ai
        baseURL: https://generativelanguage.googleapis.com
        models: []
      google:
        models: []
      vertex:
        api: google-vertex
        models: []
      bedrock:
        api: bedrock-converse-stream
        models: []
      mistral:
        api: mistral-conversations
        models: []
      unknown-proto:
        api: custom-wire
        models: []
      explicit:
        api: openai-completions
        cacheRetention: short
        models: []
      explicit-gemini:
        api: google-generative-ai
        cacheRetention: long
        models: []
- id: llm-deepseek
  name: '@deepseek-ai/dsh-llm-deepseek'
  config:
    apiKeyEnv: DEEPSEEK_API_KEY
`

describe('pi-ai cacheRetention migration', () => {
  it('backfills long only on supported protocols/providers and keeps explicit values', async () => {
    const dir = await profile()
    await writeFile(join(dir, 'cordis.patch.yml'), PATCH)
    await migratePiAiCacheRetention(dir)
    const providers = await providersOf(dir)
    expect(providers.openai?.cacheRetention).toBe('long')
    expect(providers['anthropic-custom']?.cacheRetention).toBe('long')
    expect(providers.anthropic?.cacheRetention).toBe('long')
    expect(providers.gemini?.cacheRetention).toBeUndefined()
    expect(providers.google?.cacheRetention).toBeUndefined()
    expect(providers.vertex?.cacheRetention).toBeUndefined()
    expect(providers.bedrock?.cacheRetention).toBeUndefined()
    expect(providers.mistral?.cacheRetention).toBeUndefined()
    expect(providers['unknown-proto']?.cacheRetention).toBeUndefined()
    expect(providers['builtin-responses']?.cacheRetention).toBeUndefined()
    expect(providers.explicit?.cacheRetention).toBe('short')
    expect(providers['explicit-gemini']?.cacheRetention).toBe('long')
    await rm(dir, { recursive: true })
  })

  it('leaves deepseek config untouched and is idempotent', async () => {
    const dir = await profile()
    await writeFile(join(dir, 'cordis.patch.yml'), PATCH)
    await migratePiAiCacheRetention(dir)
    const after = await readFile(join(dir, 'cordis.patch.yml'), 'utf8')
    const rows = parse(after) as Array<{ id?: string; config?: { apiKeyEnv?: string } }>
    expect(rows.find((row) => row.id === 'llm-deepseek')?.config?.apiKeyEnv).toBe('DEEPSEEK_API_KEY')
    expect(after).not.toContain('llm-deepseek:\n        cacheRetention')
    await migratePiAiCacheRetention(dir)
    expect(await readFile(join(dir, 'cordis.patch.yml'), 'utf8')).toBe(after)
    await rm(dir, { recursive: true })
  })

  it('handles a patch without the llm-pi-ai row', async () => {
    const dir = await profile()
    await writeFile(join(dir, 'cordis.patch.yml'), '- id: other\n  name: x\n')
    await expect(migratePiAiCacheRetention(dir)).resolves.toBeUndefined()
    await rm(dir, { recursive: true })
  })
})

describe('ui-bot legacy settings migration', () => {
  it('normalizes invalid cacheTtlMinutes and idleRecapMinutes per field while keeping valid values and 0', async () => {
    const cases: Array<{ input: Record<string, unknown>; expected: Record<string, unknown> }> = [
      { input: { cacheTtlMinutes: 3, idleRecapMinutes: 30 }, expected: { cacheTtlMinutes: 60, idleRecapMinutes: 30 } },
      { input: { cacheTtlMinutes: 1, idleRecapMinutes: 0 }, expected: { cacheTtlMinutes: 60, idleRecapMinutes: 15 } },
      { input: { cacheTtlMinutes: 4, idleRecapMinutes: 15.5 }, expected: { cacheTtlMinutes: 60, idleRecapMinutes: 15 } },
      { input: { cacheTtlMinutes: 5.5, idleRecapMinutes: 241 }, expected: { cacheTtlMinutes: 60, idleRecapMinutes: 15 } },
      { input: { cacheTtlMinutes: -1, idleRecapMinutes: -2 }, expected: { cacheTtlMinutes: 60, idleRecapMinutes: 15 } },
      { input: { cacheTtlMinutes: 1441, idleRecapMinutes: '15' }, expected: { cacheTtlMinutes: 60, idleRecapMinutes: 15 } },
      { input: { cacheTtlMinutes: null, idleRecapMinutes: null }, expected: { cacheTtlMinutes: 60, idleRecapMinutes: 15 } },
      { input: { cacheTtlMinutes: 0, idleRecapMinutes: 1 }, expected: { cacheTtlMinutes: 0, idleRecapMinutes: 1 } },
      { input: { cacheTtlMinutes: 5, idleRecapMinutes: 240 }, expected: { cacheTtlMinutes: 5, idleRecapMinutes: 240 } },
      { input: { cacheTtlMinutes: 1440, idleRecapMinutes: 15 }, expected: { cacheTtlMinutes: 1440, idleRecapMinutes: 15 } },
      { input: { cacheTtlMinutes: 3, extraKey: 'keep' }, expected: { cacheTtlMinutes: 60, extraKey: 'keep' } },
      { input: { idleRecapMinutes: 20 }, expected: { idleRecapMinutes: 20 } },
    ]
    for (const { input, expected } of cases) {
      const dir = await profile()
      try {
        const yamlRows = Object.entries(input)
          .map(([k, v]) => `    ${k}: ${JSON.stringify(v)}`)
          .join('\n')
        await writeFile(join(dir, 'cordis.patch.yml'), `- id: ui-bot\n  config:\n${yamlRows}\n`)
        await migrateUiBotSettings(dir)
        const rows = parse(await readFile(join(dir, 'cordis.patch.yml'), 'utf8')) as Array<{ id?: string; config?: Record<string, unknown> }>
        expect(rows.find((row) => row.id === 'ui-bot')?.config).toEqual(expected)
      } finally {
        await rm(dir, { recursive: true, force: true })
      }
    }
  })

  it('normalizes legacy settings.yaml ui-bot section when home is provided', async () => {
    const dir = await profile()
    try {
      await writeFile(join(dir, 'settings.yaml'), 'ui-bot:\n  idleRecapMinutes: 15.5\n  cacheTtlMinutes: 3\nother:\n  keep: true\n')
      await migrateUiBotSettings(dir, dir)
      const parsed = parse(await readFile(join(dir, 'settings.yaml'), 'utf8')) as Record<string, unknown>
      expect(parsed['ui-bot']).toEqual({ idleRecapMinutes: 15, cacheTtlMinutes: 60 })
      expect(parsed.other).toEqual({ keep: true })
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('leaves valid files untouched, skips !!js expressions, and is idempotent', async () => {
    const dir = await profile()
    try {
      const valid = '- id: ui-bot\n  config:\n    idleRecapMinutes: 30\n    cacheTtlMinutes: 0\n'
      await writeFile(join(dir, 'cordis.patch.yml'), valid)
      await migrateUiBotSettings(dir)
      expect(await readFile(join(dir, 'cordis.patch.yml'), 'utf8')).toBe(valid)

      const jsExpr = '- id: ui-bot\n  config:\n    idleRecapMinutes: !!js 10 + 5\n    cacheTtlMinutes: 3\n'
      await writeFile(join(dir, 'cordis.patch.yml'), jsExpr)
      await migrateUiBotSettings(dir)
      const after = await readFile(join(dir, 'cordis.patch.yml'), 'utf8')
      expect(after).toContain('!!js 10 + 5')
      expect(after).toMatch(/cacheTtlMinutes:\s*60/)
      await migrateUiBotSettings(dir)
      expect(await readFile(join(dir, 'cordis.patch.yml'), 'utf8')).toBe(after)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('replaces invalid aliased scalar without mutating the anchor target', async () => {
    const dir = await profile()
    try {
      const patch = [
        '- id: other',
        '  config:',
        '    value: &bad 3',
        '- id: ui-bot',
        '  config:',
        '    cacheTtlMinutes: *bad',
        '',
      ].join('\n')
      await writeFile(join(dir, 'cordis.patch.yml'), patch)
      await migrateUiBotSettings(dir)
      const rows = parse(await readFile(join(dir, 'cordis.patch.yml'), 'utf8')) as Array<{ id?: string; config?: Record<string, unknown> }>
      expect(rows.find((row) => row.id === 'other')?.config?.value).toBe(3)
      expect(rows.find((row) => row.id === 'ui-bot')?.config?.cacheTtlMinutes).toBe(60)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('handles missing cordis.patch.yml and patches without ui-bot', async () => {
    const dir = await profile()
    try {
      await expect(migrateUiBotSettings(dir, dir)).resolves.toBeUndefined()
      await writeFile(join(dir, 'cordis.patch.yml'), '- id: other\n  name: x\n')
      await expect(migrateUiBotSettings(dir)).resolves.toBeUndefined()
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
})
