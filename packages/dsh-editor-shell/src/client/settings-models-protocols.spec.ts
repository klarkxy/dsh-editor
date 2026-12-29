import { describe, expect, it } from 'vitest'
import {
  allowsExplicitApiKey,
  BUILTIN_PROVIDER_PROTOCOLS,
  CATALOG_PROVIDER_META,
  endpointsMatch,
  filterAddableRows,
  formatBaseUrlEnv,
  formatCapacity,
  GEMINI_PROTOCOL,
  GEMINI_REASONING_LEVELS,
  HIDDEN_SETTINGS_PROVIDER_IDS,
  isHiddenSettingsProvider,
  isSpecialAuthProvider,
  parseCapacity,
  planLiveConnectionProbe,
  protocolBaseUrlHintKey,
  protocolBaseUrlPlaceholder,
  protocolNeedsKey,
  protocolSupportsLongCacheRetention,
  providerFriendlyName,
  providerPickerLabel,
  settingsAddableRows,
  settingsConfiguredRows,
  settingsVisibleRows,
  sortAddableRows,
} from './settings-models-protocols.ts'
import type { ProviderRow } from './settings-models-store.ts'

function row(provider: string, extra: Partial<ProviderRow['entry']> = {}): ProviderRow {
  return {
    entry: { provider, settingsNs: 'llm-pi-ai', settingsPath: ['providers', provider], ...extra },
    configured: false,
    removable: false,
    apiKeyEnv: undefined,
    credential: undefined,
  }
}

