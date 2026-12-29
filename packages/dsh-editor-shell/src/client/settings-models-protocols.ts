/** Protocol rules, capacity formatting, and curated provider directory helpers. */
import type { ConfigurableProviderView } from '../dsh-compat.ts'
import type { Locale, MessageKey } from '../i18n/index.ts'
import { addableRows, isLoopbackHost, nativeAuthEnvRefs, normalizeBaseURL, providerIdOf, type ProviderRow } from './settings-models-store.ts'

export const GEMINI_PROTOCOL = 'google-generative-ai'

export const GEMINI_REASONING_LEVELS = ['minimal', 'low', 'medium', 'high'] as const

/**
 * Protocols that offer `supportsLongCacheRetention` in `@deepseek-ai/dsh-llm-pi-ai`.
 * Protocols outside this set (e.g. `google-generative-ai`, `google-vertex`,
 * `bedrock-converse-stream`, `mistral-conversations`) must not default to
 * `cacheRetention: 'long'`.
 */
export const LONG_CACHE_RETENTION_PROTOCOLS: ReadonlySet<string> = new Set([
  'openai-completions',
  'openai-responses',
  'azure-openai-responses',
  'openai-codex-responses',
  'anthropic-messages',
])

export function protocolSupportsLongCacheRetention(protocol: string | undefined): boolean {
  return protocol !== undefined && LONG_CACHE_RETENTION_PROTOCOLS.has(protocol)
}

/** Normalize `LlmConfigurableProvider.baseURLEnv` (0.4.0-rc.1 `readonly string[]` or legacy `string`) for display. */
export function formatBaseUrlEnv(value: string | readonly string[] | undefined): string | undefined {
  if (typeof value === 'string') {
    const trimmed = value.trim()
    return trimmed.length > 0 ? trimmed : undefined
  }
  if (!Array.isArray(value)) return undefined
  const items = value
    .map((item) => (typeof item === 'string' ? item.trim() : ''))
    .filter((item) => item.length > 0)
  return items.length > 0 ? items.join(', ') : undefined
}

/** Known protocol associations for built-in pi-ai providers whose declared `api` lives inside pi-ai's catalog. */
export const BUILTIN_PROVIDER_PROTOCOLS: Readonly<Record<string, string>> = {
  google: GEMINI_PROTOCOL,
  anthropic: 'anthropic-messages',
  openai: 'openai-responses',
  'openai-codex': 'openai-responses',
  'azure-openai-responses': 'openai-responses',
}

/**
 * Whether a protocol requires a real API key even on manual/custom save.
 * Gemini cloud/relay routes fail immediately in pi-ai without a valid key,
 * while non-Gemini local gateways and loopback proxies keep no-key allowed.
 */
export function protocolNeedsKey(protocol: string | undefined, baseURL?: string): boolean {
  if (protocol !== GEMINI_PROTOCOL) return false
  const raw = baseURL?.trim() ?? ''
  if (raw === '') return true
  try {
    const normalized = normalizeBaseURL(raw, protocol)
    const parsed = new URL(normalized)
    return !isLoopbackHost(parsed.hostname)
  } catch {
    return true
  }
}

/**
 * Whether the editor should show an API-key field.
 * `nativeAuth` describes provider-native env/OAuth, not every auth DSH can
 * store. openai-codex has no native API-key env, but pi-ai's `routeAuth` still
 * honours an explicit `apiKeyEnv`, so the field stays available. A stored
 * explicit credential is always editable so a user can replace it.
 */
export function allowsExplicitApiKey(
  entry: ConfigurableProviderView,
  options: { credentialConfigured?: boolean; apiKeyEnv?: string } = {},
): boolean {
  const oauthOnly = entry.nativeAuth?.oauth === true && nativeAuthEnvRefs(entry).length === 0
  if (!oauthOnly) return true
  if (providerIdOf(entry) === 'openai-codex') return true
  if (options.credentialConfigured === true) return true
  return typeof options.apiKeyEnv === 'string' && options.apiKeyEnv.length > 0
}

export type LiveProbeRequest = {
  provider?: string
  baseURL?: string
  api?: string
  apiKey?: string
}

export type LiveProbePlan =
  | { ok: false; reason: 'needs-key' | 'needs-base-url' }
  | { ok: true; request: LiveProbeRequest }

export type LiveProbeInput = {
  declared: boolean
  providerId: string
  baseURL: string | undefined
  api: string | undefined
  typedKey: string
  savedKeyConfigured: boolean
  clearingKey: boolean
  urlUnchanged: boolean
}

/**
 * Build a discoverModels request that actually hits the remote.
 *
 * pi-ai's discoverModels returns the local catalog as soon as `provider`
 * names an installed catalog route, before reading the URL or key. Connection
 * tests therefore omit `provider` for built-in routes and require a typed
 * key. Custom (declared) routes have no catalog shortcut; passing `provider`
 * lets the host load the already-saved key when the URL is unchanged and the
 * key box is empty.
 */
