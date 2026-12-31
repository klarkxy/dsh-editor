import { describe, expect, it } from 'vitest'
import { renderToStaticMarkup } from 'react-dom/server'
import { createElement, type ReactNode } from 'react'
import { CHAT_MARKDOWN_FENCE_SLOT, Markdown, type MarkdownFenceProps } from './markdown.tsx'
import type { SettingsRenderSlot } from './settings-plugins.tsx'
import type { EditorSessionReference } from '../dsh-compat.ts'

function render(text: string): string {
  return renderToStaticMarkup(createElement(Markdown, { text }))
}

function sessionRef(sessionId = 'session-1'): EditorSessionReference {
  return {
    sessionId,
    binding: { session: { sessionId } as never },
    ready: Promise.resolve({ session: { sessionId } as never }),
    release: () => {},
  }
}

function FenceProvider(props: { session: unknown; children?: ReactNode }) {
  return createElement('section', { 'data-session-provider': String((props.session as { sessionId?: string }).sessionId) }, props.children)
}

describe('chat markdown renderer', () => {
  it('renders inline emphasis, code, strike, and links', () => {
    const html = render('普通 **粗体** *斜体* ~~删除~~ `代码` [官网](https://example.com)')
    expect(html).toContain('<strong>粗体</strong>')
    expect(html).toContain('<em>斜体</em>')
    expect(html).toContain('<del>删除</del>')
    expect(html).toContain('<code>代码</code>')
    expect(html).toContain('<a href="https://example.com">官网</a>')
  })

  it('downgrades non-http links to plain text', () => {
    const html = render('[坏](javascript:alert(1))')
    expect(html).not.toContain('javascript:')
    expect(html).not.toContain('<a')
    expect(html).toContain('坏')
  })

  it('renders headings, lists, quotes, code blocks, and rules', () => {
    const html = render('# 标题\n\n- 一\n- 二\n\n> 引用\n\n```ts\nconst x = 1\n```\n\n---')
    expect(html).toContain('<h1>标题</h1>')
    expect(html).toContain('<li>一</li>')
    expect(html).toContain('<blockquote>')
    expect(html).toContain('language-ts')
    expect(html).toContain('<hr')
  })

  it('never emits raw HTML from the model', () => {
    const html = render('<script>alert(1)</script>\n\n**安全**')
    expect(html).not.toContain('<script>')
    expect(html).toContain('<strong>安全</strong>')
  })

  it('routes a language fence through the DSH markdown fence slot inside the session provider', () => {
    const calls: Array<{ key: string; owner: unknown; opts: unknown }> = []
    const renderSlot: SettingsRenderSlot = (key, owner, opts) => {
      calls.push({ key, owner, opts })
      return createElement('div', { 'data-fence': String((owner as { lang?: string }).lang) }, opts?.children)
    }
    const props: { text: string } & MarkdownFenceProps = {
      text: '```deepui\n{"title":"x"}\n```',
      renderSlot,
      session: sessionRef(),
      SessionProvider: FenceProvider,
    }
    const html = renderToStaticMarkup(createElement(Markdown, props))
    expect(calls).toHaveLength(1)
    expect(calls[0]!.key).toBe(CHAT_MARKDOWN_FENCE_SLOT)
    expect(calls[0]!.owner).toEqual({ lang: 'deepui', code: '{"title":"x"}', streaming: false, meta: undefined })
    expect(calls[0]!.opts).toMatchObject({ entryKey: 'deepui' })
    expect(calls[0]!.opts).toHaveProperty('children')
    expect(html).toContain('data-session-provider="session-1"')
    expect(html).toContain('data-fence="deepui"')
    /* The fallback passed as `children` renders only because the fake layer echoes it. */
    expect(html).toContain('<div data-fence="deepui"><pre><code class="language-deepui">')
    expect(html).not.toContain('<pre><pre')
  })

  it('lowercases the fence language and marks streaming only when asked', () => {
    const calls: Array<{ key: string; owner: unknown; opts: unknown }> = []
    const renderSlot: SettingsRenderSlot = (key, owner, opts) => {
      calls.push({ key, owner, opts })
      return opts?.children
    }
    const html = renderToStaticMarkup(createElement(Markdown, {
      text: '```DeepUI\n{"title":"流式"}\n```',
      renderSlot,
      session: sessionRef(),
      SessionProvider: FenceProvider,
      streaming: true,
    }))
    expect(calls[0]!.owner).toEqual({ lang: 'deepui', code: '{"title":"流式"}', streaming: true, meta: undefined })
    expect(calls[0]!.opts).toMatchObject({ entryKey: 'deepui' })
    /* renderSlot returning the passed fallback renders the plain block once. */
    expect(html.match(/<pre/g)).toHaveLength(1)
    expect(html).toContain('language-DeepUI')
  })

  it('falls back to a plain code block without slot wiring or a retained session', () => {
    const html = render('```deepui\nplain\n```')
    expect(html).toContain('<pre><code class="language-deepui">plain')
    expect(html.match(/<pre/g)).toHaveLength(1)
    expect(html).not.toContain('<pre><pre')

    let calls = 0
    const renderSlot: SettingsRenderSlot = () => { calls += 1; return null }
    const noSession = renderToStaticMarkup(createElement(Markdown, { text: '```deepui\nplain\n```', renderSlot, SessionProvider: FenceProvider }))
    expect(calls).toBe(0)
    expect(noSession).toContain('<pre><code class="language-deepui">plain')
    const noProvider = renderToStaticMarkup(createElement(Markdown, { text: '```deepui\nplain\n```', renderSlot, session: sessionRef() }))
    expect(calls).toBe(0)
    expect(noProvider).toContain('<pre><code class="language-deepui">plain')
  })

  it('cuts the fence language at the first character outside [A-Za-z0-9_-], matching the host contract', () => {
    const calls: Array<{ key: string; owner: unknown; opts: unknown }> = []
    const renderSlot: SettingsRenderSlot = (key, owner, opts) => {
      calls.push({ key, owner, opts })
      return opts?.children
    }
    const common = { renderSlot, session: sessionRef(), SessionProvider: FenceProvider }
    const cpp = renderToStaticMarkup(createElement(Markdown, { ...common, text: '```c++\nint x;\n```' }))
    expect(calls[0]!.owner).toMatchObject({ lang: 'c' })
    expect(calls[0]!.opts).toMatchObject({ entryKey: 'c' })
    expect(cpp).toContain('<pre><code class="language-c++">')
    const csharp = renderToStaticMarkup(createElement(Markdown, { ...common, text: '```C#\nclass A {}\n```' }))
    expect(calls[1]!.owner).toMatchObject({ lang: 'c' })
    expect(calls[1]!.opts).toMatchObject({ entryKey: 'c' })
    expect(csharp).toContain('<pre><code class="language-C#">')
  })

  it('keeps inline code and unlabeled fences on the plain renderer', () => {
    let calls = 0
    const renderSlot: SettingsRenderSlot = () => { calls += 1; return null }
    const html = renderToStaticMarkup(createElement(Markdown, {
      text: '行内 `code` 与\n\n```\n无语言\n```',
      renderSlot,
      session: sessionRef(),
      SessionProvider: FenceProvider,
    }))
    expect(calls).toBe(0)
    expect(html).toContain('<code>code</code>')
    expect(html).toContain('<pre><code>无语言')
  })
})