describe('settings-models-protocols', () => {
  it('requires real keys for cloud/relay Gemini endpoints while allowing loopback or OpenAI gateways', () => {
    expect(GEMINI_REASONING_LEVELS).toEqual(['minimal', 'low', 'medium', 'high'])
    expect(BUILTIN_PROVIDER_PROTOCOLS['google']).toBe(GEMINI_PROTOCOL)
    expect(protocolNeedsKey(GEMINI_PROTOCOL)).toBe(true)
    expect(protocolNeedsKey(GEMINI_PROTOCOL, 'https://generativelanguage.googleapis.com/v1beta')).toBe(true)
    expect(protocolNeedsKey(GEMINI_PROTOCOL, 'http://127.0.0.1:4000/v1beta')).toBe(false)
    expect(protocolNeedsKey(GEMINI_PROTOCOL, 'http://localhost:4000')).toBe(false)
    expect(protocolNeedsKey('openai-completions', 'https://api.openai.com/v1')).toBe(false)
  })

  it('provides protocol-specific placeholders and i18n URL hints', () => {
    expect(protocolBaseUrlPlaceholder(GEMINI_PROTOCOL)).toContain('/v1beta')
    expect(protocolBaseUrlHintKey(GEMINI_PROTOCOL)).toBe('models.baseUrlHintGemini')
    expect(protocolBaseUrlPlaceholder('anthropic-messages')).toBe('https://api.anthropic.com')
    expect(protocolBaseUrlHintKey('anthropic-messages')).toBe('models.baseUrlHintAnthropic')
    expect(protocolBaseUrlHintKey('openai-completions')).toBe('models.baseUrlHint')
  })

  it('parses K/M capacities and formats integers cleanly', () => {
    expect(parseCapacity('128k')).toBe(128_000)
    expect(parseCapacity('1M')).toBe(1_000_000)
    expect(parseCapacity('1,048,576')).toBe(1_048_576)
    expect(parseCapacity('8.5k')).toBe(8500)
    expect(parseCapacity('0')).toBeUndefined()
    expect(parseCapacity('-5')).toBeUndefined()
    expect(parseCapacity('abc')).toBeUndefined()
    expect(formatCapacity(1_048_576)).toBe('1048576')
    expect(formatCapacity(undefined)).toBe('')
  })

  it('sorts popular providers ahead of cloud/OAuth providers and matches aliases like gemini', () => {
    const rows = [
      row('google-vertex', { nativeAuth: { env: [], oauth: false } }),
      row('azure-openai-responses', { nativeAuth: { env: [], oauth: false } }),
      row('google', { nativeAuth: { env: ['GEMINI_API_KEY'], oauth: false } }),
      row('openai', { nativeAuth: { env: ['OPENAI_API_KEY'], oauth: false } }),
      row('acme'),
    ]
    const sorted = sortAddableRows(rows, 'zh')
    expect(sorted.map((r) => r.entry.provider)).toEqual([
      'google',
      'openai',
      'acme',
      'google-vertex',
      'azure-openai-responses',
    ])
    expect(providerFriendlyName(rows[2]!.entry, 'zh')).toBe('Google Gemini')
    expect(providerPickerLabel(rows[2]!.entry, 'en')).toBe('Google Gemini (google)')
    expect(isSpecialAuthProvider(rows[1]!.entry)).toBe(true)
    expect(isSpecialAuthProvider(rows[2]!.entry)).toBe(false)

    const matched = filterAddableRows(sorted, 'gemini', 'zh')
    expect(matched.map((r) => r.entry.provider)).toEqual(['google', 'google-vertex'])
    expect(filterAddableRows(sorted, 'GEMINI_API_KEY', 'zh').map((r) => r.entry.provider)).toEqual(['google'])
  })

  it('hides native OAuth providers from catalog, search, add-endpoint candidates, and saved rows', () => {
    const hidden = HIDDEN_SETTINGS_PROVIDER_IDS.map((id) => row(id, { nativeAuth: { env: [], oauth: true } }))
    const savedHidden = hidden.map((item) => ({ ...item, configured: true }))
    const visible = [
      row('google', { nativeAuth: { env: ['GEMINI_API_KEY'], oauth: false } }),
      row('google-vertex', { nativeAuth: { env: [], oauth: false } }),
      row('amazon-bedrock', { nativeAuth: { env: ['AWS_ACCESS_KEY_ID', 'AWS_SECRET_ACCESS_KEY'], oauth: false } }),
      row('azure-openai-responses', { nativeAuth: { env: [], oauth: false } }),
      { ...row('openai'), configured: true },
    ]
    const mixed = [...hidden, ...savedHidden, ...visible]

    for (const id of HIDDEN_SETTINGS_PROVIDER_IDS) {
      expect(isHiddenSettingsProvider(id)).toBe(true)
      expect(CATALOG_PROVIDER_META[id]).toBeDefined()
    }
    expect(isHiddenSettingsProvider('google')).toBe(false)
    expect(isHiddenSettingsProvider('google-vertex')).toBe(false)
    expect(isHiddenSettingsProvider('amazon-bedrock')).toBe(false)
    expect(isHiddenSettingsProvider('azure-openai-responses')).toBe(false)

    expect(settingsVisibleRows(mixed).map((item) => item.entry.provider)).toEqual([
      'google',
      'google-vertex',
      'amazon-bedrock',
      'azure-openai-responses',
      'openai',
    ])
    expect(settingsConfiguredRows(mixed).map((item) => item.entry.provider)).toEqual(['openai'])

    const catalog = settingsAddableRows(mixed, '', 'zh').map((item) => item.entry.provider)
    expect(catalog).toEqual(['google', 'google-vertex', 'amazon-bedrock', 'azure-openai-responses'])
    for (const id of HIDDEN_SETTINGS_PROVIDER_IDS) expect(catalog).not.toContain(id)

    for (const query of ['oauth', 'codex', 'copilot', 'antigravity', 'gemini cli', 'google-gemini-cli', 'openai-codex', 'github-copilot']) {
      const found = settingsAddableRows(mixed, query, 'zh').map((item) => item.entry.provider)
      for (const id of HIDDEN_SETTINGS_PROVIDER_IDS) expect(found).not.toContain(id)
    }
    expect(settingsAddableRows(mixed, 'gemini', 'zh').map((item) => item.entry.provider)).toEqual(['google', 'google-vertex'])
    expect(settingsAddableRows(mixed, 'vertex', 'zh').map((item) => item.entry.provider)).toEqual(['google-vertex'])
    expect(settingsAddableRows(mixed, 'bedrock', 'zh').map((item) => item.entry.provider)).toEqual(['amazon-bedrock'])
    expect(settingsAddableRows(mixed, 'azure', 'zh').map((item) => item.entry.provider)).toEqual(['azure-openai-responses'])
  })

  it('keeps an API key field for OpenAI Codex and for OAuth providers that already store a key', () => {
    const codex = { provider: 'openai-codex', settingsNs: 'llm-pi-ai', settingsPath: ['providers', 'openai-codex'], nativeAuth: { env: [], oauth: true } }
    const copilot = { provider: 'github-copilot', settingsNs: 'llm-pi-ai', settingsPath: ['providers', 'github-copilot'], nativeAuth: { env: [], oauth: true } }
    const google = { provider: 'google', settingsNs: 'llm-pi-ai', settingsPath: ['providers', 'google'], nativeAuth: { env: ['GEMINI_API_KEY'], oauth: false } }
    expect(allowsExplicitApiKey(codex)).toBe(true)
    expect(allowsExplicitApiKey(copilot)).toBe(false)
    expect(allowsExplicitApiKey(copilot, { credentialConfigured: true })).toBe(true)
    expect(allowsExplicitApiKey(copilot, { apiKeyEnv: 'COPILOT_API_KEY' })).toBe(true)
    expect(allowsExplicitApiKey(google)).toBe(true)
  })

  it('omits provider on built-in live probes so the catalog shortcut cannot fake success', () => {
    const builtIn = planLiveConnectionProbe({
      declared: false,
      providerId: 'google',
      baseURL: 'https://generativelanguage.googleapis.com/v1beta',
      api: GEMINI_PROTOCOL,
      typedKey: 'AIza-bad',
      savedKeyConfigured: true,
      clearingKey: false,
      urlUnchanged: true,
    })
    expect(builtIn).toEqual({
      ok: true,
      request: {
        baseURL: 'https://generativelanguage.googleapis.com/v1beta',
        api: GEMINI_PROTOCOL,
        apiKey: 'AIza-bad',
      },
    })
    expect(planLiveConnectionProbe({
      declared: false,
      providerId: 'google',
      baseURL: 'https://generativelanguage.googleapis.com/v1beta',
      api: GEMINI_PROTOCOL,
      typedKey: '',
      savedKeyConfigured: true,
      clearingKey: false,
      urlUnchanged: true,
    })).toEqual({ ok: false, reason: 'needs-key' })
  })

  it('passes provider so a custom Gemini test can reuse the saved key when the URL is unchanged', () => {
    const saved = planLiveConnectionProbe({
      declared: true,
      providerId: 'gemini-relay',
      baseURL: 'https://gateway.example.com/v1beta',
      api: GEMINI_PROTOCOL,
      typedKey: '',
      savedKeyConfigured: true,
      clearingKey: false,
      urlUnchanged: true,
    })
    expect(saved).toEqual({
      ok: true,
      request: {
        provider: 'gemini-relay',
        baseURL: 'https://gateway.example.com/v1beta',
        api: GEMINI_PROTOCOL,
      },
    })
    expect(planLiveConnectionProbe({
      declared: true,
      providerId: 'gemini-relay',
      baseURL: 'https://other.example.com/v1beta',
      api: GEMINI_PROTOCOL,
      typedKey: '',
      savedKeyConfigured: true,
      clearingKey: false,
      urlUnchanged: false,
    })).toEqual({ ok: false, reason: 'needs-key' })
    expect(planLiveConnectionProbe({
      declared: true,
      providerId: 'gemini-relay',
      baseURL: 'https://gateway.example.com/v1beta',
      api: GEMINI_PROTOCOL,
      typedKey: '',
      savedKeyConfigured: true,
      clearingKey: true,
      urlUnchanged: true,
    })).toEqual({ ok: false, reason: 'needs-key' })
    expect(endpointsMatch(
      'https://gateway.example.com/v1beta/',
      'https://gateway.example.com/v1beta',
      GEMINI_PROTOCOL,
    )).toBe(true)
  })

  it('normalizes baseURLEnv arrays and strings, returning undefined when empty', () => {
    expect(formatBaseUrlEnv(undefined)).toBeUndefined()
    expect(formatBaseUrlEnv('')).toBeUndefined()
    expect(formatBaseUrlEnv('   ')).toBeUndefined()
    expect(formatBaseUrlEnv([])).toBeUndefined()
    expect(formatBaseUrlEnv(['', '  '])).toBeUndefined()
    expect(formatBaseUrlEnv('OPENAI_BASE_URL')).toBe('OPENAI_BASE_URL')
    expect(formatBaseUrlEnv(['OPENAI_BASE_URL'])).toBe('OPENAI_BASE_URL')
    expect(formatBaseUrlEnv(['ANTHROPIC_BASE_URL', 'ANTHROPIC_API_BASE'])).toBe('ANTHROPIC_BASE_URL, ANTHROPIC_API_BASE')
  })

  it('gates long cache retention strictly to upstream supporting protocols', () => {
    expect(protocolSupportsLongCacheRetention('openai-completions')).toBe(true)
    expect(protocolSupportsLongCacheRetention('openai-responses')).toBe(true)
    expect(protocolSupportsLongCacheRetention('azure-openai-responses')).toBe(true)
    expect(protocolSupportsLongCacheRetention('openai-codex-responses')).toBe(true)
    expect(protocolSupportsLongCacheRetention('anthropic-messages')).toBe(true)
    expect(protocolSupportsLongCacheRetention('google-generative-ai')).toBe(false)
    expect(protocolSupportsLongCacheRetention('google-vertex')).toBe(false)
    expect(protocolSupportsLongCacheRetention('bedrock-converse-stream')).toBe(false)
    expect(protocolSupportsLongCacheRetention('mistral-conversations')).toBe(false)
    expect(protocolSupportsLongCacheRetention(undefined)).toBe(false)
  })
})
