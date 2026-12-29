import { describe, expect, it, vi } from 'vitest'
import type { WorkspaceView } from '../dsh-compat.ts'
import type { ShellContext } from './shared.ts'
import { collectWorkspaceFiles, connectUsableWorkspaceSession, initializeBotSegment, verifyRelocatedWorkspaceSession, verifyWorkspaceSession } from './root-workspaces.tsx'

const live = { ok: true, value: { entries: [] } }
const missing = { ok: false, error: { code: 'session-not-found' } }

function context(call: ReturnType<typeof vi.fn>) {
  const connectWorkspace = vi.fn(async () => 'connected')
  const createSession = vi.fn(async () => 'new')
  const archiveSession = vi.fn(async () => undefined)
  const ctx = { connection: { rpc: { call } }, uiWorkspace: { connectWorkspace, createSession }, workspaces: { archiveSession } } as unknown as ShellContext
  return { ctx, connectWorkspace, createSession, archiveSession }
}

describe('retained workspace session verification', () => {
  it('keeps a readable preferred session without reconnecting or archiving it', async () => {
    const call = vi.fn(async () => live)
    const host = context(call)
    await expect(connectUsableWorkspaceSession(host.ctx, 'work', 'preferred')).resolves.toBe('preferred')
    expect(call).toHaveBeenCalledWith('/manuscript', 'tree.list', { sessionId: 'preferred', path: '.' })
    expect(host.connectWorkspace).not.toHaveBeenCalled()
    expect(host.archiveSession).not.toHaveBeenCalled()
  })

  it('reconnects a missing preferred session using the authoritative workspace view', async () => {
    const call = vi.fn().mockResolvedValueOnce(missing).mockResolvedValueOnce(live)
    const host = context(call)
    const workspace = { workspaceId: 'work', path: 'H:/manuscript' } as WorkspaceView
    await expect(connectUsableWorkspaceSession(host.ctx, 'work', 'preferred', workspace)).resolves.toBe('connected')
    expect(host.connectWorkspace).toHaveBeenCalledWith('work', workspace)
    expect(host.archiveSession).not.toHaveBeenCalled()
  })

  it('creates a fresh session when archiving still leaves the same missing selection', async () => {
    const call = vi.fn().mockResolvedValueOnce(missing).mockResolvedValueOnce(live)
    const host = context(call)
    host.connectWorkspace.mockResolvedValue('old')
    await expect(connectUsableWorkspaceSession(host.ctx, 'work')).resolves.toBe('new')
    expect(host.archiveSession).toHaveBeenCalledWith('old')
    expect(host.createSession).toHaveBeenCalledWith('work')
    expect(call.mock.calls.at(-1)?.[2]).toEqual({ sessionId: 'new', path: '.' })
  })

  it('rejects a still-missing retry instead of presenting it as a usable workspace', async () => {
    const host = context(vi.fn(async () => missing))
    await expect(connectUsableWorkspaceSession(host.ctx, 'work')).rejects.toThrow('session is not live')
    expect(host.archiveSession).toHaveBeenCalledTimes(1)
  })

  it('preserves a permission or I/O failure instead of archiving a healthy session', async () => {
    const host = context(vi.fn(async () => ({ ok: false, error: { code: 'denied', message: 'permission denied' } })))
    await expect(connectUsableWorkspaceSession(host.ctx, 'work', 'preferred')).rejects.toThrow()
    expect(host.connectWorkspace).not.toHaveBeenCalled()
    expect(host.archiveSession).not.toHaveBeenCalled()
  })
})

