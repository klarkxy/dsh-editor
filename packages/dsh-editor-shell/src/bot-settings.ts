/* 客户端从 ui-bot 读取缓存有效期。宿主侧 schema 由 bot-config.ts 注册。 */
export const BOT_SETTINGS_NAMESPACE = 'ui-bot'

export type BotSettings = { cacheTtlMinutes: number }

export const BOT_SETTINGS_DEFAULTS: BotSettings = { cacheTtlMinutes: 60 }

export function decodeBotSettings(value: unknown): BotSettings {
  const ttl = (value as { cacheTtlMinutes?: unknown } | null)?.cacheTtlMinutes
  return typeof ttl === 'number' && Number.isInteger(ttl) && (ttl === 0 || (ttl >= 5 && ttl <= 1440))
    ? { cacheTtlMinutes: ttl }
    : BOT_SETTINGS_DEFAULTS
}
