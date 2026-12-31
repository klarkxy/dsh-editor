import { useMemo, type ReactNode } from 'react'
import {
  DeepViewRoot as DvuiRoot,
  WidgetCard,
  type ButtonHost,
  type MarkdownProps,
  type ViewLabels,
  type WidgetCardProps,
} from '@klarkxy/dsh-deep-view/widget'
import { deepViewStyles } from '@klarkxy/dsh-deep-view/styles'
import { Button } from '../../ui/index.ts'
import { useLocale, type Locale } from '../../i18n/index.ts'
import { Markdown } from '../markdown.tsx'
import { deepViewCopy } from './copy.ts'

/*
 * 编辑器侧的 deep-view 宿主适配：把共享 WidgetCard 接到本机主题、
 * Markdown、按钮与文案表上。卡片只负责视图与回调，状态与 RPC 仍留在
 * 各编辑器卡片组件里。
 */

const STYLE_SELECTOR = 'style[data-dsh-deep-view]'

/** 把 deep-view 的样式文本注入一次到文档 head（插件卸载时不撤销）。 */
export function ensureDeepViewStyles(doc: Document | undefined = typeof document === 'undefined' ? undefined : document): void {
  if (!doc?.head || doc.head.querySelector(STYLE_SELECTOR)) return
  const style = doc.createElement('style')
  style.setAttribute('data-dsh-deep-view', '')
  style.textContent = deepViewStyles
  doc.head.appendChild(style)
}

/** `.dvui-root` 包裹层：按宿主文档主题同步 data-dvui-scheme，并确保深链样式已挂载。 */
export function DeepViewRoot(props: { children?: ReactNode; className?: string }) {
  ensureDeepViewStyles()
  return <DvuiRoot className={props.className}>{props.children}</DvuiRoot>
}

/** 卡片文本节点先用编辑器 Markdown 渲染。 */
export function ShellViewMarkdown(props: MarkdownProps) {
  return <Markdown text={props.text} />
}

/** 把 deep-view 的按钮契约映射到原稿 Button。 */
export const ShellViewButton: ButtonHost = function ShellViewButton({ variant, size, ...rest }) {
  const mapped = variant === 'primary' ? 'primary' : variant === 'outline' || variant === 'toolbar' ? 'secondary' : 'ghost'
  return <Button {...rest} variant={mapped} size={size === 'sm' ? 'sm' : 'md'} />
}

export type DeepViewBindings = {
  locale: Locale
  t: (key: string, params?: Record<string, unknown>) => string
  labels: ViewLabels
}

export function useDeepViewBindings(): DeepViewBindings {
  const locale = useLocale()
  return useMemo(() => ({ locale, ...deepViewCopy(locale) }), [locale])
}

export type EditorWidgetCardProps = Omit<WidgetCardProps, 'Markdown' | 'ButtonComponent' | 't' | 'labels'>

/** 统一绑定编辑器 Markdown / Button / 文案表的 WidgetCard。 */
export function DeepViewCard(props: EditorWidgetCardProps) {
  const bindings = useDeepViewBindings()
  return (
    <WidgetCard
      {...props}
      Markdown={ShellViewMarkdown}
      ButtonComponent={ShellViewButton}
      t={bindings.t}
      labels={bindings.labels}
    />
  )
}
