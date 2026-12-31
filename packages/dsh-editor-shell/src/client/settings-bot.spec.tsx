import { describe, expect, it } from 'vitest'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { AssistantBotBlock } from './settings-general.tsx'
import type { ShellContext } from './shared.ts'

describe('AssistantBotBlock', () => {
  it('renders only the cache lifetime control for legacy settings', () => {
    const scope = {
      getSnapshot: () => ({ status: 'ready', value: { cacheTtlMinutes: 5, idleRecapMinutes: 30 }, writable: true }),
      subscribe: () => () => {},
    }
    const ctx = { configForms: { get: () => scope } } as unknown as ShellContext
    const html = renderToStaticMarkup(createElement(AssistantBotBlock, { ctx }))
    expect(html).toContain('缓存有效期')
    expect(html.match(/role="combobox"/g)).toHaveLength(1)
    expect(html).not.toContain('type="number"')
    expect(html).not.toContain('role="alert"')
  })
})
