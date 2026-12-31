import { useMemo, type ComponentProps, type ComponentType, type ReactNode } from 'react'
import {
  DeepViewRoot as DvuiRoot,
  WidgetCard,
  type ButtonHost,
  type MarkdownProps,
  type ViewLabels,
  type WidgetCardProps,
} from '@klarkxy/dsh-deep-view/widget'
import { deepViewStyles } from '@klarkxy/dsh-deep-view/styles'
import { uiEn, uiZh } from '@klarkxy/dsh-deep-view/copy'
import type { ShellToolSeatContext } from 'dsh-editor-seats'
import { SeatButton } from 'dsh-editor-seats/seat-button'
import { intlLocale } from './messages.ts'

/*
 * 记忆面板侧的 deep-view 宿主适配：把共享 WidgetCard 接到本机的原生
 * 按钮（SeatButton）、纯文本渲染与文案表上。卡片只负责视图与动作，
 * 记录读取 / 确认 / 撤销仍留在 panel.tsx。
 */

const STYLE_SELECTOR = 'style[data-dsh-deep-view]'

/** 把 deep-view 的样式文本注入一次到文档 head（面板卸载时不撤销）。 */
export function ensureDeepViewStyles(doc: Document | undefined = typeof document === 'undefined' ? undefined : document): void {
  if (!doc?.head || doc.head.querySelector(STYLE_SELECTOR)) return
  const style = doc.createElement('style')
  style.setAttribute('data-dsh-deep-view', '')
  style.textContent = deepViewStyles
  doc.head.appendChild(style)
}

/** `.dvui-root` 包裹层：按宿主文档主题同步 data-dvui-scheme，并确保样式已挂载。 */
export function MemoryDeepViewRoot(props: { children?: ReactNode; className?: string }) {
  ensureDeepViewStyles()
  return <DvuiRoot className={props.className}>{props.children}</DvuiRoot>
}

/** 面板没有 Markdown 渲染器：文本按纯文本显示，保留换行。 */
export function MemoryViewMarkdown(props: MarkdownProps) {
  return <div className="memory-dv-text">{props.text}</div>
}

type MemoryViewButtonProps = ComponentProps<'button'> & {
  variant?: 'primary' | 'ghost' | 'outline' | 'toolbar'
  size?: 'sm' | 'md'
  'data-tone'?: string
}

function createMemoryViewButton(host: ShellToolSeatContext['Button'] | undefined, inChat: boolean): ButtonHost {
  return function MemoryViewButton({ variant, size = 'sm', className, children, ...rest }: MemoryViewButtonProps) {
    const primary = variant === 'primary'
    if (host) {
      const Host = host as ComponentType<MemoryViewButtonProps>
      return <Host {...rest} variant={primary ? 'primary' : undefined} size={size} className={className}>{children}</Host>
    }
    if (inChat) {
      /* 聊天卡渲染在 shell 里但没有宿主按钮：沿用 shell Button 的类与属性契约取同一套 .dsh-button 外观。 */
      return (
        <button
          type="button"
          {...rest}
          className={['dsh-button', className].filter(Boolean).join(' ')}
          data-variant={primary ? 'primary' : 'ghost'}
          data-size={size}>
          {children}
        </button>
      )
    }
    return (
      <SeatButton
        variant={primary ? 'primary' : undefined}
        className={className}
        {...(rest as ComponentProps<typeof SeatButton>)}>
        {children}
      </SeatButton>
    )
  }
}

type MemoryLocale = 'zh' | 'en'

/* WidgetCard 可能读到的 widget 层翻译键（与 deep-view 的 createViewT 口径一致）。 */
const VIEW_KEYS: Readonly<Record<string, keyof typeof uiZh>> = {
  Copy: 'copy',
  Copied: 'copied',
  Footnotes: 'footnotes',
  Value: 'value',
  View: 'view',
  Options: 'options',
  Submit: 'submit',
  Cancel: 'cancel',
  Confirm: 'confirm',
  Send: 'send',
  Selected: 'selected',
  'Other…': 'otherPlaceholder',
  'Type your own…': 'customOptionPlaceholder',
  Expand: 'expand',
  Collapse: 'collapse',
  Details: 'details',
  Tabs: 'tabs',
  Progress: 'progress',
  'Copy failed': 'copyFailed',
  'Copy as Markdown table': 'copyMarkdown',
  'This card has no table data to copy.': 'copyEmpty',
  'Dismiss view': 'dismissView',
  'Image unavailable': 'imageUnavailable',
}

function interpolate(template: string, params?: Record<string, unknown>): string {
  if (!params) return template
  return template.replace(/\{(\w+)\}/g, (_, name: string) => String(params[name] ?? `{${name}}`))
}

export type MemoryDeepViewCopy = {
  t: (key: string, params?: Record<string, unknown>) => string
  labels: ViewLabels
}

export function memoryDeepViewCopy(locale: MemoryLocale): MemoryDeepViewCopy {
  const table: Record<string, string> = locale === 'en' ? uiEn : uiZh
  const lookup = (key: string, params?: Record<string, unknown>): string => {
    const mapped = VIEW_KEYS[key]
    const template = mapped ? table[mapped] : undefined
    return interpolate(template ?? key, params)
  }
  return {
    t: lookup,
    labels: {
      code: {
        copyLabel: table.copy ?? 'Copy',
        copiedLabel: table.copied ?? 'Copied',
      },
      footnotes: table.footnotes ?? 'Footnotes',
    },
  }
}

export type MemoryWidgetCardProps = Omit<WidgetCardProps, 'Markdown' | 'ButtonComponent' | 't' | 'labels'> & {
  hostButton?: ShellToolSeatContext['Button']
  inChat?: boolean
}

/** 统一绑定本机纯文本渲染 / 按钮 / 文案表的 WidgetCard。 */
export function MemoryDeepViewCard({ hostButton, inChat = false, ...props }: MemoryWidgetCardProps) {
  const locale: MemoryLocale = intlLocale() === 'en' ? 'en' : 'zh'
  const bindings = useMemo(() => memoryDeepViewCopy(locale), [locale])
  const ButtonComponent = useMemo(() => createMemoryViewButton(hostButton, inChat), [hostButton, inChat])
  return (
    <WidgetCard
      {...props}
      Markdown={MemoryViewMarkdown}
      ButtonComponent={ButtonComponent}
      t={bindings.t}
      labels={bindings.labels}
    />
  )
}
