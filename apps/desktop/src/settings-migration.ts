import { copyFile, readFile, rename, writeFile } from 'node:fs/promises'
import { constants } from 'node:fs'
import { join } from 'node:path'
import { isAlias, isMap, isScalar, isSeq, parse, parseDocument, type Document, type YAMLMap } from 'yaml'

/** Import editor sections before the Shell records its one-time AI-purpose migration. */
export async function migrateWritingSettings(home: string, profileDir: string): Promise<void> {
  const marker = join(profileDir, '.editor-writing-migrated')
  try { await readFile(marker); return } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error }
  let legacy: Record<string, unknown> = {}
  let source: string | undefined
  let sourceText = ''
  for (const name of ['settings.yaml', 'settings.yaml.imported']) {
    try {
      source = join(home, name)
      sourceText = await readFile(source, 'utf8')
      legacy = parse(sourceText) ?? {}
      if (!legacy || typeof legacy !== 'object' || Array.isArray(legacy)) throw new Error('Invalid legacy settings document')
      break
    } catch (error) {
      source = undefined
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }
  }
  const file = join(profileDir, 'cordis.patch.yml')
  const document: Document = parseDocument(await readFile(file, 'utf8').catch(error => { if (error.code === 'ENOENT') return '[]'; throw error }))
  if (document.errors.length || !isSeq(document.contents)) throw new Error('Cannot migrate editor settings: invalid profile patch')
  let changed = false
  const owned = ['dsh-editor-writing']
  for (const id of owned) {
    const value = legacy[id]
    if (!value || typeof value !== 'object' || Array.isArray(value)) continue
    // Any saved override, including an explicit reset, wins over the old document.
    if (document.contents.items.some(row => isMap(row) && row.get('id') === id)) continue
    document.contents.add(document.createNode({ id, config: value }))
    changed = true
  }
  if (changed) {
    document.contents.flow = false
    const stage = `${file}.${process.pid}.tmp`
    await writeFile(stage, String(document))
    await rename(stage, file)
  }
  if (source === join(home, 'settings.yaml')) {
    // The native importer runs after Loader readiness. It must not reapply these
    // old sections over values we just preserved (or a user's explicit reset).
    const remaining: Document = parseDocument(sourceText)
    for (const id of owned) remaining.delete(id)
    // DSH's official DeepSeek adapter now uses Messages exclusively; retain all
    // other fields and the original document, but omit the removed protocol key.
    const deepseek = remaining.get('llm-deepseek', true)
    if (isMap(deepseek)) deepseek.delete('protocol')
    try { await copyFile(source, `${source}.before-dsh-0.1.7`, constants.COPYFILE_EXCL) } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
    }
    const stage = `${source}.${process.pid}.tmp`
    await writeFile(stage, String(remaining))
    await rename(stage, source)
  }
  // Written last: a failed conversion can safely retry; original data has a durable backup.
  await writeFile(marker, 'DSH 0.1.7 editor settings imported\n')
}

// Matches @deepseek-ai/dsh-llm-pi-ai COMPAT_GATES entries offering supportsLongCacheRetention.
const LONG_CACHE_RETENTION_PROTOCOLS = new Set([
  'openai-completions',
  'openai-responses',
  'azure-openai-responses',
  'openai-codex-responses',
  'anthropic-messages',
])

// Built-in pi-ai providers whose catalog protocol offers supportsLongCacheRetention.
const LONG_CACHE_RETENTION_BUILTIN_PROVIDERS = new Set([
  'openai',
  'openai-codex',
  'azure-openai-responses',
  'anthropic',
])

function supportsLongCacheRetention(providerId: string, api: unknown): boolean {
  if (typeof api === 'string' && api.trim().length > 0) {
    return LONG_CACHE_RETENTION_PROTOCOLS.has(api.trim())
  }
  return LONG_CACHE_RETENTION_BUILTIN_PROVIDERS.has(providerId)
}

/** Backfill cacheRetention: 'long' on supported llm-pi-ai providers that never set it. */
export async function migratePiAiCacheRetention(profileDir: string): Promise<void> {
  const marker = join(profileDir, '.pi-ai-cache-retention-migrated')
  try { await readFile(marker); return } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error }
  const file = join(profileDir, 'cordis.patch.yml')
  const document: Document = parseDocument(await readFile(file, 'utf8').catch(error => { if (error.code === 'ENOENT') return '[]'; throw error }))
  if (document.errors.length || !isSeq(document.contents)) throw new Error('Cannot migrate pi-ai cache retention: invalid profile patch')
  let changed = false
  for (const row of document.contents.items) {
    if (!isMap(row) || row.get('id') !== 'llm-pi-ai') continue
    const config = row.get('config', true)
    const providers = isMap(config) ? config.get('providers', true) : undefined
    if (!isMap(providers)) continue
    for (const pair of providers.items) {
      if (!isMap(pair.value)) continue
      if (pair.value.has('cacheRetention')) continue
      const providerId = String(pair.key)
      if (!supportsLongCacheRetention(providerId, pair.value.get('api'))) continue
      pair.value.set('cacheRetention', 'long')
      changed = true
    }
  }
  if (changed) {
    document.contents.flow = false
    const stage = `${file}.${process.pid}.tmp`
    await writeFile(stage, String(document))
    await rename(stage, file)
  }
  await writeFile(marker, 'pi-ai cacheRetention backfilled\n')
}

