import { createContext, useContext, useEffect, useLayoutEffect, useState } from 'react'

const useIsoLayoutEffect = typeof document === 'undefined' ? useEffect : useLayoutEffect

/*
 * §3：portal 容器由 UiRoot 内联提供。DSH 官方 token 写在 body 内联样式上，
 * 直接挂 body 的 portal 拿不到 shell 的 --dsh-ui-* 与覆盖后的 --dsw-*。
 */
export const DshPortalContext = createContext<HTMLElement | null>(null)

export const DSH_PORTAL_SCOPE_ATTR = 'data-dsh-portal-scope'
export const DSH_PORTAL_ROOT_ATTR = 'data-dsh-portal-root'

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

export function useScopedPortalContainer(
  anchor: Element | null | undefined,
  refreshKey?: unknown,
): HTMLElement | undefined {
  const fallback = useDshPortalContainer()
  const [container, setContainer] = useState<HTMLElement | undefined>(
    () => resolveScopedPortalContainer(anchor, fallback) ?? fallback,
  )
  useIsoLayoutEffect(() => {
    setContainer(resolveScopedPortalContainer(anchor, fallback) ?? fallback)
  }, [anchor, fallback, refreshKey])
  return container ?? fallback
}

export function cx(...parts: Array<string | false | null | undefined>): string {
  return parts.filter(Boolean).join(' ')
}