describe('workspace manuscript census', () => {
  it('traverses visible folders without exposing hidden workspace metadata', async () => {
    const call = vi.fn(async (_channel: string, _endpoint: string, request: { path: string }) => ({
      ok: true, value: { entries: request.path === '.'
        ? [{ name: '.dsh-editor', type: 'directory' }, { name: '正文', type: 'directory' }, { name: '封面.png', type: 'file' }]
        : [{ name: '一.md', type: 'file' }, { name: '.草稿.md', type: 'file' }] },
    }))
    await expect(collectWorkspaceFiles(context(call).ctx, 'file-session')).resolves.toEqual(['封面.png', '正文/一.md'])
    expect(call.mock.calls.map(([, , request]) => request.path)).toEqual(['.', '正文'])
  })

  it('does not treat AGENTS.md as a manuscript or issue a read for it', async () => {
    const call = vi.fn()
    await expect(verifyWorkspaceSession(context(call).ctx, 'file-session', ['AGENTS.md'])).resolves.toBeUndefined()
    expect(call).not.toHaveBeenCalled()
  })

  it('verifies the chosen document is readable before completing workspace open', async () => {
    const call = vi.fn(async () => ({ ok: true, value: { text: '稿件', version: 'v1' } }))
    await expect(verifyWorkspaceSession(context(call).ctx, 'file-session', ['AGENTS.md', '稿件.txt'])).resolves.toBe('稿件.txt')
    expect(call).toHaveBeenCalledWith('/manuscript', 'file.read', { sessionId: 'file-session', path: '稿件.txt' })
  })

  it('rejects an unreadable document and a relocation containing only project rules', async () => {
    const denied = context(vi.fn(async () => ({ ok: false, error: { code: 'denied' } })))
    await expect(verifyWorkspaceSession(denied.ctx, 'file-session', ['稿件.md'])).rejects.toThrow()
    const call = vi.fn(async () => ({ ok: true, value: { entries: [{ name: 'AGENTS.md', type: 'file' }] } }))
    await expect(verifyRelocatedWorkspaceSession(context(call).ctx, 'file-session')).rejects.toThrow('no readable manuscript')
    expect(call).toHaveBeenCalledTimes(1)
  })
})

