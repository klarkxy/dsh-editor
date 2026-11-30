import { describe, expect, it } from 'vitest'
import { resolveScopedPortalContainer } from './shared.ts'

describe('resolveScopedPortalContainer', () => {
  it('keeps the theme portal fallback when the trigger is not in a scope', () => {
    const fallback = { id: 'fallback' } as unknown as HTMLElement
    expect(resolveScopedPortalContainer(null, fallback)).toBe(fallback)
    expect(resolveScopedPortalContainer(undefined, fallback)).toBe(fallback)
  })
})
