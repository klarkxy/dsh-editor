import { describe, expect, it } from 'vitest'
import Schema from '@deepseek-ai/schemastery'
import { Config } from './bot-config.ts'
import { BOT_SETTINGS_DEFAULTS, decodeBotSettings } from './bot-settings.ts'

describe('ui-bot settings decode', () => {
  it('applies defaults for missing or invalid fields', () => {
    expect(decodeBotSettings(undefined)).toEqual(BOT_SETTINGS_DEFAULTS)
    expect(decodeBotSettings({})).toEqual(BOT_SETTINGS_DEFAULTS)
    expect(decodeBotSettings({ idleRecapMinutes: 0, cacheTtlMinutes: 3 })).toEqual(BOT_SETTINGS_DEFAULTS)
    expect(decodeBotSettings({ idleRecapMinutes: 500 })).toEqual({ ...BOT_SETTINGS_DEFAULTS })
  })

  it('keeps valid values and lets 0 mean never-expire', () => {
    expect(decodeBotSettings({ idleRecapMinutes: 30, cacheTtlMinutes: 0 })).toEqual({ idleRecapMinutes: 30, cacheTtlMinutes: 0 })
    expect(decodeBotSettings({ idleRecapMinutes: 15, cacheTtlMinutes: 120 })).toEqual({ idleRecapMinutes: 15, cacheTtlMinutes: 120 })
  })
})

describe('ui-bot Config schema parity (#18)', () => {
  it('accepts 0 and integers 5..1440 for cacheTtlMinutes and integers 1..240 for idleRecapMinutes', () => {
    const rehydrated = new Schema(Config.toJSON())
    for (const schema of [Config, rehydrated]) {
      expect(() => schema({})).not.toThrow()
      expect(() => schema({ idleRecapMinutes: 1, cacheTtlMinutes: 0 })).not.toThrow()
      expect(() => schema({ idleRecapMinutes: 15, cacheTtlMinutes: 5 })).not.toThrow()
      expect(() => schema({ idleRecapMinutes: 240, cacheTtlMinutes: 1440 })).not.toThrow()
    }
  })

  it('rejects 1..4, non-integers, and out-of-range values identically across Config and serialized schema', () => {
    const rehydrated = new Schema(Config.toJSON())
    for (const schema of [Config, rehydrated]) {
      for (const badTtl of [-1, 1, 2, 3, 4, 5.5, 1441]) {
        expect(() => schema({ cacheTtlMinutes: badTtl })).toThrow()
      }
      for (const badIdle of [-1, 0, 1.5, 241]) {
        expect(() => schema({ idleRecapMinutes: badIdle })).toThrow()
      }
    }
  })
})
