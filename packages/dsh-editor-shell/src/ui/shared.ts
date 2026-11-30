import { createContext, useContext, useEffect, useLayoutEffect, useState } from 'react'

const useIsoLayoutEffect = typeof document === 'undefined' ? useEffect : useLayoutEffect

/*
 * §3：portal 容器由 UiRoot 内联提供。DSH 官方 token 写在 body 内联样式上，
 * 直接挂 body 的 portal 拿不到 shell 的 --dsh-ui-* 与覆盖后的 --dsw-*。
 */
export const DshPortalContext = createContext<HTMLElement | null>(null)

export const DSH_PORTAL_SCOPE_ATTR = 'data-dsh-portal-scope'
export const DSH_PORTAL_ROOT_ATTR = 'data-dsh-portal-root'
/** Workbench fires this on a pane host after moving it between grid / drawer / park. */
export const DSH_PANE_ADOPTED_EVENT = 'dsh-pane-adopted'

export function useDshPortalContainer(): HTMLElement | undefined {
  return useContext(DshPortalContext) ?? undefined
}

/**
 * Overlay content opened from a drawer/dialog must portal into that layer.
 * Chat is DOM-adopted into the drawer, so React context from Drawer never
 * reaches the trigger; resolve the nearest scope from the trigger element.
 */
function hasClosest(value: unknown): value is Pick<Element, 'closest'> {
  return Boolean(value && typeof value === 'object' && typeof (value as Element).closest === 'function')
}

function hasQuerySelector(value: unknown): value is Pick<Element, 'querySelector'> {
  return Boolean(value && typeof value === 'object' && typeof (value as Element).querySelector === 'function')
}

export function resolveScopedPortalContainer(
  from: Element | null | undefined,
  fallback?: HTMLElement,
): HTMLElement | undefined {
  if (!hasClosest(from)) return fallback
  const scope = from.closest(`[${DSH_PORTAL_SCOPE_ATTR}]`)
  if (!hasQuerySelector(scope)) return fallback
  const nested = scope.querySelector(`:scope > [${DSH_PORTAL_ROOT_ATTR}]`)
  if (nested) return nested as HTMLElement
  return scope as HTMLElement
}

/**
 * Cached overlay mounts go stale when a drawer scope unmounts, or when
 * workbench adopts the trigger out of that scope without rebuilding React.
 */
export function isScopedPortalStale(
  from: Element | null | undefined,
  container: HTMLElement | undefined,
  fallback?: HTMLElement,
): boolean {
  if (!container) return false
  if (typeof container.isConnected === 'boolean' && !container.isConnected) return true
  const next = resolveScopedPortalContainer(from, fallback) ?? fallback
  return next !== undefined && next !== container
}

export function notifyPaneAdopted(host: EventTarget): void {
  host.dispatchEvent(new Event(DSH_PANE_ADOPTED_EVENT, { bubbles: true }))
}

export function useScopedPortalContainer(
  anchor: Element | null | undefined,
  refreshKey?: unknown,
): HTMLElement | undefined {
  const fallback = useDshPortalContainer()
  const [container, setContainer] = useState<HTMLElement | undefined>(
    () => resolveScopedPortalContainer(anchor, fallback) ?? fallback,
  )
  useIsoLayoutEffect(() => {
    const refresh = () => {
      setContainer(resolveScopedPortalContainer(anchor, fallback) ?? fallback)
    }
    refresh()
    const root = typeof document !== 'undefined' ? document : null
    if (!root || typeof root.addEventListener !== 'function') return
    root.addEventListener(DSH_PANE_ADOPTED_EVENT, refresh)
    return () => root.removeEventListener(DSH_PANE_ADOPTED_EVENT, refresh)
  }, [anchor, fallback, refreshKey])
  return container ?? fallback
}

/** Close an open overlay when its drawer/portal scope unmounts or the trigger leaves it. */
export function useDismissOnStalePortalScope(
  open: boolean | undefined,
  anchor: Element | null | undefined,
  container: HTMLElement | undefined,
  onOpenChange?: (open: boolean) => void,
): void {
  const fallback = useDshPortalContainer()
  useIsoLayoutEffect(() => {
    if (!open || !onOpenChange) return
    const dismissIfStale = () => {
      if (isScopedPortalStale(anchor, container, fallback)) onOpenChange(false)
    }
    dismissIfStale()

    const stop: Array<() => void> = []
    const root = typeof document !== 'undefined' ? document : null
    if (root && typeof root.addEventListener === 'function') {
      root.addEventListener(DSH_PANE_ADOPTED_EVENT, dismissIfStale)
      stop.push(() => root.removeEventListener(DSH_PANE_ADOPTED_EVENT, dismissIfStale))
    }

    if (typeof MutationObserver !== 'undefined' && container && hasClosest(container)) {
      const scope = container.closest(`[${DSH_PORTAL_SCOPE_ATTR}]`)
      if (scope) {
        const observer = new MutationObserver(dismissIfStale)
        observer.observe(scope, { childList: true, subtree: true })
        if (scope.parentElement) observer.observe(scope.parentElement, { childList: true })
        stop.push(() => observer.disconnect())
      }
    }

    return () => { for (const unbind of stop) unbind() }
  }, [open, anchor, container, fallback, onOpenChange])
}

export function cx(...parts: Array<string | false | null | undefined>): string {
  return parts.filter(Boolean).join(' ')
}
