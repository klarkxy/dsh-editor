import { describe, expect, it } from 'vitest'
import {
  DSH_PANE_ADOPTED_EVENT,
  DSH_PORTAL_ROOT_ATTR,
  DSH_PORTAL_SCOPE_ATTR,
  isScopedPortalStale,
  notifyPaneAdopted,
  resolveScopedPortalContainer,
} from './shared.ts'

function mockNode(init: {
  id: string
  connected?: boolean
  closest?: (selector: string) => Element | null
  querySelector?: (selector: string) => Element | null
}): HTMLElement {
  return {
    id: init.id,
    isConnected: init.connected ?? true,
    closest: init.closest ?? (() => null),
    querySelector: init.querySelector ?? (() => null),
  } as unknown as HTMLElement
}

describe('resolveScopedPortalContainer', () => {
  it('keeps the theme portal fallback when the trigger is not in a scope', () => {
    const fallback = mockNode({ id: 'fallback' })
    expect(resolveScopedPortalContainer(null, fallback)).toBe(fallback)
    expect(resolveScopedPortalContainer(undefined, fallback)).toBe(fallback)
    expect(resolveScopedPortalContainer(mockNode({ id: 'trigger' }), fallback)).toBe(fallback)
  })

  it('uses the nested portal root inside a drawer scope', () => {
    const nested = mockNode({ id: 'drawer-root' })
    const scope = mockNode({
      id: 'drawer',
      querySelector: (selector) => selector.includes(DSH_PORTAL_ROOT_ATTR) ? nested : null,
    })
    const trigger = mockNode({
      id: 'trigger',
      closest: (selector) => selector.includes(DSH_PORTAL_SCOPE_ATTR) ? scope : null,
    })
    const fallback = mockNode({ id: 'fallback' })
    expect(resolveScopedPortalContainer(trigger, fallback)).toBe(nested)
  })
})

describe('isScopedPortalStale', () => {
  it('is current when the trigger still resolves to the same container', () => {
    const nested = mockNode({ id: 'drawer-root' })
    const scope = mockNode({
      id: 'drawer',
      querySelector: () => nested,
    })
    const trigger = mockNode({
      id: 'trigger',
      closest: () => scope,
    })
    expect(isScopedPortalStale(trigger, nested, mockNode({ id: 'fallback' }))).toBe(false)
  })

  it('is stale when the portal container has been unmounted', () => {
    const container = mockNode({ id: 'drawer-root', connected: false })
    const fallback = mockNode({ id: 'fallback' })
    const trigger = mockNode({ id: 'trigger' })
    expect(isScopedPortalStale(trigger, container, fallback)).toBe(true)
  })

  it('is stale when the trigger left the original portal scope', () => {
    const drawerRoot = mockNode({ id: 'drawer-root' })
    const fallback = mockNode({ id: 'fallback' })
    const trigger = mockNode({ id: 'trigger' })
    expect(isScopedPortalStale(trigger, drawerRoot, fallback)).toBe(true)
  })

  it('is current for a sidebar trigger using the theme portal', () => {
    const fallback = mockNode({ id: 'fallback' })
    const trigger = mockNode({ id: 'trigger' })
    expect(isScopedPortalStale(trigger, fallback, fallback)).toBe(false)
  })

  it('is not stale when there is no cached container', () => {
    expect(isScopedPortalStale(mockNode({ id: 'trigger' }), undefined, mockNode({ id: 'fallback' }))).toBe(false)
  })
})

describe('notifyPaneAdopted', () => {
  it('bubbles a pane-adopted event from the moved host', () => {
    const host = new EventTarget()
    const seen: string[] = []
    host.addEventListener(DSH_PANE_ADOPTED_EVENT, (event) => {
      seen.push(event.type)
      expect(event.bubbles).toBe(true)
    })
    notifyPaneAdopted(host)
    expect(seen).toEqual([DSH_PANE_ADOPTED_EVENT])
  })

  it('lets an open overlay dismiss after the trigger leaves the drawer scope', () => {
    const drawerRoot = mockNode({ id: 'drawer-root' })
    const fallback = mockNode({ id: 'fallback' })
    const scope = mockNode({
      id: 'drawer',
      querySelector: () => drawerRoot,
    })
    let inDrawer = true
    const trigger = mockNode({
      id: 'trigger',
      closest: (selector) => (inDrawer && selector.includes(DSH_PORTAL_SCOPE_ATTR) ? scope : null),
    })
    const closed: boolean[] = []
    const host = new EventTarget()
    host.addEventListener(DSH_PANE_ADOPTED_EVENT, () => {
      if (isScopedPortalStale(trigger, drawerRoot, fallback)) closed.push(true)
    })

    expect(isScopedPortalStale(trigger, drawerRoot, fallback)).toBe(false)
    inDrawer = false
    notifyPaneAdopted(host)
    expect(closed).toEqual([true])
  })

  it('marks a closed overlay mount stale after the trigger is adopted into a drawer', () => {
    const drawerRoot = mockNode({ id: 'drawer-root' })
    const fallback = mockNode({ id: 'fallback' })
    const scope = mockNode({
      id: 'drawer',
      querySelector: () => drawerRoot,
    })
    let inDrawer = false
    const trigger = mockNode({
      id: 'trigger',
      closest: (selector) => (inDrawer && selector.includes(DSH_PORTAL_SCOPE_ATTR) ? scope : null),
    })
    let cached: HTMLElement | undefined = fallback
    const host = new EventTarget()
    host.addEventListener(DSH_PANE_ADOPTED_EVENT, () => {
      cached = resolveScopedPortalContainer(trigger, fallback) ?? fallback
    })

    expect(isScopedPortalStale(trigger, cached, fallback)).toBe(false)
    inDrawer = true
    notifyPaneAdopted(host)
    expect(cached).toBe(drawerRoot)
    expect(isScopedPortalStale(trigger, fallback, fallback)).toBe(true)
    expect(isScopedPortalStale(trigger, cached, fallback)).toBe(false)
  })
})
