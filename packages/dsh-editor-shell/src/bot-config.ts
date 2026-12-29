/*
 * 搭档对话的宿主设置半侧：命名空间 ui-bot 记录闲置回顾与缓存有效期，
 * 宿主侧闲置回顾与客户端换段逻辑共同经设置 scope 读取。
 */
import type { Context } from '@deepseek-ai/cordis'
import Schema from '@deepseek-ai/schemastery'

export const name = 'dsh-editor-bot-settings'

export const Config = Schema.object({
  idleRecapMinutes: Schema.natural().min(1).max(240).default(15).loose().volatile(),
  cacheTtlMinutes: Schema.union([Schema.const(0), Schema.natural().min(5).max(1440)]).default(60).loose().volatile(),
})

export function apply(_ctx: Context, _config: unknown): void {
  /* Namespace registration is the contribution; the client reads it through settings scopes. */
}
