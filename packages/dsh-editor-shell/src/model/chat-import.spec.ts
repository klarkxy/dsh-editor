import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import JSZip from 'jszip'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Context } from '@deepseek-ai/cordis'
import type { FileSystemLike, ManuscriptHost } from 'dsh-manuscript/host-api'
import { apply as applyWorkbench, dispatchEditorFiles, mapEditorFilesError } from 'dsh-editor-workbench'
import { WORKBENCH_RPC_CHANNEL } from 'dsh-editor-workbench/contracts'
import type { EditorRemote, SessionId, WorkspaceId } from '../dsh-compat.ts'
import type { ShellContext } from '../client/shared.ts'
import { provideEditorUiWorkspace } from '../client/ui-workspace.ts'
import {
  archiveSessionId,
  buildArchiveUploadUrl,
  buildDeepseekZipFromJson,
  canImportDeepseekChat,
  createNdjsonAnswerCollector,
  fetchDeepseekChatImportLimits,
  formatArchiveBytes,
  formatImportFailure,
  importDeepseekChatArchive,
  openImportedChatSession,
  parseDeepseekChatImportLine,
  peekDeepseekChatImport,
  prepareDeepseekChatArchive,
  resolveMaxArchiveBytes,
  uploadDeepseekChatArchive,
  type ChatImportProgress,
} from './chat-import.ts'

function retainStub(sessionId: string, ready: Promise<{ session: { sessionId: string } }>, release: () => void) {
  return { sessionId, binding: { session: { sessionId } }, ready, release }
}