// Mirrors packages/dsh-editor-shell/src/bot-settings.ts defaults and bounds.
const UI_BOT_SETTINGS_DEFAULTS = {
  idleRecapMinutes: 15,
  cacheTtlMinutes: 60,
} as const

function isJsTagged(node: unknown): boolean {
  if (!node || typeof node !== 'object' || !('tag' in node)) return false
  const tag = (node as { tag?: unknown }).tag
  return typeof tag === 'string' && (tag === '!!js' || tag.endsWith(':js') || tag.includes('yaml.org,2002:js'))
}

function isValidIdleRecapMinutes(value: unknown): boolean {
  return typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= 240
}

function isValidCacheTtlMinutes(value: unknown): boolean {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= 1440 && (value === 0 || value >= 5)
}

function resolveUiBotFieldValue(map: YAMLMap, key: string, document: Document): { skip: boolean; value: unknown } {
  const raw = map.get(key, true)
  const target = isAlias(raw) ? raw.resolve(document) : raw
  if (isJsTagged(target)) return { skip: true, value: undefined }
  if (isScalar(target)) return { skip: false, value: target.value }
  return { skip: false, value: undefined }
}

function normalizeUiBotSection(config: YAMLMap, document: Document): boolean {
  let changed = false
  if (config.has('idleRecapMinutes')) {
    const field = resolveUiBotFieldValue(config, 'idleRecapMinutes', document)
    if (!field.skip && !isValidIdleRecapMinutes(field.value)) {
      config.set('idleRecapMinutes', UI_BOT_SETTINGS_DEFAULTS.idleRecapMinutes)
      changed = true
    }
  }
  if (config.has('cacheTtlMinutes')) {
    const field = resolveUiBotFieldValue(config, 'cacheTtlMinutes', document)
    if (!field.skip && !isValidCacheTtlMinutes(field.value)) {
      config.set('cacheTtlMinutes', UI_BOT_SETTINGS_DEFAULTS.cacheTtlMinutes)
      changed = true
    }
  }
  return changed
}

/**
 * Normalize legacy `ui-bot` fields in `cordis.patch.yml` (and optional legacy
 * `settings.yaml`) per field so strict `ui-bot` schema validation cannot drop
 * the namespace on startup. Valid integers and explicit `cacheTtlMinutes: 0`
 * are preserved unchanged.
 */
export async function migrateUiBotSettings(profileDir: string, home?: string): Promise<void> {
  const patchFile = join(profileDir, 'cordis.patch.yml')
  const patchText = await readFile(patchFile, 'utf8').catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return undefined
    throw error
  })
  if (patchText !== undefined) {
    const document: Document = parseDocument(patchText)
    if (document.errors.length || !isSeq(document.contents)) {
      throw new Error('Cannot migrate ui-bot settings: invalid profile patch')
    }
    let changed = false
    for (const row of document.contents.items) {
      if (!isMap(row) || row.get('id') !== 'ui-bot') continue
      const config = row.get('config', true)
      if (!isMap(config)) continue
      if (normalizeUiBotSection(config, document)) changed = true
    }
    if (changed) {
      document.contents.flow = false
      const stage = `${patchFile}.${process.pid}.tmp`
      await writeFile(stage, String(document))
      await rename(stage, patchFile)
    }
  }

  if (!home) return
  const legacyFile = join(home, 'settings.yaml')
  const legacyText = await readFile(legacyFile, 'utf8').catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return undefined
    throw error
  })
  if (legacyText === undefined) return
  const legacyDoc: Document = parseDocument(legacyText)
  if (legacyDoc.errors.length || !isMap(legacyDoc.contents)) return
  const section = legacyDoc.get('ui-bot', true)
  if (!isMap(section)) return
  if (normalizeUiBotSection(section, legacyDoc)) {
    const stage = `${legacyFile}.${process.pid}.tmp`
    await writeFile(stage, String(legacyDoc))
    await rename(stage, legacyFile)
  }
}
