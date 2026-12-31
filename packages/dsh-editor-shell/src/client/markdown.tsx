import { Children, cloneElement, createContext, isValidElement, memo, useContext, useMemo, type ComponentType, type ReactElement, type ReactNode } from 'react'
import { Box } from '../ui/index.ts'
import ReactMarkdown, { defaultUrlTransform } from 'react-markdown'
import remarkGfm from 'remark-gfm'
import { windowBridge } from '../model/window-controls.ts'
import type { SettingsRenderSlot } from './settings-plugins.tsx'
import type { EditorSessionReference } from '../dsh-compat.ts'
import { useOfficialSessionProvider } from './official-surfaces.tsx'

/*
 * 聊天回复的 Markdown 渲染。react-markdown 产出 React 节点、不经过
 * innerHTML,模型输出不可信也不构成 XSS;链接只允许 http(s),
 * 其余协议(file:、javascript:…)降级为纯文本,与原手写渲染器行为一致。
 * GFM 覆盖删除线等对话高频语法。
 */

/** DSH 官方聊天围栏 hoc 槽位的名字；插件（如 deep-view）按语言注册层。 */
export const CHAT_MARKDOWN_FENCE_SLOT = 'conversation.chat.markdown.fence'

type SessionProvider = ComponentType<{ session: unknown; children?: ReactNode }>

export type MarkdownFenceProps = {
  /** 根入口注入的 renderSlot；缺省或未注入会话时围栏退回普通代码块。 */
  renderSlot?: SettingsRenderSlot
  /** 保留中的会话引用，供 session 作用域槽位绑定。 */
  session?: EditorSessionReference | null
  /** 渲染器提供的 SessionProvider；缺省时读 OfficialSurfaceProvider。 */
  SessionProvider?: SessionProvider
  /** 仅正在流式输出的回复为 true；历史消息保持 false。 */
  streaming?: boolean
}

type FenceContextValue = {
  renderSlot?: SettingsRenderSlot
  session?: EditorSessionReference
  SessionProvider?: SessionProvider
  streaming: boolean
}

const FenceContext = createContext<FenceContextValue>({ streaming: false })

function safeHref(url: string): string | undefined {
  const out = defaultUrlTransform(url)
  return /^https?:\/\//i.test(out) ? out : undefined
}

function PlainLink(props: { href?: string; children?: ReactNode }) {
  if (!props.href) return <>{props.children}</>
  const href = props.href
  /* 桌面端 shell 禁止窗内导航与新窗口(will-navigate/setWindowOpenHandler),
     外链统一交给主进程白名单校验后的系统浏览器;web 端退化为新标签页。 */
  return <a
    href={href}
    onClick={(event) => {
      event.preventDefault()
      const bridge = windowBridge()
      if (bridge?.openExternal) {
        bridge.openExternal(href)
        return
      }
      globalThis.open?.(href, '_blank', 'noopener,noreferrer')
    }}>
    {props.children}
  </a>
}

function fenceText(children: ReactNode): string {
  return Children.toArray(children).map((child) => typeof child === 'string' ? child : '').join('')
}

/** 带语言的围栏交给 hoc 层；没有层或未注入槽位时渲染原样代码块。 */
function ChatFenceCode(props: { lang: string; className?: string; raw?: ReactNode }) {
  const { renderSlot, session, SessionProvider, streaming } = useContext(FenceContext)
  const raw = props.raw
  const body = fenceText(raw)
  const code = body.endsWith('\n') ? body.slice(0, -1) : body
  const fallback = <pre><code className={props.className}>{raw}</code></pre>
  if (!renderSlot || !SessionProvider || !session?.sessionId) return fallback
  return (
    <SessionProvider session={session}>
      {renderSlot(
        CHAT_MARKDOWN_FENCE_SLOT,
        { lang: props.lang, code, streaming, meta: undefined },
        { entryKey: props.lang, children: fallback },
      )}
    </SessionProvider>
  )
}

/**
 * react-markdown 的 code 组件：围栏交给 ChatFenceCode，行内代码保持原样。
 * 语言词取 `[\w-]+` 与官方宿主一致：DSH MarkdownDelegate 规定 info string
 * 的语言词在首个不属字母、数字、`_`、`-` 的字符处截断再转小写（`c++` → `c`），
 * 见 `dsh-client-ui-primitives/src/client/markdown/render.tsx` 的 `renderCode`。
 */
function ChatCode(props: { className?: string; children?: ReactNode; block?: boolean }) {
  const match = /(?:^|\s)language-([\w-]+)/.exec(props.className ?? '')
  if (!match) {
    return props.block
      ? <pre><code className={props.className}>{props.children}</code></pre>
      : <code className={props.className}>{props.children}</code>
  }
  return <ChatFenceCode lang={match[1]!.toLowerCase()} className={props.className} raw={props.children} />
}

/** 代码围栏的 pre 由 ChatFenceCode 自己决定外壳，避免把卡片包进 pre。 */
function ChatPre(props: { children?: ReactNode }) {
  const only = Children.toArray(props.children)
  if (only.length === 1 && isValidElement(only[0]) && only[0].type === ChatCode) {
    return cloneElement(only[0] as ReactElement<{ block?: boolean }>, { block: true })
  }
  return <pre>{props.children}</pre>
}

const COMPONENTS = { a: PlainLink, code: ChatCode, pre: ChatPre }

export const Markdown = memo(function Markdown(props: { text: string } & MarkdownFenceProps) {
  const contextProvider = useOfficialSessionProvider()
  const SessionProvider = props.SessionProvider ?? contextProvider
  const fence = useMemo<FenceContextValue>(() => ({
    renderSlot: props.renderSlot,
    session: props.session ?? undefined,
    SessionProvider,
    streaming: props.streaming === true,
  }), [props.renderSlot, props.session, SessionProvider, props.streaming])
  return (
    <Box className="chat-markdown">
      <FenceContext.Provider value={fence}>
        <ReactMarkdown
          remarkPlugins={[remarkGfm]}
          urlTransform={safeHref}
          components={COMPONENTS}
        >
          {props.text}
        </ReactMarkdown>
      </FenceContext.Provider>
    </Box>
  )
})
