import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { Context, Service } from '@deepseek-ai/cordis'
import { describe, expect, it, vi } from 'vitest'
import type { EditorRemote, WorkspaceId } from '../dsh-compat.ts'
import { UiRoot } from '../ui/index.ts'
import { ChatImportControl, ChatImportDialog, describeImportProgress, importProgressPercent } from './chat-import-dialog.tsx'
import { apply as applyHostShell } from '../index.ts'
import { mountDeepseekChatImportRemote } from '../client.ts'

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
})
