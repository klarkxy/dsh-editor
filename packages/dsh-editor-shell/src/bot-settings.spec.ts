import { describe, expect, it } from 'vitest'
import { resolveConfig } from '@deepseek-ai/cordis'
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

describe('ui-bot Config schema parity and legacy coercion (#2)', () => {
  const unwrap = (resolved: { idleRecapMinutes: { get(): number }; cacheTtlMinutes: { get(): number } }) => ({
    idleRecapMinutes: resolved.idleRecapMinutes.get(),
    cacheTtlMinutes: resolved.cacheTtlMinutes.get(),
  })

  it('accepts 0 and integers 5..1440 for cacheTtlMinutes and integers 1..240 for idleRecapMinutes', () => {
    const rehydrated = new Schema(Config.toJSON())
    for (const schema of [Config, rehydrated]) {
      expect(unwrap(resolveConfig({ Config: schema } as never, {}))).toEqual(BOT_SETTINGS_DEFAULTS)
      expect(unwrap(resolveConfig({ Config: schema } as never, { idleRecapMinutes: 1, cacheTtlMinutes: 0 }))).toEqual({ idleRecapMinutes: 1, cacheTtlMinutes: 0 })
      expect(unwrap(resolveConfig({ Config: schema } as never, { idleRecapMinutes: 15, cacheTtlMinutes: 5 }))).toEqual({ idleRecapMinutes: 15, cacheTtlMinutes: 5 })
      expect(unwrap(resolveConfig({ Config: schema } as never, { idleRecapMinutes: 240, cacheTtlMinutes: 1440 }))).toEqual({ idleRecapMinutes: 240, cacheTtlMinutes: 1440 })
    }
  })

  it('coerces legacy and out-of-range values to defaults per field without rejecting the ui-bot section', () => {
    const rehydrated = new Schema(Config.toJSON())
    for (const schema of [Config, rehydrated]) {
      /* Legacy cacheTtlMinutes (e.g. 3) or decimal values (15.5) must not fail Cordis startup,
         and valid sibling fields in the same ui-bot section must be preserved. */
      expect(unwrap(resolveConfig({ Config: schema } as never, { idleRecapMinutes: 30, cacheTtlMinutes: 3 }))).toEqual({
        idleRecapMinutes: 30,
        cacheTtlMinutes: BOT_SETTINGS_DEFAULTS.cacheTtlMinutes,
      })
      expect(unwrap(resolveConfig({ Config: schema } as never, { idleRecapMinutes: 15.5, cacheTtlMinutes: 120 }))).toEqual({
        idleRecapMinutes: BOT_SETTINGS_DEFAULTS.idleRecapMinutes,
        cacheTtlMinutes: 120,
      })
      for (const badTtl of [-1, 1, 2, 3, 4, 5.5, 1441, 'bad']) {
        expect(unwrap(resolveConfig({ Config: schema } as never, { cacheTtlMinutes: badTtl }))).toEqual(BOT_SETTINGS_DEFAULTS)
      }
      for (const badIdle of [-1, 0, 1.5, 241, 'bad']) {
        expect(unwrap(resolveConfig({ Config: schema } as never, { idleRecapMinutes: badIdle }))).toEqual(BOT_SETTINGS_DEFAULTS)
      }
    }
  })
})