describe('DeepSeek chat import model helpers', () => {
  afterEach(() => {
    delete (globalThis as { __DSH_TRANSPORT__?: unknown }).__DSH_TRANSPORT__
  })

  it('checks workspaceId and remote availability cleanly', () => {
    expect(canImportDeepseekChat({} as ShellContext, 'ws-1' as WorkspaceId)).toBe(false)
    expect(canImportDeepseekChat({
      remote: { deepseekChatImport: { limits: vi.fn() } } as unknown as EditorRemote,
    }, undefined)).toBe(false)
    expect(canImportDeepseekChat({
      remote: { deepseekChatImport: { limits: vi.fn() } } as unknown as EditorRemote,
    }, 'ws-1' as WorkspaceId)).toBe(true)
    const refused = new Proxy({}, {
      get(_target, prop) {
        if (prop === 'deepseekChatImport') throw new Error('cannot get property "remote.deepseekChatImport" without inject')
        return undefined
      },
    })
    expect(() => canImportDeepseekChat({ remote: refused } as never, 'ws-1' as WorkspaceId)).not.toThrow()
    expect(canImportDeepseekChat({ remote: refused } as never, 'ws-1' as WorkspaceId)).toBe(false)
    expect(peekDeepseekChatImport({ remote: refused } as never)).toBeUndefined()
    const passed = { limits: vi.fn() }
    expect(canImportDeepseekChat({ remote: refused } as never, 'ws-1' as WorkspaceId, passed)).toBe(true)
  })

  it('resolves max archive byte limits and formats sizes', () => {
    expect(resolveMaxArchiveBytes({ maxUploadBytes: 1024 })).toBe(1024)
    expect(resolveMaxArchiveBytes({ maxUploadBytes: 0, maxArchiveBytes: 2048 })).toBe(2048)
    expect(resolveMaxArchiveBytes({ maxUploadBytes: 0 })).toBeUndefined()
    expect(resolveMaxArchiveBytes({ maxArchiveBytes: 4096 } as never)).toBe(4096)
    expect(resolveMaxArchiveBytes(null)).toBeUndefined()
    expect(formatArchiveBytes(0)).toBe('0 B')
    expect(formatArchiveBytes(512)).toBe('512 B')
    expect(formatArchiveBytes(1536)).toBe('1.5 KB')
    expect(formatArchiveBytes(512 * 1024 * 1024)).toBe('512 MB')
  })

  it('enforces size limits and packs DeepSeek JSON exports into v3 zip archives', async () => {
    const oversized = new File([new Uint8Array(128)], 'export.zip', { type: 'application/zip' })
    const tooLarge = await prepareDeepseekChatArchive(oversized, 64)
    expect(tooLarge).toEqual({ ok: false, code: 'too-large', actualBytes: 128, limitBytes: 64 })

    const invalidJson = new File(['{not valid json'], 'bad.json', { type: 'application/json' })
    expect(await prepareDeepseekChatArchive(invalidJson, 4096)).toEqual({ ok: false, code: 'invalid-json' })

    const unsupportedJson = new File([JSON.stringify({ hello: 'world' })], 'other.json', { type: 'application/json' })
    expect(await prepareDeepseekChatArchive(unsupportedJson, 4096)).toEqual({ ok: false, code: 'unsupported-json' })

    const jsonConversation = {
      id: 'conv-1',
      title: '第一章大纲讨论',
      inserted_at: '2026-01-01T00:00:00Z',
      messages: [
        {
          id: 1,
          parent_id: null,
          role: 'USER',
          status: 'FINISHED',
          inserted_at: '2026-01-01T00:00:01Z',
          fragments: [{ type: 'REQUEST', content: '帮我梳理前三章节奏' }],
        },
        {
          id: 2,
          parent_id: 1,
          role: 'ASSISTANT',
          status: 'FINISHED',
          inserted_at: '2026-01-01T00:00:02Z',
          fragments: [{ type: 'RESPONSE', content: '可以先从冲突切入。' }],
        },
      ],
    }
    const jsonFile = new File([JSON.stringify(jsonConversation)], 'chat.json', { type: 'application/json' })
    const packed = await prepareDeepseekChatArchive(jsonFile, 1024 * 1024)
    expect(packed.ok).toBe(true)
    if (!packed.ok) return

    const zip = await JSZip.loadAsync(await packed.archive.arrayBuffer())
    const manifest = JSON.parse(await zip.file('manifest.json')!.async('string'))
    const index = JSON.parse(await zip.file('chat_session_index.json')!.async('string'))
    const conv = JSON.parse(await zip.file('chat_sessions/conv-1.json')!.async('string'))
    expect(manifest).toEqual({ export_format_version: 3 })
    expect(index).toHaveLength(1)
    expect(index[0].id).toBe('conv-1')
    expect(conv.title).toBe('第一章大纲讨论')
    expect(conv.messages).toHaveLength(2)
  })

  it('links omitted parent_id to the previous message id, not the array index', async () => {
    const packed = await buildDeepseekZipFromJson({
      id: 'sparse',
      inserted_at: '2026-01-01T00:00:00Z',
      messages: [
        { id: 10, role: 'USER', inserted_at: '2026-01-01T00:00:01Z', content: '问' },
        { id: 20, role: 'ASSISTANT', inserted_at: '2026-01-01T00:00:02Z', content: '答' },
      ],
    })
    expect(packed.ok).toBe(true)
    if (!packed.ok) return
    const zip = await JSZip.loadAsync(packed.bytes)
    const conv = JSON.parse(await zip.file('chat_sessions/sparse.json')!.async('string'))
    expect(conv.messages[0]).toMatchObject({ id: 10, parent_id: null })
    expect(conv.messages[1]).toMatchObject({ id: 20, parent_id: 10 })
  })

  it('keeps JSON conversation files on a single unique path segment', async () => {
    const used = new Set<string>()
    expect(archiveSessionId('../etc/passwd', used)).toBe('passwd')
    expect(archiveSessionId('foo/bar', used)).toBe('bar')
    expect(archiveSessionId('bar', used)).toBe('bar-2')
    expect(archiveSessionId('..', used)).toBe('imported')

    const packed = await buildDeepseekZipFromJson([
      { id: '../etc/passwd', inserted_at: '2026-01-01T00:00:00Z', messages: [{ role: 'USER', content: 'a', inserted_at: '2026-01-01T00:00:01Z' }] },
      { id: '../etc/passwd', inserted_at: '2026-01-01T00:00:00Z', messages: [{ role: 'USER', content: 'b', inserted_at: '2026-01-01T00:00:01Z' }] },
    ])
    expect(packed.ok).toBe(true)
    if (!packed.ok) return
    const zip = await JSZip.loadAsync(packed.bytes)
    expect(zip.file('chat_sessions/passwd.json')).toBeTruthy()
    expect(zip.file('chat_sessions/passwd-2.json')).toBeTruthy()
    expect(zip.file('chat_session_index.json')).toBeTruthy()
    const index = JSON.parse(await zip.file('chat_session_index.json')!.async('string'))
    expect(index.map((row: { id: string }) => row.id)).toEqual(['passwd', 'passwd-2'])
  })

  it('loads an imported session before attaching it as the current companion', async () => {
    const order: string[] = []
    let resolveReady!: (value: { session: { sessionId: string } }) => void
    const ready = new Promise<{ session: { sessionId: string } }>((resolve) => { resolveReady = resolve })
    const release = vi.fn(() => { order.push('release') })
    const retain = vi.fn((sessionId: string) => {
      order.push('retain')
      return retainStub(sessionId, ready, release)
    })
    const call = vi.fn(async () => {
      order.push('attach')
      return { ok: true as const, value: {} }
    })
    const openSession = vi.fn(async () => { order.push('open') })
    const opening = openImportedChatSession({
      sessions: { retain },
      connection: { rpc: { call } },
      uiWorkspace: { openSession },
    } as never, 'imported-1')
    expect(retain).toHaveBeenCalledWith('imported-1', expect.objectContaining({ source: 'workspaceOperation' }))
    expect(call).not.toHaveBeenCalled()
    expect(openSession).not.toHaveBeenCalled()
    resolveReady({ session: { sessionId: 'imported-1' } })
    await opening
    expect(order).toEqual(['retain', 'attach', 'open', 'release'])
    expect(call).toHaveBeenCalledWith(expect.any(String), 'bot.attach', { sessionId: 'imported-1', reason: 'first' })
    expect(openSession).toHaveBeenCalledWith('imported-1')
    expect(release).toHaveBeenCalledOnce()
  })

  it('releases the temporary session hold when companion attach fails', async () => {
    const release = vi.fn()
    const retain = vi.fn((sessionId: string) => retainStub(
      sessionId,
      Promise.resolve({ session: { sessionId } }),
      release,
    ))
    const openSession = vi.fn(async () => {})
    await expect(openImportedChatSession({
      sessions: { retain },
      connection: {
        rpc: {
          call: vi.fn(async () => ({
            ok: false as const,
            error: { code: 'session-not-found', message: 'session is not live', details: {} },
          })),
        },
      },
      uiWorkspace: { openSession },
    } as never, 'imported-1')).rejects.toThrow()
    expect(openSession).not.toHaveBeenCalled()
    expect(release).toHaveBeenCalledOnce()
  })

  it('opens a cold imported session so the visible chat and persisted companion both point at it', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-chat-import-open-'))
    const live = new Map<string, { id: string; header: { cwd: string }; refs: number }>()
    live.set('old-1', { id: 'old-1', header: { cwd: root }, refs: 1 })
    const retain = vi.fn((sessionId: string) => {
      let released = false
      let loaded = false
      const ready = Promise.resolve().then(() => {
        if (released) throw new Error('aborted')
        const existing = live.get(sessionId)
        if (existing) existing.refs += 1
        else live.set(sessionId, { id: sessionId, header: { cwd: root }, refs: 1 })
        loaded = true
        return { session: { sessionId } }
      })
      return {
        sessionId,
        binding: { session: { sessionId } },
        ready,
        release() {
          if (released) return
          released = true
          if (!loaded) return
          const held = live.get(sessionId)
          if (!held) return
          held.refs -= 1
          if (held.refs <= 0) live.delete(sessionId)
        },
      }
    })
    const fs: FileSystemLike = {
      async resolve(path, options) {
        const targetKey = path === '.' ? (options?.cwd ?? root) : `${options?.cwd ?? root}/${path}`
        return { targetKey, displayPath: targetKey }
      },
      contains(parent, child) {
        return child.targetKey === parent.targetKey || child.targetKey.startsWith(`${parent.targetKey}/`)
      },
      async stat(target) {
        return target.targetKey === root ? { type: 'directory', version: 'root' } : undefined
      },
      async lstat() { return undefined },
      async readText() { throw new Error('not used') },
      async listDir() { return [] },
      async writeText() { throw new Error('not used') },
    }
    const host = {
      sessions: {
        get: (sessionId: string) => {
          const held = live.get(sessionId)
          return held ? { id: held.id, header: held.header, requestHeader: () => undefined } : undefined
        },
      },
      workspaceRegistry: {
        resolveByPath: async (path: string) => path === root
          ? { path: root, sessionIds: ['old-1', 'imported-1'] }
          : undefined,
      },
      sandboxPolicy: { resolve: () => ({ mode: 'workspace-write' as const, workspaceRoot: root, sessionId: 'imported-1' }) },
      fs,
      sessionQuery: { readSession: async () => ({ events: [] }) },
      connection: { rpc: { call: vi.fn(), handle: vi.fn() }, requestRejection: () => undefined },
      webServer: { register: vi.fn(() => vi.fn()) },
    } as unknown as ManuscriptHost & { sessionQuery: { readSession(): Promise<{ events: unknown[] }> } }
    applyWorkbench({
      ...host,
      provide: vi.fn(),
      effect: (setup: () => unknown) => setup(),
    } as unknown as Context)

    const call = async (channel: string, endpoint: string, payload: unknown) => {
      expect(channel).toBe(WORKBENCH_RPC_CHANNEL)
      try {
        return { ok: true as const, value: await dispatchEditorFiles(host as unknown as Context, endpoint, payload, new AbortController().signal) }
      } catch (error) {
        return mapEditorFilesError(error)
      }
    }
    const cold = await call(WORKBENCH_RPC_CHANNEL, 'bot.attach', { sessionId: 'imported-1', reason: 'first' })
    expect(cold).toMatchObject({ ok: false, error: { code: 'session-not-found' } })

    const provide = vi.fn()
    let cleanup: (() => void) | undefined
    const ctx = {
      provide,
      effect: vi.fn((setup: () => () => void) => { cleanup = setup(); return cleanup }),
      connection: { rpc: { call } },
      sessions: {
        retain,
        create: vi.fn(),
        list: { getSnapshot: () => ({ ids: ['old-1'], byId: { 'old-1': { id: 'old-1', cwd: root } } }) },
      },
      workspaces: {
        archiveSession: vi.fn(async () => undefined),
        list: {
          getSnapshot: () => ({
            items: [{ workspaceId: 'ws-1', path: root, title: '作品', sessionIds: ['old-1', 'imported-1'], createdAt: '', updatedAt: '' }],
            archivedSessionIds: [],
          }),
        },
      },
      remote: { directoryPicker: { pick: vi.fn() }, session: { selectModel: vi.fn() } },
    } as unknown as ShellContext
    try {
      provideEditorUiWorkspace(ctx)
      const uiWorkspace = provide.mock.calls[0]?.[1] as {
        openSession(id: SessionId): Promise<void>
        current: { getSnapshot(): { sessionId: string } | undefined }
      }
      ctx.uiWorkspace = uiWorkspace
      await uiWorkspace.openSession('old-1' as SessionId)
      expect(uiWorkspace.current.getSnapshot()?.sessionId).toBe('old-1')

      await openImportedChatSession(ctx, 'imported-1' as SessionId)
      expect(uiWorkspace.current.getSnapshot()?.sessionId).toBe('imported-1')
      const persisted = JSON.parse(await readFile(join(root, '.dsh-editor/bot.json'), 'utf8')) as { current?: string }
      expect(persisted.current).toBe('imported-1')
      expect(retain).toHaveBeenCalledWith('imported-1', expect.objectContaining({ source: 'workspaceOperation' }))
      expect(retain).toHaveBeenCalledWith('imported-1', expect.objectContaining({ source: 'mainView' }))
      expect(live.get('imported-1')?.refs).toBeGreaterThan(0)
    } finally {
      cleanup?.()
      await rm(root, { recursive: true, force: true })
    }
  })

  it('collects streamed NDJSON progress and final outcome cleanly', () => {
    const steps: ChatImportProgress[] = []
    const collector = createNdjsonAnswerCollector((p) => steps.push(p))
    const chunk1 = '{"type":"progress","done":1,"total":3}\n{"type":"prog'
    const chunk2 = `${chunk1}ress","done":3,"total":3}\n{"type":"outcome","outcome":{"ok":true,"value":{"workspaceId":"ws-1","workspacePath":"/tmp/ws","sessionIds":["s1","s2"],"conversationCount":3,"omittedByLimit":0,"skipped":[]}}}\n`
    expect(collector.take(chunk1)).toBe(false)
    expect(collector.take(chunk2)).toBe(false)
    expect(steps).toEqual([
      { phase: 'importing', done: 1, total: 3 },
      { phase: 'importing', done: 3, total: 3 },
    ])
    const done = collector.finish(chunk2)
    expect(done).toEqual({
      ok: true,
      value: {
        workspaceId: 'ws-1',
        workspacePath: '/tmp/ws',
        sessionIds: ['s1', 's2'],
        conversationCount: 3,
        omittedByLimit: 0,
        skipped: [],
      },
    })

    const broken = createNdjsonAnswerCollector(() => {})
    expect(broken.take('not-json\n')).toBe(true)
    expect(broken.finish()).toEqual({ ok: false, transport: 'the server answered with invalid JSON' })

    expect(parseDeepseekChatImportLine('{"type":"outcome","outcome":{"ok":false,"error":{"reason":"busy","message":"busy"}}}')).toEqual({
      type: 'outcome',
      outcome: { ok: false, error: { reason: 'busy', message: 'busy' } },
    })
  })

  it('uploads via page transport with workspaceId and always refreshes sessions', async () => {
    const refresh = vi.fn(async () => { throw new Error('refresh error should not mask result') })
    const limits = vi.fn(async () => ({ ok: true as const, value: { maxUploadBytes: 1024 * 1024 } }))
    const fetchSpy = vi.fn(async (input: string | URL, init: RequestInit) => {
      const target = new URL(String(input))
      expect(target.pathname).toBe('/api/deepseek-chat-import/archive')
      expect(target.searchParams.get('workspaceId')).toBe('ws-42')
      expect(init.method).toBe('POST')
      expect((init.headers as Record<string, string>)['content-type']).toBe('application/octet-stream')
      const body = [
        JSON.stringify({ type: 'progress', done: 1, total: 1 }),
        JSON.stringify({
          type: 'outcome',
          outcome: {
            ok: true,
            value: {
              workspaceId: 'ws-42',
              workspacePath: '/works/ws-42',
              sessionIds: ['session-imported-1'],
              conversationCount: 1,
              omittedByLimit: 0,
              skipped: [],
            },
          },
        }),
      ].join('\n') + '\n'
      return new Response(body, { status: 200, headers: { 'content-type': 'application/x-ndjson' } })
    })
    ;(globalThis as { __DSH_TRANSPORT__?: unknown }).__DSH_TRANSPORT__ = { fetch: fetchSpy }

    const phases: ChatImportProgress[] = []
    const file = new File([new Uint8Array([80, 75, 3, 4])], 'deepseek_data.zip', { type: 'application/zip' })
    const result = await importDeepseekChatArchive(
      {
        remote: { deepseekChatImport: { limits } } as unknown as EditorRemote,
        sessions: { refresh } as unknown as ShellContext['sessions'],
      },
      file,
      'ws-42' as WorkspaceId,
      (step) => phases.push(step),
    )
    expect(limits).toHaveBeenCalledTimes(1)
    expect(fetchSpy).toHaveBeenCalledTimes(1)
    expect(refresh).toHaveBeenCalledTimes(1)
    expect(phases).toEqual([
      { phase: 'preparing' },
      { phase: 'reading' },
      { phase: 'importing', done: 1, total: 1 },
    ])
    expect(result).toEqual({
      ok: true,
      result: {
        workspaceId: 'ws-42',
        workspacePath: '/works/ws-42',
        sessionIds: ['session-imported-1'],
        conversationCount: 1,
        omittedByLimit: 0,
        skipped: [],
      },
    })
    expect(buildArchiveUploadUrl('ws-42' as WorkspaceId).searchParams.get('workspaceId')).toBe('ws-42')
    expect(await uploadDeepseekChatArchive(file, 'ws-42' as WorkspaceId, () => {})).toMatchObject({ ok: true })
  })

  it('reports limits unavailability and formats failure messages cleanly', async () => {
    expect(await fetchDeepseekChatImportLimits(undefined)).toEqual({ ok: false, code: 'remote-unavailable' })
    expect(formatImportFailure({ ok: false, code: 'missing-manifest' })).toContain('manifest.json')
    expect(formatImportFailure({ ok: false, code: 'too-large', actualBytes: 2048, limitBytes: 1024 })).toContain('2.0 KB')
    expect(formatImportFailure({ ok: false, code: 'busy' })).toBeTruthy()
  })
})
