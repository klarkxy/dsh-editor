export const BOT_SETTINGS_NAMESPACE = 'ui-bot'

export type BotSettings = {
  idleRecapMinutes: number
  cacheTtlMinutes: number
}

export const BOT_SETTINGS_DEFAULTS: BotSettings = {
  idleRecapMinutes: 15,
  cacheTtlMinutes: 60,
}

/** Decode raw `ui-bot` namespace values; invalid fields fall back to defaults one by one. */
export function decodeBotSettings(value: unknown): BotSettings {
  const raw = value && typeof value === 'object' ? (value as Record<string, unknown>) : {}
  const idle = raw.idleRecapMinutes
  const ttl = raw.cacheTtlMinutes
  return {
    idleRecapMinutes: typeof idle === 'number' && Number.isInteger(idle) && idle >= 1 && idle <= 240
      ? idle
      : BOT_SETTINGS_DEFAULTS.idleRecapMinutes,
    cacheTtlMinutes: typeof ttl === 'number' && Number.isInteger(ttl) && ttl >= 0 && ttl <= 1440 && (ttl === 0 || ttl >= 5)
      ? ttl
      : BOT_SETTINGS_DEFAULTS.cacheTtlMinutes,
  }
}