export function planLiveConnectionProbe(input: LiveProbeInput): LiveProbePlan {
  const typed = input.typedKey.trim()
  const catalogBacked = input.declared !== true
  if (catalogBacked) {
    if (typed === '') return { ok: false, reason: 'needs-key' }
    if (input.baseURL === undefined || input.baseURL.trim() === '') return { ok: false, reason: 'needs-base-url' }
    return {
      ok: true,
      request: {
        baseURL: input.baseURL,
        ...(input.api !== undefined ? { api: input.api } : {}),
        apiKey: typed,
      },
    }
  }
  if (input.baseURL === undefined || input.baseURL.trim() === '') {
    return { ok: false, reason: 'needs-base-url' }
  }
  const useSaved = input.urlUnchanged && input.savedKeyConfigured && !input.clearingKey && typed === ''
  if (!useSaved && typed === '' && protocolNeedsKey(input.api, input.baseURL)) {
    return { ok: false, reason: 'needs-key' }
  }
  return {
    ok: true,
    request: {
      ...(useSaved ? { provider: input.providerId } : {}),
      baseURL: input.baseURL,
      ...(input.api !== undefined ? { api: input.api } : {}),
      ...(typed.length > 0 ? { apiKey: typed } : {}),
    },
  }
}

/** True when two endpoint drafts resolve to the same normalized base URL. */
export function endpointsMatch(a: string | undefined, b: string | undefined, api: string | undefined): boolean {
  if (a === undefined || b === undefined) return false
  const left = a.trim()
  const right = b.trim()
  if (left === '' || right === '') return false
  try {
    return normalizeBaseURL(left, api) === normalizeBaseURL(right, api)
  } catch {
    return left === right
  }
}

export function protocolBaseUrlPlaceholder(protocol: string | undefined): string {
  switch (protocol) {
    case GEMINI_PROTOCOL: return 'https://generativelanguage.googleapis.com/v1beta'
    case 'anthropic-messages': return 'https://api.anthropic.com'
    default: return 'https://api.example.com/v1'
  }
}

export function protocolBaseUrlHintKey(protocol: string | undefined): MessageKey {
  switch (protocol) {
    case GEMINI_PROTOCOL: return 'models.baseUrlHintGemini'
    case 'anthropic-messages': return 'models.baseUrlHintAnthropic'
    default: return 'models.baseUrlHint'
  }
}

/** Parse positive integer capacities including K / M suffixes and comma grouping (`128k`, `1M`, `65,536`). */
export function parseCapacity(raw: string): number | undefined {
  const cleaned = raw.trim().replace(/,/g, '')
  if (cleaned === '') return undefined
  const match = cleaned.match(/^(\d+(?:\.\d+)?)\s*([kKmM])?$/)
  if (!match) return undefined
  const base = Number(match[1])
  if (!Number.isFinite(base) || base <= 0) return undefined
  const suffix = match[2]?.toLowerCase()
  const multiplier = suffix === 'm' ? 1_000_000 : suffix === 'k' ? 1_000 : 1
  const scaled = Math.round(base * multiplier)
  return Number.isSafeInteger(scaled) && scaled > 0 ? scaled : undefined
}

export function formatCapacity(value: unknown): string {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return ''
  return String(value)
}

type CatalogProviderMeta = {
  zh: string
  en: string
  aliases: readonly string[]
  rank: number
  specialAuth?: boolean
}

export const CATALOG_PROVIDER_META: Readonly<Record<string, CatalogProviderMeta>> = {
  deepseek: { zh: 'DeepSeek', en: 'DeepSeek', aliases: ['deepseek', 'ds'], rank: 1 },
  'deepseek-account': { zh: 'DeepSeek 账号', en: 'DeepSeek Account', aliases: ['deepseek', 'account'], rank: 2 },
  google: { zh: 'Google Gemini', en: 'Google Gemini', aliases: ['gemini', 'google', 'ai studio', 'gemini-2.5', 'gemini-3'], rank: 3 },
  openai: { zh: 'OpenAI', en: 'OpenAI', aliases: ['gpt', 'chatgpt', 'o3', 'o4'], rank: 4 },
  anthropic: { zh: 'Anthropic Claude', en: 'Anthropic Claude', aliases: ['claude', 'sonnet', 'opus'], rank: 5 },
  openrouter: { zh: 'OpenRouter', en: 'OpenRouter', aliases: ['router', 'aggregator'], rank: 6 },
  xai: { zh: 'xAI Grok', en: 'xAI Grok', aliases: ['grok'], rank: 7 },
  groq: { zh: 'Groq', en: 'Groq', aliases: ['groq'], rank: 8 },
  mistral: { zh: 'Mistral', en: 'Mistral', aliases: ['mistral'], rank: 9 },
  'kimi-coding': { zh: 'Kimi (Moonshot)', en: 'Kimi (Moonshot)', aliases: ['kimi', 'moonshot'], rank: 10 },
  minimax: { zh: 'MiniMax', en: 'MiniMax', aliases: ['minimax', 'minimaxi'], rank: 11 },
  'minimax-cn': { zh: 'MiniMax 中国', en: 'MiniMax CN', aliases: ['minimax', 'cn'], rank: 12 },
  zai: { zh: 'Z.AI 智谱', en: 'Z.AI', aliases: ['zhipu', 'glm', 'zai'], rank: 13 },
  'google-gemini-cli': { zh: 'Gemini CLI (OAuth)', en: 'Gemini CLI (OAuth)', aliases: ['gemini', 'cli', 'oauth'], rank: 90, specialAuth: true },
  'google-antigravity': { zh: 'Antigravity (Google OAuth)', en: 'Antigravity (Google OAuth)', aliases: ['gemini', 'antigravity', 'oauth'], rank: 91, specialAuth: true },
  'google-vertex': { zh: 'Google Cloud Vertex AI', en: 'Google Cloud Vertex AI', aliases: ['vertex', 'gcp', 'gemini'], rank: 92, specialAuth: true },
  'amazon-bedrock': { zh: 'Amazon Bedrock', en: 'Amazon Bedrock', aliases: ['aws', 'bedrock', 'claude'], rank: 93, specialAuth: true },
  'azure-openai-responses': { zh: 'Azure OpenAI', en: 'Azure OpenAI', aliases: ['azure', 'openai'], rank: 94, specialAuth: true },
  'openai-codex': { zh: 'OpenAI Codex (OAuth)', en: 'OpenAI Codex (OAuth)', aliases: ['codex', 'chatgpt', 'oauth'], rank: 95, specialAuth: true },
  'github-copilot': { zh: 'GitHub Copilot (OAuth)', en: 'GitHub Copilot (OAuth)', aliases: ['copilot', 'github', 'oauth'], rank: 96, specialAuth: true },
}

