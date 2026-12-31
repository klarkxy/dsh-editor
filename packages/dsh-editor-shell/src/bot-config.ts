/* ui-bot 只注册客户端换段使用的缓存有效期，旧配置中的其他字段保持原样。 */
import type { Context } from '@deepseek-ai/cordis'
import Schema from '@deepseek-ai/schemastery'

export const name = 'dsh-editor-bot-settings'

export const Config = Schema.object({
  cacheTtlMinutes: Schema.union([Schema.const(0), Schema.natural().min(5).max(1440)]).default(60).loose().volatile(),
})

export function apply(_ctx: Context, _config: unknown): void {
  /* Namespace registration is the contribution; the client reads it through settings scopes. */
}
