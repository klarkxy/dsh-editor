import { createElement, useState, type ReactElement, type ReactNode } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ChatRowView } from './chat-cards.tsx'
import { ChatSecretText, SecretTokenSpan } from './chat-secret-text.tsx'
import { resetLocaleForTests, setLocale } from '../i18n/index.ts'
import type { ShellContext } from './shared.ts'

let stateOverride: (() => [unknown, (next: unknown) => void]) | undefined

vi.mock('react', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react')>()
  return {
    ...actual,
    useState: (initial?: unknown) => stateOverride ? stateOverride() : actual.useState(initial),
    useSyncExternalStore: (subscribe: () => () => void, getSnapshot: () => unknown, getServerSnapshot?: () => unknown) =>
      stateOverride ? getSnapshot() : actual.useSyncExternalStore(subscribe, getSnapshot, getServerSnapshot),
  }
})

afterEach(() => {
  stateOverride = undefined
  resetLocaleForTests()
  vi.restoreAllMocks()
})

describe('ChatSecretText', () => {
  it('renders plain user text without secret spans or toggles', () => {
    const html = renderToStaticMarkup(createElement(ChatSecretText, { text: '请帮我润色这段对话。' }))
    expect(html).toBe('请帮我润色这段对话。')
    expect(html).not.toContain('dsh-chat-secret')
  })

  it('renders recognized credentials masked by default with accessible toggle button', () => {
    const key = 'sk-test-1234567890abcdefghij'
    const html = renderToStaticMarkup(createElement(ChatSecretText, { text: `密钥：${key}` }))
    expect(html).toContain('密钥：')
    expect(html).toContain('sk-test-')
    expect(html).not.toContain(key)
    expect(html).toContain('data-testid="dsh-chat-secret"')
    expect(html).toContain('data-revealed="false"')
    expect(html).toContain('data-testid="dsh-chat-secret-toggle"')
    expect(html).toContain('aria-pressed="false"')
    expect(html).toContain('aria-label="显示密钥"')

    setLocale('en')
    const enHtml = renderToStaticMarkup(createElement(ChatSecretText, { text: `Key: ${key}` }))
    expect(enHtml).toContain('aria-label="Show secret"')
  })

  it('integrates into user rows in ChatRowView without mutating row.text or masking assistant rows', () => {
    const key = 'sk-live-9876543210abcdefghij'
    const userRow = { id: 'u1', role: 'user' as const, text: `使用 ${key}` }
    const userHtml = renderToStaticMarkup(createElement(ChatRowView, {
      row: userRow,
      ctx: {} as ShellContext,
      sessionId: 's1',
      locale: 'zh',
      cardTick: 0,
      enter: false,
      messageCardContext: { sessionId: 's1', locale: 'zh', onApplied: () => {}, refresh: () => {}, note: () => {} },
      onApplied: () => {},
    }))
    expect(userHtml).toContain('dsh-partner__bubble')
    expect(userHtml).toContain('data-testid="dsh-chat-secret"')
    expect(userHtml).not.toContain(key)
    expect(userRow.text).toBe(`使用 ${key}`)

    const assistantRow = { id: 'a1', role: 'assistant' as const, text: `回显 ${key}` }
    const assistantHtml = renderToStaticMarkup(createElement(ChatRowView, {
      row: assistantRow,
      ctx: {} as ShellContext,
      sessionId: 's1',
      locale: 'zh',
      cardTick: 0,
      enter: false,
      messageCardContext: { sessionId: 's1', locale: 'zh', onApplied: () => {}, refresh: () => {}, note: () => {} },
      onApplied: () => {},
    }))
    expect(assistantHtml).not.toContain('dsh-chat-secret')
    expect(assistantHtml).toContain(key)
  })

  it('masks a private-key body in a user bubble after quote parsing splits off the header', () => {
    const body = 'MIIEpAIBAAKCAQEA'
    const userRow = {
      id: 'u1',
      role: 'user' as const,
      text: `> -----BEGIN RSA PRIVATE KEY-----\n${body}\n-----END RSA PRIVATE KEY-----`,
    }
    const html = renderToStaticMarkup(createElement(ChatRowView, {
      row: userRow,
      ctx: {} as ShellContext,
      sessionId: 's1',
      locale: 'zh',
      cardTick: 0,
      enter: false,
      messageCardContext: { sessionId: 's1', locale: 'zh', onApplied: () => {}, refresh: () => {}, note: () => {} },
      onApplied: () => {},
    }))
    expect(html).toContain('dsh-partner__bubble')
    expect(html).toContain('data-testid="dsh-chat-user-quote"')
    expect(html).toContain('data-testid="dsh-chat-secret"')
    expect(html).toContain('-----BEGIN RSA PRIVATE KEY-----')
    expect(html).not.toContain(body)
    expect(userRow.text).toContain(body)
  })

  it('masks a quoted URL password that contains non-BMP characters', () => {
    const password = `pass\u{1F511}word`
    const userRow = {
      id: 'u1',
      role: 'user' as const,
      text: `> postgres://admin:${password}@db.example.com\n\n请帮我看这条连接`,
    }
    const html = renderToStaticMarkup(createElement(ChatRowView, {
      row: userRow,
      ctx: {} as ShellContext,
      sessionId: 's1',
      locale: 'zh',
      cardTick: 0,
      enter: false,
      messageCardContext: { sessionId: 's1', locale: 'zh', onApplied: () => {}, refresh: () => {}, note: () => {} },
      onApplied: () => {},
    }))
    expect(html).toContain('dsh-partner__bubble')
    expect(html).toContain('data-testid="dsh-chat-user-quote"')
    expect(html).toContain('data-testid="dsh-chat-secret"')
    expect(html).toContain('postgres://admin:')
    expect(html).toContain('@db.example.com')
    expect(html).not.toContain(password)
    expect(html).not.toContain('word')
    expect(html).not.toContain('\u{1F511}')
    expect(userRow.text).toContain(password)
  })

  it('toggles reveal/hide state and re-masks when credential raw value changes', () => {
    let state: string | undefined
    const setState = (next: unknown) => {
      state = typeof next === 'function' ? (next as (prev: string | undefined) => string | undefined)(state) : next as string | undefined
    }
    stateOverride = () => [state, setState]
    void useState

    type El = ReactElement<{ children?: ReactNode; onClick?: () => void; 'aria-pressed'?: boolean; 'aria-label'?: string }>
    const findButton = (node: ReactNode): El | undefined => {
      if (!node || typeof node !== 'object') return undefined
      if (Array.isArray(node)) {
        for (const item of node) {
          const hit = findButton(item)
          if (hit) return hit
        }
        return undefined
      }
      if ('type' in node && node.type === 'button') return node as El
      if ('props' in node) return findButton((node as El).props.children)
      return undefined
    }
    const textOf = (node: ReactNode): string => {
      if (typeof node === 'string') return node
      if (Array.isArray(node)) return node.map(textOf).join('')
      if (node && typeof node === 'object' && 'props' in node) return textOf((node as El).props.children)
      return ''
    }

    const raw1 = 'sk-alpha-1234567890abcdefgh'
    const masked1 = `sk-alpha${'*'.repeat(raw1.length - 8)}`
    const maskedTree = SecretTokenSpan({ raw: raw1, masked: masked1 }) as El
    const maskedHtml = renderToStaticMarkup(maskedTree)
    expect(maskedTree.props['data-revealed' as keyof typeof maskedTree.props]).toBe('false')
    expect(maskedHtml).toContain('sk-alpha')
    expect(maskedHtml).not.toContain(raw1)
    const revealBtn = findButton(maskedTree)!
    expect(revealBtn.props['aria-pressed']).toBe(false)
    expect(revealBtn.props['aria-label']).toBe('显示密钥')

    revealBtn.props.onClick?.()
    const revealedTree = SecretTokenSpan({ raw: raw1, masked: masked1 }) as El
    const revealedHtml = renderToStaticMarkup(revealedTree)
    expect(revealedTree.props['data-revealed' as keyof typeof revealedTree.props]).toBe('true')
    expect(revealedHtml).toContain(raw1)
    const hideBtn = findButton(revealedTree)!
    expect(hideBtn.props['aria-pressed']).toBe(true)
    expect(hideBtn.props['aria-label']).toBe('隐藏密钥')

    // Different credential at the same component position re-masks automatically.
    const raw2 = 'sk-beta-9999999999abcdefgh'
    const masked2 = `sk-beta-${'*'.repeat(raw2.length - 8)}`
    const swappedTree = SecretTokenSpan({ raw: raw2, masked: masked2 }) as El
    const swappedHtml = renderToStaticMarkup(swappedTree)
    expect(swappedTree.props['data-revealed' as keyof typeof swappedTree.props]).toBe('false')
    expect(swappedHtml).toContain('sk-beta-')
    expect(swappedHtml).not.toContain(raw2)

    // Clicking hide when revealed returns to masked state.
    state = raw1
    hideBtn.props.onClick?.()
    const rehiddenTree = SecretTokenSpan({ raw: raw1, masked: masked1 }) as El
    const rehiddenHtml = renderToStaticMarkup(rehiddenTree)
    expect(rehiddenTree.props['data-revealed' as keyof typeof rehiddenTree.props]).toBe('false')
    expect(rehiddenHtml).not.toContain(raw1)
    void textOf
  })
})
