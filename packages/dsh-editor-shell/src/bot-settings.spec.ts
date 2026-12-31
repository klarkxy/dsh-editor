import { describe, expect, it } from 'vitest'
import { resolveConfig } from '@deepseek-ai/cordis'
import Schema from '@deepseek-ai/schemastery'
import { Config } from './bot-config.ts'
import { BOT_SETTINGS_DEFAULTS, decodeBotSettings } from './bot-settings.ts'

describe('ui-bot cache lifetime', () => {
  const schemas = [Config, new Schema(Config.toJSON())]
  it('preserves the saved TTL independently of any legacy value', () => {
    for (const cacheTtlMinutes of [0, 5, 17, 120, 1440]) {
      for (const idleRecapMinutes of [240, 0, 1.5, null, 'custom', { expression: 'old' }, ['old']]) {
        const input = { idleRecapMinutes, cacheTtlMinutes }
        expect(decodeBotSettings(input)).toEqual({ cacheTtlMinutes })
        for (const schema of schemas) {
          const resolved = resolveConfig({ Config: schema } as never, input)
          expect(resolved.cacheTtlMinutes.get()).toBe(cacheTtlMinutes)
        }
      }
    }
  })

  it('uses the same default in the client and Cordis for absent or invalid TTLs', () => {
    expect(decodeBotSettings(undefined)).toEqual(BOT_SETTINGS_DEFAULTS)
    for (const cacheTtlMinutes of [undefined, -1, 1, 2, 3, 4, 5.5, 1441, 'bad']) {
      const input = { cacheTtlMinutes }
      expect(decodeBotSettings(input)).toEqual(BOT_SETTINGS_DEFAULTS)
      for (const schema of schemas) {
        const resolved = resolveConfig({ Config: schema } as never, input)
        expect(resolved.cacheTtlMinutes.get()).toBe(BOT_SETTINGS_DEFAULTS.cacheTtlMinutes)
      }
    }
  })
})
