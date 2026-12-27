import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { Context, Service } from '@deepseek-ai/cordis'
import { describe, expect, it, vi } from 'vitest'
import type { EditorRemote, WorkspaceId } from '../dsh-compat.ts'
import { UiRoot } from '../ui/index.ts'
import { ChatImportControl, ChatImportDialog, describeImportProgress, importProgressPercent } from './chat-import-dialog.tsx'
import { apply as applyHostShell } from '../index.ts'
import { mountDeepseekChatImportRemote } from '../client.ts'
import { bindDeepseekChatImportRemote, getDeepseekChatImportRemote } from './chat-import-remote.ts'
import { canImportDeepseekChat } from '../model/chat-import.ts'

describe('ChatImportDialog and plugin integration', () => {
  it('computes progress labels and percentages accurately', () => {
    expect(importProgressPercent({ phase: 'preparing' })).toBeNull()
    expect(importProgressPercent({ phase: 'uploading', fraction: 0.425 })).toBe(43)
    expect(importProgressPercent({ phase: 'reading' })).toBeNull()
    expect(importProgressPercent({ phase: 'importing', done: 2, total: 5 })).toBe(40)
    expect(importProgressPercent({ phase: 'importing', done: 0, total: 0 })).toBeNull()
    expect(describeImportProgress({ phase: 'uploading', fraction: 0.5 })).toContain('50%')
    expect(describeImportProgress({ phase: 'importing', done: 2, total: 5 })).toContain('2/5')
  })

  it('renders ChatImportControl trigger cleanly when deepseekChatImport remote is available', () => {
    const html = renderToStaticMarkup(
      createElement(UiRoot, {
        theme: 'light',
        children: createElement(ChatImportControl, {
          ctx: {
            remote: { deepseekChatImport: { limits: vi.fn() } } as unknown as EditorRemote,
          },
          workspaceId: 'ws-1' as WorkspaceId,
          workspaceTitle: '新小说',
        }),
      }),
    )
    expect(html).toContain('data-testid="dsh-chat-import-trigger"')
    expect(html).toContain('导入 DeepSeek 对话')
  })

  it('mounts host DeepseekChatImportService upload route and client remote contribution', async () => {
    const registeredRoutes: Array<{ path: string; methods: string[] }> = []
    let unregistered = false
    const unmountSpy = vi.fn(async () => {})
    const mountSpy = vi.fn(async () => unmountSpy)

    const hostRoot = new Context()
    class TypertService extends Service { constructor(ctx: Context) { super(ctx, 'typert') } }
    class ConnectionService extends Service {
      constructor(ctx: Context) { super(ctx, 'connection') }
      fetch = {
        register(route: { path: string; methods: string[] }) {
          registeredRoutes.push(route)
          return () => { unregistered = true }
        },
      }
      rpc = { register: () => () => {} }
    }
    class AgentsService extends Service { constructor(ctx: Context) { super(ctx, 'agents') } }
    class SessionDataService extends Service { constructor(ctx: Context) { super(ctx, 'sessionData') } }
    class SessionPersistenceService extends Service { constructor(ctx: Context) { super(ctx, 'sessionPersistence') } }
    class WorkspaceRegistryService extends Service {
      constructor(ctx: Context) { super(ctx, 'workspaceRegistry') }
      get = () => undefined
    }
    class WritingPrefsService extends Service {
      constructor(ctx: Context) { super(ctx, 'editorWritingPreferences') }
      read = () => ({})
    }
    class SettingsService extends Service { constructor(ctx: Context) { super(ctx, 'settings') } }
    class StorageDomainService extends Service { constructor(ctx: Context) { super(ctx, 'storageDomain') } }
    class WebServerService extends Service { constructor(ctx: Context) { super(ctx, 'webServer') } }
    class LoaderService extends Service {
      constructor(ctx: Context) { super(ctx, 'loader') }
      await = async () => {}
      entries = () => []
    }

    hostRoot.plugin(TypertService)
    hostRoot.plugin(ConnectionService)
    hostRoot.plugin(AgentsService)
    hostRoot.plugin(SessionDataService)
    hostRoot.plugin(SessionPersistenceService)
    hostRoot.plugin(WorkspaceRegistryService)
    hostRoot.plugin(WritingPrefsService)
    hostRoot.plugin(SettingsService)
    hostRoot.plugin(StorageDomainService)
    hostRoot.plugin(WebServerService)
    hostRoot.plugin(LoaderService)

    const hostShell = hostRoot.plugin({
      name: 'host-shell-test',
      inject: ['editorWritingPreferences', 'settings', 'storageDomain', 'connection', 'webServer', 'loader'],
      apply: applyHostShell,
    })
    await hostShell
    // Allow child fiber (DeepseekChatImportService) microtask flush.
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(registeredRoutes.some((route) => route.path === '/api/deepseek-chat-import/archive' && route.methods.includes('POST'))).toBe(true)
    await hostShell.dispose()
    expect(unregistered).toBe(true)

    const clientRoot = new Context()
    const clientFiber = clientRoot.plugin({
      name: 'client-shell-test',
      apply(ctx: Context) {
        mountDeepseekChatImportRemote(ctx, { $mount: mountSpy } as never)
      },
    })
    await clientFiber
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(mountSpy).toHaveBeenCalledTimes(1)
    await clientFiber.dispose()
    expect(unmountSpy).toHaveBeenCalledTimes(1)
  })

  it('exports ChatImportDialog component cleanly', () => {
    expect(typeof ChatImportDialog).toBe('function')
  })

  it('lists every imported session in the current summary', () => {
    const sessionIds = ['s1', 's2', 's3', 's4', 's5', 's6']
    const html = renderToStaticMarkup(
      createElement(UiRoot, {
        theme: 'light',
        children: createElement(ChatImportDialog, {
          open: true,
          onOpenChange: () => {},
          ctx: {},
          workspaceId: 'ws-1' as WorkspaceId,
          initialLimitsBytes: 1024,
          initialOutcome: {
            ok: true,
            result: {
              workspaceId: 'ws-1',
              workspacePath: '/tmp',
              sessionIds,
              conversationCount: 6,
              omittedByLimit: 0,
              skipped: [],
            },
          },
        }),
      }),
    )
    expect(html).toContain('打开第 6 段对话')
    expect(html).toContain('打开第 1 段对话')
  })

  it('reads remote.deepseekChatImport from a nested inject instead of the mounting fiber', async () => {
    class Remote extends Service {
      constructor(ctx: Context) { super(ctx, 'remote') }
    }
    class ImportRemote extends Service {
      constructor(ctx: Context) { super(ctx, 'remote.deepseekChatImport') }
      limits = async () => ({ ok: true as const, value: { maxUploadBytes: 1024 } })
    }
    const root = new Context()
    new Remote(root)
    const namespace = root.plugin({
      name: 'import-namespace-provider',
      apply(ctx: Context) { new ImportRemote(ctx) },
    })
    await namespace

    let parentThrew = false
    const parent = root.plugin({
      name: 'shell-like-import-mount',
      inject: ['remote'],
      apply(ctx: Context) {
        try {
          void (ctx as { remote: { deepseekChatImport?: unknown } }).remote.deepseekChatImport
        } catch {
          parentThrew = true
        }
        expect(() => canImportDeepseekChat(ctx as never, 'ws-1' as WorkspaceId)).not.toThrow()
        bindDeepseekChatImportRemote(ctx)
      },
    })
    await parent
    await vi.waitFor(() => expect(typeof getDeepseekChatImportRemote()?.limits).toBe('function'))
    expect(parentThrew).toBe(true)
    expect(canImportDeepseekChat({} as never, 'ws-1' as WorkspaceId, getDeepseekChatImportRemote())).toBe(true)
    await parent.dispose()
    expect(getDeepseekChatImportRemote()).toBeUndefined()
    await namespace.dispose()
  })
})