describe('initializeBotSegment two-step confirmation', () => {
  it('confirms bot.initialize only after face.prompt succeeds and releases the session ref', async () => {
    const call = vi.fn(async (_channel: string, endpoint: string, body: Record<string, unknown>) => {
      if (endpoint === 'bot.history') return { ok: true, value: { rows: [] } }
      if (endpoint === 'bot.initialize' && body.confirm === true) return { ok: true, value: { empty: false, confirmed: true } }
      if (endpoint === 'bot.initialize') return { ok: true, value: { empty: false, prompt: '作品概况提示' } }
      return { ok: true, value: {} }
    })
    const prompt = vi.fn(async () => ({ ok: true as const, value: { accepted: true as const } }))
    const release = vi.fn()
    const retain = vi.fn(() => ({
      ready: Promise.resolve({ session: { prompt } }),
      release,
    }))
    const ctx = {
      connection: { rpc: { call } },
      sessions: { retain },
    } as unknown as ShellContext

    await expect(initializeBotSegment(ctx, 's-1')).resolves.toBe(true)
    expect(prompt).toHaveBeenCalledWith([{ type: 'text', text: '作品概况提示' }], 'queue')
    expect(release).toHaveBeenCalledTimes(1)
    expect(call).toHaveBeenCalledWith('/dsh-editor-workbench', 'bot.initialize', { sessionId: 's-1', confirm: true })
  })

  it('does not confirm bot.initialize when face.prompt fails or rejects', async () => {
    const call = vi.fn(async (_channel: string, endpoint: string) => {
      if (endpoint === 'bot.history') return { ok: true, value: { rows: [] } }
      if (endpoint === 'bot.initialize') return { ok: true, value: { empty: false, prompt: '作品概况提示' } }
      return { ok: true, value: {} }
    })
    const prompt = vi.fn(async () => ({ ok: false as const, error: { code: 'busy', message: 'busy' } }))
    const release = vi.fn()
    const retain = vi.fn(() => ({
      ready: Promise.resolve({ session: { prompt } }),
      release,
    }))
    const ctx = {
      connection: { rpc: { call } },
      sessions: { retain },
    } as unknown as ShellContext

    await expect(initializeBotSegment(ctx, 's-1')).resolves.toBe(false)
    expect(release).toHaveBeenCalledTimes(1)
    expect(call.mock.calls.some(([, endpoint, body]) => endpoint === 'bot.initialize' && (body as { confirm?: boolean }).confirm === true)).toBe(false)

    prompt.mockRejectedValueOnce(new Error('network'))
    await expect(initializeBotSegment(ctx, 's-1')).rejects.toThrow('network')
    expect(release).toHaveBeenCalledTimes(2)
    expect(call.mock.calls.some(([, endpoint, body]) => endpoint === 'bot.initialize' && (body as { confirm?: boolean }).confirm === true)).toBe(false)
  })

  it('renews claimToken before prompt, passes it on confirm, and releases claim on prompt failure or rejection (#10)', async () => {
    const order: string[] = []
    const call = vi.fn(async (_channel: string, endpoint: string, body: Record<string, unknown>) => {
      if (endpoint === 'bot.history') return { ok: true, value: { rows: [] } }
      if (endpoint === 'bot.initialize' && body.renew === true) {
        order.push('renew')
        return { ok: true, value: { empty: false, renewed: true } }
      }
      if (endpoint === 'bot.initialize' && body.confirm === true) {
        order.push('confirm')
        return { ok: true, value: { empty: false, confirmed: true } }
      }
      if (endpoint === 'bot.initialize' && body.release === true) {
        order.push('release')
        return { ok: true, value: { released: true } }
      }
      if (endpoint === 'bot.initialize') {
        order.push('claim')
        return { ok: true, value: { empty: false, prompt: '作品概况提示', claimToken: 'tok-1' } }
      }
      return { ok: true, value: {} }
    })
    const prompt = vi.fn(async () => {
      order.push('prompt')
      return { ok: true as const, value: { accepted: true as const } }
    })
    const release = vi.fn()
    const retain = vi.fn(() => ({
      ready: Promise.resolve({ session: { prompt } }).then((val) => {
        order.push('ready')
        return val
      }),
      release,
    }))
    const ctx = {
      connection: { rpc: { call } },
      sessions: { retain },
    } as unknown as ShellContext

    await expect(initializeBotSegment(ctx, 's-1')).resolves.toBe(true)
    expect(order).toEqual(['claim', 'ready', 'renew', 'prompt', 'confirm'])
    expect(call).toHaveBeenCalledWith('/dsh-editor-workbench', 'bot.initialize', {
      sessionId: 's-1',
      renew: true,
      claimToken: 'tok-1',
    })
    expect(call).toHaveBeenCalledWith('/dsh-editor-workbench', 'bot.initialize', {
      sessionId: 's-1',
      confirm: true,
      claimToken: 'tok-1',
    })

    /* When face.prompt returns !ok, release: true is sent with claimToken. */
    call.mockClear()
    prompt.mockResolvedValueOnce({ ok: false as const, error: { code: 'busy', message: 'busy' } } as never)
    await expect(initializeBotSegment(ctx, 's-1')).resolves.toBe(false)
    expect(call).toHaveBeenCalledWith('/dsh-editor-workbench', 'bot.initialize', {
      sessionId: 's-1',
      release: true,
      claimToken: 'tok-1',
    })
    expect(call.mock.calls.some(([, endpoint, body]) => endpoint === 'bot.initialize' && (body as { confirm?: boolean }).confirm === true)).toBe(false)

    /* When face.prompt throws (even if release itself rejects), release is attempted best-effort and original error propagates. */
    call.mockImplementation(async (_channel: string, endpoint: string, body: Record<string, unknown>) => {
      if (endpoint === 'bot.history') return { ok: true, value: { rows: [] } }
      if (endpoint === 'bot.initialize' && body.renew === true) return { ok: true, value: { empty: false, renewed: true } }
      if (endpoint === 'bot.initialize' && body.release === true) throw new Error('release offline')
      if (endpoint === 'bot.initialize') return { ok: true, value: { empty: false, prompt: '作品概况提示', claimToken: 'tok-2' } }
      return { ok: true, value: {} }
    })
    prompt.mockRejectedValueOnce(new Error('network'))
    await expect(initializeBotSegment(ctx, 's-1')).rejects.toThrow('network')
    expect(call).toHaveBeenCalledWith('/dsh-editor-workbench', 'bot.initialize', {
      sessionId: 's-1',
      release: true,
      claimToken: 'tok-2',
    })
  })

  it('skips face.prompt cleanly when claim renew is rejected or fails, and returns false when confirm reports conflict (#10, #16)', async () => {
    const prompt = vi.fn(async () => ({ ok: true as const, value: { accepted: true as const } }))
    const release = vi.fn()
    const retain = vi.fn(() => ({
      ready: Promise.resolve({ session: { prompt } }),
      release,
    }))

    /* Renew rejected (expired / superseded / already initialized -> { empty: true }): skip prompt and confirm cleanly. */
    const callRenewExpired = vi.fn(async (_channel: string, endpoint: string, body: Record<string, unknown>) => {
      if (endpoint === 'bot.history') return { ok: true, value: { rows: [] } }
      if (endpoint === 'bot.initialize' && body.renew === true) return { ok: true, value: { empty: true } }
      if (endpoint === 'bot.initialize') return { ok: true, value: { empty: false, prompt: '作品概况提示', claimToken: 'tok-expired' } }
      return { ok: true, value: {} }
    })
    await expect(initializeBotSegment({ connection: { rpc: { call: callRenewExpired } }, sessions: { retain } } as unknown as ShellContext, 's-1')).resolves.toBe(false)
    expect(prompt).not.toHaveBeenCalled()
    expect(release).toHaveBeenCalledTimes(1)
    expect(callRenewExpired.mock.calls.some(([, endpoint, body]) => endpoint === 'bot.initialize' && (body as { confirm?: boolean }).confirm === true)).toBe(false)

    /* Renew RPC failure ({ ok: false }): skip prompt and attempt best-effort release. */
    const callRenewError = vi.fn(async (_channel: string, endpoint: string, body: Record<string, unknown>) => {
      if (endpoint === 'bot.history') return { ok: true, value: { rows: [] } }
      if (endpoint === 'bot.initialize' && body.renew === true) return { ok: false, error: { code: 'internal', message: 'offline' } }
      if (endpoint === 'bot.initialize' && body.release === true) return { ok: true, value: { empty: false, released: true } }
      if (endpoint === 'bot.initialize') return { ok: true, value: { empty: false, prompt: '作品概况提示', claimToken: 'tok-err' } }
      return { ok: true, value: {} }
    })
    await expect(initializeBotSegment({ connection: { rpc: { call: callRenewError } }, sessions: { retain } } as unknown as ShellContext, 's-1')).resolves.toBe(false)
    expect(prompt).not.toHaveBeenCalled()
    expect(callRenewError).toHaveBeenCalledWith('/dsh-editor-workbench', 'bot.initialize', {
      sessionId: 's-1',
      release: true,
      claimToken: 'tok-err',
    })

    /* Confirm returns conflict ({ empty: true }, without confirmed: true): must return false (#16). */
    const callConfirmConflict = vi.fn(async (_channel: string, endpoint: string, body: Record<string, unknown>) => {
      if (endpoint === 'bot.history') return { ok: true, value: { rows: [] } }
      if (endpoint === 'bot.initialize' && body.renew === true) return { ok: true, value: { empty: false, renewed: true } }
      if (endpoint === 'bot.initialize' && body.confirm === true) return { ok: true, value: { empty: true } }
      if (endpoint === 'bot.initialize') return { ok: true, value: { empty: false, prompt: '作品概况提示', claimToken: 'tok-conflict' } }
      return { ok: true, value: {} }
    })
    await expect(initializeBotSegment({ connection: { rpc: { call: callConfirmConflict } }, sessions: { retain } } as unknown as ShellContext, 's-1')).resolves.toBe(false)
    expect(prompt).toHaveBeenCalledTimes(1)
  })

  it('skips initialization when the segment already has rows or the work is empty', async () => {
    const callWithRows = vi.fn(async (_channel: string, endpoint: string) => {
      if (endpoint === 'bot.history') return { ok: true, value: { rows: [{ seq: 1 }] } }
      return { ok: true, value: {} }
    })
    const retain = vi.fn()
    await expect(initializeBotSegment({ connection: { rpc: { call: callWithRows } }, sessions: { retain } } as unknown as ShellContext, 's-1')).resolves.toBe(false)
    expect(retain).not.toHaveBeenCalled()

    const callEmpty = vi.fn(async (_channel: string, endpoint: string) => {
      if (endpoint === 'bot.history') return { ok: true, value: { rows: [] } }
      if (endpoint === 'bot.initialize') return { ok: true, value: { empty: true } }
      return { ok: true, value: {} }
    })
    await expect(initializeBotSegment({ connection: { rpc: { call: callEmpty } }, sessions: { retain } } as unknown as ShellContext, 's-1')).resolves.toBe(false)
    expect(retain).not.toHaveBeenCalled()
  })
})
