import type { ReactNode } from 'react'

/*
 * Vitest 下替代 @deepseek-ai/dsh-client-ui-primitives：该官方包在 Node 里
 * 只导出插件入口 apply；deep-view 的 widget 仅从中取 Menu（图表菜单），
 * 卡片的其它节点不经过它，这里给出空渲染桩。
 */
export function Menu(props: { anchor?: ReactNode }): ReactNode {
  return props?.anchor ?? null
}
