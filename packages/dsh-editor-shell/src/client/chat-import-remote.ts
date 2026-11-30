import deepseekChatImportRemote from '@deepseek-ai/dsh-deepseek-chat-import/remote'
import type { Context } from '@deepseek-ai/cordis'
import type { EditorRemote } from '../dsh-compat.ts'

export type DeepseekChatImportRemote = NonNullable<EditorRemote['deepseekChatImport']>

type MountableRemote = EditorRemote & {
  $mount?: (contribution: unknown) => Promise<() => Promise<void> | void> | (() => void)
}

let injectedImport: DeepseekChatImportRemote | undefined
const listeners = new Set<() => void>()

function notifyDeepseekChatImport(): void {
  for (const listener of listeners) listener()
}

function setInjectedDeepseekChatImport(api: DeepseekChatImportRemote | undefined): void {
  if (injectedImport === api) return
  injectedImport = api
  notifyDeepseekChatImport()
}

function asImportRemote(value: unknown): DeepseekChatImportRemote | undefined {
  if (!value || typeof value !== 'object') return undefined
  const limits = (value as DeepseekChatImportRemote).limits
  return typeof limits === 'function' ? value as DeepseekChatImportRemote : undefined
}

/** Snapshot of the nested-inject DeepSeek chat import remote, if it is live. */
export function getDeepseekChatImportRemote(): DeepseekChatImportRemote | undefined {
  return injectedImport
}

/** Subscribe to nested-inject availability of `remote.deepseekChatImport`. */
export function subscribeDeepseekChatImportRemote(listener: () => void): () => void {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}

/**
 * Wait for `remote.deepseekChatImport` on a child fiber. The mounting context
 * must not inject that name: it is the fiber that $mounts the contribution.
 */
export function bindDeepseekChatImportRemote(ctx: {
  inject(deps: readonly string[], apply: (inner: Context) => (() => void) | void): unknown
}): void {
  ctx.inject(['remote.deepseekChatImport'], (inner) => {
    /* Child inject waits for the namespace; get() reads it without walking ctx.remote. */
    const api = asImportRemote(inner.get('remote.deepseekChatImport', true))
    setInjectedDeepseekChatImport(api)
    return () => {
      if (injectedImport === api) setInjectedDeepseekChatImport(undefined)
    }
  })
}

/**
 * Mount the generated DeepSeek chat import remote contribution.
 * Looks up the namespace with `ctx.get` so a fiber that did not inject it
 * does not throw once the host has registered it.
 */
export function mountDeepseekChatImportRemote(ctx: Context, remote: MountableRemote): void {
  const already = typeof ctx.get === 'function' ? asImportRemote(ctx.get('remote.deepseekChatImport', true)) : undefined
  if (already || typeof remote.$mount !== 'function') return
  ctx.effect(() => {
    let disposed = false
    let unmount: (() => Promise<void> | void) | undefined
    void Promise.resolve(remote.$mount!(deepseekChatImportRemote)).then((dispose) => {
      if (disposed) {
        void dispose?.()
        return
      }
      unmount = dispose
    }).catch(() => { /* remote mount unavailable in stripped test contexts */ })
    return () => {
      disposed = true
      void unmount?.()
    }
  }, 'dsh-editor-shell.deepseek-chat-import-remote')
}