/** DSH-native OAuth routes the settings UI must not offer or list. */
export const HIDDEN_SETTINGS_PROVIDER_IDS = [
  'google-gemini-cli',
  'google-antigravity',
  'openai-codex',
  'github-copilot',
] as const

const HIDDEN_SETTINGS_PROVIDERS: ReadonlySet<string> = new Set(HIDDEN_SETTINGS_PROVIDER_IDS)

/** True when the models settings page should omit this provider id. */
export function isHiddenSettingsProvider(id: string): boolean {
  return HIDDEN_SETTINGS_PROVIDERS.has(id)
}

/** Rows the settings lists may render. Saved hidden routes stay in the store. */
export function settingsVisibleRows(rows: ProviderRow[]): ProviderRow[] {
  return rows.filter((row) => !isHiddenSettingsProvider(providerIdOf(row.entry)))
}

export function settingsConfiguredRows(rows: ProviderRow[]): ProviderRow[] {
  return settingsVisibleRows(rows).filter((row) => row.configured)
}

export function settingsAddableRows(rows: ProviderRow[], query: string, locale: Locale): ProviderRow[] {
  return filterAddableRows(sortAddableRows(addableRows(settingsVisibleRows(rows)), locale), query, locale)
}

export function providerFriendlyName(entry: ConfigurableProviderView, locale: Locale): string {
  const displayName = entry.displayName
  if (typeof displayName === 'string' && displayName.trim().length > 0) return displayName.trim()
  const name = entry.name
  if (typeof name === 'string' && name.trim().length > 0) return name.trim()
  const id = providerIdOf(entry)
  const meta = CATALOG_PROVIDER_META[id]
  if (meta !== undefined) return locale === 'zh' ? meta.zh : meta.en
  return id
}

export function providerPickerLabel(entry: ConfigurableProviderView, locale: Locale): string {
  const friendly = providerFriendlyName(entry, locale)
  const id = providerIdOf(entry)
  return friendly === id ? id : `${friendly} (${id})`
}

export function isSpecialAuthProvider(entry: ConfigurableProviderView): boolean {
  if (entry.nativeAuth?.oauth === true && entry.nativeAuth.env.length === 0) return true
  return CATALOG_PROVIDER_META[providerIdOf(entry)]?.specialAuth === true
}

export function sortAddableRows(rows: ProviderRow[], locale: Locale): ProviderRow[] {
  return [...rows].sort((a, b) => {
    const idA = providerIdOf(a.entry)
    const idB = providerIdOf(b.entry)
    const rankA = CATALOG_PROVIDER_META[idA]?.rank ?? (isSpecialAuthProvider(a.entry) ? 98 : 50)
    const rankB = CATALOG_PROVIDER_META[idB]?.rank ?? (isSpecialAuthProvider(b.entry) ? 98 : 50)
    if (rankA !== rankB) return rankA - rankB
    return providerPickerLabel(a.entry, locale).localeCompare(providerPickerLabel(b.entry, locale))
  })
}

export function filterAddableRows(rows: ProviderRow[], query: string, locale: Locale): ProviderRow[] {
  const visible = settingsVisibleRows(rows)
  const needle = query.trim().toLowerCase()
  if (needle === '') return visible
  return visible.filter((row) => {
    const id = providerIdOf(row.entry)
    const meta = CATALOG_PROVIDER_META[id]
    const candidates = [
      id,
      providerFriendlyName(row.entry, locale),
      ...(meta?.aliases ?? []),
      ...(row.entry.nativeAuth?.env ?? []),
    ]
    return candidates.some((text) => text.toLowerCase().includes(needle))
  })
}
