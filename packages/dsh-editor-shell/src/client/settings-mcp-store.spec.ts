import { afterEach, describe, expect, it, vi } from 'vitest'
import type {
  EditorRemote,
  McpManagedServerView,
  McpProbeResult,
  RpcResult,
  SettingsNamespaceView,
} from '../dsh-compat.ts'
import type { SettingsDescribeFace, SettingsMirrorSnapshot } from './shared.ts'
import type { SettingsSchemaOps } from './settings-models-store.ts'
import {
  McpStore,
  draftFromServerRow,
  emptyMcpFormDraft,
  findInvalidTemplate,
  formatKeyValueLines,
  formatMcpArgs,
  isSettingsConflictCode,
  joinMcpServerRows,
  maskMcpSecrets,
  parseKeyValueLines,
  parseMcpArgs,
  summarizeMcpServerRow,
  validateMcpFormDraft,
} from './settings-mcp-store.ts'
import { resetLocaleForTests, t } from '../i18n/index.ts'

const schema: Pick<SettingsSchemaOps, 'getPath' | 'hasPath'> = {
  getPath: (value, path) => path.reduce<unknown>(
    (current, key) => (typeof current === 'object' && current !== null && !Array.isArray(current)
      ? (current as Record<string, unknown>)[key]
      : undefined),
    value,
  ),
  hasPath: (value, path) => {
    let current = value
    for (const key of path) {
      if (typeof current !== 'object' || current === null || Array.isArray(current)) return false
      if (!Object.prototype.hasOwnProperty.call(current, key)) return false
      current = (current as Record<string, unknown>)[key]
    }
    return true
  },
}

function createFakeStream() {
  const queue: Array<IteratorResult<McpManagedServerView[]>> = []
  const waiters: Array<{ resolve: (r: IteratorResult<McpManagedServerView[]>) => void; reject: (err: unknown) => void }> = []
  let closed = false
  const dispose = vi.fn(() => {
    closed = true
    while (waiters.length > 0) waiters.shift()!.resolve({ value: undefined as never, done: true })
  })
  const push = (views: McpManagedServerView[]) => {
    if (closed) return
    const waiter = waiters.shift()
    if (waiter) waiter.resolve({ value: views, done: false })
    else queue.push({ value: views, done: false })
  }
  const fail = (err: unknown) => {
    closed = true
    const waiter = waiters.shift()
    if (waiter) waiter.reject(err)
  }
  const handle: AsyncIterable<McpManagedServerView[]> & { dispose(): void } = {
    dispose,
    [Symbol.asyncIterator]() {
      return {
        next() {
          if (queue.length > 0) return Promise.resolve(queue.shift()!)
          if (closed) return Promise.resolve({ value: undefined as never, done: true })
          return new Promise((resolve, reject) => waiters.push({ resolve, reject }))
        },
        return() {
          dispose()
          return Promise.resolve({ value: undefined as never, done: true })
        },
      }
    },
  }
  return { handle, push, fail, dispose }
}

function fixture(options: {
  namespace?: SettingsNamespaceView
  writable?: boolean
  withManager?: boolean
} = {}) {
  const ns: SettingsNamespaceView = options.namespace ?? {
    ns: 'mcp-manager',
    revision: 3,
    value: {
      servers: {
        fs: { transport: 'stdio', command: 'npx', args: ['-y', '@mcp/fs'], env: { ROOT: '${credential:FS_ROOT}' }, cwd: '', enabled: true },
      },
    },
    user: {
      servers: {
        fs: { transport: 'stdio', command: 'npx', args: ['-y', '@mcp/fs'], env: { ROOT: '${credential:FS_ROOT}' }, cwd: '', enabled: true },
      },
    },
    base: {},
  }
  let mirror: SettingsMirrorSnapshot = {
    status: 'ready',
    error: null,
    view: {
      writable: options.writable ?? true,
      hasDocument: true,
      namespaces: options.namespace === undefined && options.withManager === false ? [] : [ns],
    },
  }
  const streams: Array<ReturnType<typeof createFakeStream>> = []
  const watch = vi.fn(() => {
    const stream = createFakeStream()
    streams.push(stream)
    return stream.handle
  })
  const probe = vi.fn(async (): Promise<RpcResult<McpProbeResult>> => ({
    ok: true,
    value: { ok: true, toolNames: ['read_file'], truncated: false, durationMs: 42, closeConfirmed: true },
  }))
  const restart = vi.fn(async (): Promise<RpcResult<void>> => ({ ok: true, value: undefined }))
  const mutate = vi.fn(async (_ns: string, ops: readonly unknown[], revision: number): Promise<RpcResult<SettingsNamespaceView>> => ({
    ok: true,
    value: { ...ns, revision: revision + 1 },
  }))
  const describeFace: SettingsDescribeFace = {
    ensure: vi.fn(async () => {}),
    subscribe: () => () => {},
    getSnapshot: () => mirror,
    acceptView: vi.fn((view) => {
      mirror = { ...mirror, view: { ...mirror.view!, namespaces: [view] } }
    }),
  }
  const api = {
    settings: { mutate },
    ...(options.withManager === false ? {} : { mcpManager: { watch, probe, restart } }),
  } as unknown as EditorRemote
  return {
    store: new McpStore(api, describeFace, schema),
    streams,
    watch,
    probe,
    restart,
    mutate,
    describeFace,
    setMirror: (next: SettingsMirrorSnapshot) => { mirror = next },
  }
}

afterEach(() => {
  resetLocaleForTests()
})

describe('mcp arg and key-value helpers', () => {
  it('parses and formats quoted arguments while preserving Windows paths', () => {
    expect(parseMcpArgs('-y @scope/pkg "C:\\my folder\\file.js" \'single quoted\'')).toEqual({
      args: ['-y', '@scope/pkg', 'C:\\my folder\\file.js', 'single quoted'],
    })
    expect(parseMcpArgs('C:\\tools\\server.exe --port 8080')).toEqual({
      args: ['C:\\tools\\server.exe', '--port', '8080'],
    })
    expect(parseMcpArgs('"unterminated')).toEqual({ args: [], error: 'unterminatedQuote' })
    expect(formatMcpArgs(['-y', 'has space', 'plain'])).toBe('-y "has space" plain')
  })

  it('keeps quoted Windows UNC prefixes and round-trips format/parse', () => {
    const unc = '\\\\fileserver\\Team Share'
    expect(parseMcpArgs(`"${unc}"`)).toEqual({ args: [unc] })
    expect(parseMcpArgs(formatMcpArgs([unc]))).toEqual({ args: [unc] })
    expect(parseMcpArgs(formatMcpArgs(['C:\\my folder\\file.js']))).toEqual({
      args: ['C:\\my folder\\file.js'],
    })
    expect(parseMcpArgs(formatMcpArgs(['say "hello"']))).toEqual({ args: ['say "hello"'] })
    expect(parseMcpArgs(formatMcpArgs(["C:\\O'Brien\\"]))).toEqual({ args: ["C:\\O'Brien\\"] })
    expect(parseMcpArgs(formatMcpArgs(["C:\\O'Brien\\\\"]))).toEqual({ args: ["C:\\O'Brien\\\\"] })
  })

  it('splits multiline launch args the way a textarea paste keeps them', () => {
    expect(parseMcpArgs('--root\n/home/writer')).toEqual({
      args: ['--root', '/home/writer'],
    })
    expect(parseMcpArgs('--root\r\n/home/writer')).toEqual({
      args: ['--root', '/home/writer'],
    })
    const pasted = validateMcpFormDraft(
      { ...emptyMcpFormDraft(), name: 'fs', command: 'npx', argsText: '--root\n/home/writer' },
      { mode: 'edit', existingNames: new Set() },
    )
    expect(pasted).toMatchObject({ ok: true, entry: { args: ['--root', '/home/writer'] } })
  })

  it('parses env and header lines and validates ${credential:REF} templates', () => {
    expect(parseKeyValueLines('TOKEN=${credential:API_TOKEN}\nEMPTY=', '=')).toEqual({
      entries: { TOKEN: '${credential:API_TOKEN}', EMPTY: '' },
    })
    expect(parseKeyValueLines('BAD LINE', '=')).toEqual({ entries: {}, errorLine: 1 })
    expect(parseKeyValueLines('Authorization: Bearer ${credential:TOK}\nX-Custom: a:b', ':', { trimValue: true })).toEqual({
      entries: { Authorization: 'Bearer ${credential:TOK}', 'X-Custom': 'a:b' },
    })
    expect(parseKeyValueLines('MissingColon', ':', { trimValue: true })).toEqual({ entries: {}, errorLine: 1 })
    expect(formatKeyValueLines({ A: '1', B: '2' }, ':')).toBe('A: 1\nB: 2')

    expect(findInvalidTemplate('${credential:VALID_1}')).toBeUndefined()
    expect(findInvalidTemplate('${env:NOPE}')).toBe('${env:NOPE}')
    expect(findInvalidTemplate('${credential:123BAD}')).toBe('${credential:123BAD}')
  })

  it('validates stdio and streamable-http drafts and strips cross-transport fields', () => {
    const existing = new Set(['taken'])
    const badName = validateMcpFormDraft(
      { ...emptyMcpFormDraft(), name: 'taken', command: 'npx' },
      { mode: 'create', existingNames: existing },
    )
    expect(badName.ok).toBe(false)
    if (!badName.ok) expect(badName.fieldErrors.name).toBe(t('mcp.errNameExists'))

    const badPattern = validateMcpFormDraft(
      { ...emptyMcpFormDraft(), name: 'bad name!', command: 'npx' },
      { mode: 'create', existingNames: existing },
    )
    expect(badPattern.ok).toBe(false)
    if (!badPattern.ok) expect(badPattern.fieldErrors.name).toBe(t('mcp.errNamePattern'))

    const badTemplate = validateMcpFormDraft(
      { ...emptyMcpFormDraft(), name: 'srv', transport: 'streamable-http', url: 'https://mcp.example.com', headersText: 'Auth: ${BAD}' },
      { mode: 'create', existingNames: existing },
    )
    expect(badTemplate.ok).toBe(false)
    if (!badTemplate.ok) expect(badTemplate.fieldErrors.headers).toContain('${BAD}')

    const validStdio = validateMcpFormDraft(
      {
        ...emptyMcpFormDraft(),
        name: 'my_srv',
        transport: 'stdio',
        command: 'npx',
        argsText: '-y @mcp/server',
        envText: 'KEY=${credential:MY_KEY}',
        cwd: '/tmp',
      },
      {
        mode: 'edit',
        existingNames: existing,
        existingConfig: { transport: 'streamable-http', url: 'https://old', enabled: true, startupTimeoutMs: 15000 },
      },
    )
    expect(validStdio).toEqual({
      ok: true,
      entry: {
        startupTimeoutMs: 15000,
        transport: 'stdio',
        command: 'npx',
        args: ['-y', '@mcp/server'],
        env: { KEY: '${credential:MY_KEY}' },
        cwd: '/tmp',
        enabled: true,
      },
    })

    const validBaseReset = validateMcpFormDraft(
      {
        ...emptyMcpFormDraft(),
        name: 'base_srv',
        transport: 'streamable-http',
        url: 'https://mcp.example.com/sse',
        headersText: 'Authorization: Bearer ${credential:TOK}',
      },
      { mode: 'edit', existingNames: existing, inBase: true },
    )
    expect(validBaseReset).toEqual({
      ok: true,
      entry: {
        transport: 'streamable-http',
        url: 'https://mcp.example.com/sse',
        headers: { Authorization: 'Bearer ${credential:TOK}' },
        enabled: true,
        command: '',
        args: [],
        env: {},
        cwd: '',
      },
    })

    const credentialUrl = validateMcpFormDraft(
      {
        ...emptyMcpFormDraft(),
        name: 'templated',
        transport: 'streamable-http',
        url: '${credential:MCP_ENDPOINT}',
        headersText: 'X-Debug: 1',
      },
      { mode: 'edit', existingNames: existing },
    )
    expect(credentialUrl).toEqual({
      ok: true,
      entry: {
        transport: 'streamable-http',
        url: '${credential:MCP_ENDPOINT}',
        headers: { 'X-Debug': '1' },
        enabled: true,
      },
    })

    const mixedTemplateUrl = validateMcpFormDraft(
      {
        ...emptyMcpFormDraft(),
        name: 'mixed',
        transport: 'streamable-http',
        url: 'https://${credential:MCP_HOST}/mcp',
      },
      { mode: 'edit', existingNames: existing },
    )
    expect(mixedTemplateUrl.ok).toBe(true)

    const stillInvalidLiteral = validateMcpFormDraft(
      {
        ...emptyMcpFormDraft(),
        name: 'bad',
        transport: 'streamable-http',
        url: 'ftp://mcp.example.com',
      },
      { mode: 'edit', existingNames: existing },
    )
    expect(stillInvalidLiteral.ok).toBe(false)
    if (!stillInvalidLiteral.ok) expect(stillInvalidLiteral.fieldErrors.url).toBe(t('mcp.errUrlInvalid'))

    const ftpWithTemplate = validateMcpFormDraft(
      {
        ...emptyMcpFormDraft(),
        name: 'ftp-template',
        transport: 'streamable-http',
        url: 'ftp://${credential:MCP_HOST}/mcp',
      },
      { mode: 'edit', existingNames: existing },
    )
    expect(ftpWithTemplate.ok).toBe(false)
    if (!ftpWithTemplate.ok) expect(ftpWithTemplate.fieldErrors.url).toBe(t('mcp.errUrlInvalid'))
  })

  it('masks plaintext tokens in list summaries and leaves form drafts intact', () => {
    expect(maskMcpSecrets('https://user:s3cret@mcp.example.com/mcp?api_key=abc123')).toBe(
      'https://••••:••••@mcp.example.com/mcp?api_key=••••',
    )
    expect(maskMcpSecrets('https://mcp.example.com/mcp?token=${credential:MCP_TOKEN}')).toBe(
      'https://mcp.example.com/mcp?token=${credential:MCP_TOKEN}',
    )
    const httpRow = {
      name: 'remote',
      source: 'user' as const,
      configured: true,
      config: {
        transport: 'streamable-http' as const,
        url: 'https://mcp.example.com/mcp?access_token=super-secret',
        enabled: true,
      },
      status: { state: 'disabled' as const },
      removable: true,
      editable: true,
      controllable: true,
    }
    expect(summarizeMcpServerRow(httpRow)).toBe('https://mcp.example.com/mcp?access_token=••••')
    expect(draftFromServerRow(httpRow).url).toBe('https://mcp.example.com/mcp?access_token=super-secret')

    const stdioRow = {
      name: 'fs',
      source: 'user' as const,
      configured: true,
      config: {
        transport: 'stdio' as const,
        command: 'npx',
        args: ['-y', '@mcp/fs', '--token', 'sk-live-abcdefghijklmnopqrstuvwxyz', '--root', '/home/writer'],
        enabled: true,
      },
      status: { state: 'connected' as const, toolCount: 1, connectedAt: 1 },
      removable: true,
      editable: true,
      controllable: true,
    }
    const summary = summarizeMcpServerRow(stdioRow)
    expect(summary).toContain('npx')
    expect(summary).toContain('@mcp/fs')
    expect(summary).toContain('/home/writer')
    expect(summary).toContain('••••')
    expect(summary).not.toContain('sk-live-abcdefghijklmnopqrstuvwxyz')
    expect(draftFromServerRow(stdioRow).argsText).toContain('sk-live-abcdefghijklmnopqrstuvwxyz')
  })
})

describe('joinMcpServerRows and McpStore', () => {
  it('joins configured, base, plugin-registered, and retained cleanup rows cleanly', () => {
    const ns: SettingsNamespaceView = {
      ns: 'mcp-manager',
      revision: 1,
      value: {
        servers: {
          userSrv: { transport: 'stdio', command: 'node', args: ['a.js'], enabled: true },
          baseSrv: { transport: 'streamable-http', url: 'https://a.test/mcp', enabled: false },
        },
      },
      user: {
        servers: {
          userSrv: { transport: 'stdio', command: 'node', args: ['a.js'], enabled: true },
        },
      },
      base: {
        servers: {
          baseSrv: { transport: 'streamable-http', url: 'https://a.test/mcp', enabled: false },
        },
      },
    }
    const views: McpManagedServerView[] = [
      { name: 'userSrv', configured: true, status: { state: 'connected', toolCount: 4, connectedAt: 100 } },
      { name: 'pluginSrv', configured: true, status: { state: 'connecting', attempt: 1 } },
      { name: 'orphanSrv', configured: false, status: { state: 'failed', reason: 'cleanup', result: { closeConfirmed: false, cleanupError: 'hung' } } },
    ]
    const rows = joinMcpServerRows(ns, views, true, true, schema)
    expect(rows.map((r) => [r.name, r.source, r.removable, r.editable, r.controllable, r.status.state])).toEqual([
      ['userSrv', 'user', true, true, true, 'connected'],
      ['baseSrv', 'base', false, true, true, 'disabled'],
      ['pluginSrv', 'plugin', false, false, true, 'connecting'],
      ['orphanSrv', 'retained', false, false, false, 'failed'],
    ])
    const draft = draftFromServerRow(rows[0]!)
    expect(draft).toMatchObject({ name: 'userSrv', transport: 'stdio', command: 'node', argsText: 'a.js', enabled: true })
  })

  it('watches live status updates and reopens the stream on connection reset', async () => {
    const f = fixture()
    await f.store.load()
    f.store.startWatch()
    expect(f.watch).toHaveBeenCalledTimes(1)

    f.streams[0]!.push([{ name: 'fs', configured: true, status: { state: 'connected', toolCount: 2, connectedAt: 1 } }])
    await vi.waitFor(() => {
      expect(f.store.getSnapshot().rows[0]?.status).toEqual({ state: 'connected', toolCount: 2, connectedAt: 1 })
    })

    f.streams[0]!.fail(new Error('sse dropped'))
    await vi.waitFor(() => {
      expect(f.store.getSnapshot().watchError).toBe('sse dropped')
    })

    f.store.handleConnectionReset()
    expect(f.watch).toHaveBeenCalledTimes(2)
    f.streams[1]!.push([{ name: 'fs', configured: true, status: { state: 'connected', toolCount: 3, connectedAt: 2 } }])
    await vi.waitFor(() => {
      expect(f.store.getSnapshot().watchError).toBeNull()
      expect(f.store.getSnapshot().rows[0]?.status).toEqual({ state: 'connected', toolCount: 3, connectedAt: 2 })
    })

    f.store.dispose()
    expect(f.streams[1]!.dispose).toHaveBeenCalled()
  })

  it('mutates servers with expected revision, handles conflicts, and calls probe/restart', async () => {
    const f = fixture()
    await f.store.load()

    const toggled = await f.store.toggleServer('fs', false)
    expect(toggled.ok).toBe(true)
    expect(f.mutate).toHaveBeenCalledWith('mcp-manager', [{ op: 'set', path: ['servers', 'fs', 'enabled'], value: false }], 3)
    expect(f.describeFace.acceptView).toHaveBeenCalledWith(expect.objectContaining({ revision: 4 }))

    const deleted = await f.store.deleteServer('fs')
    expect(deleted.ok).toBe(true)
    expect(f.mutate).toHaveBeenLastCalledWith('mcp-manager', [{ op: 'unset', path: ['servers', 'fs'] }], 4)

    f.mutate.mockResolvedValueOnce({ ok: false, error: { code: 'settings/conflict', message: 'stale' } })
    const conflict = await f.store.saveServer('extra', { transport: 'stdio', command: 'npx', enabled: true })
    expect(conflict).toEqual({ ok: false, error: { code: 'settings/conflict', message: t('mcp.conflict') } })
    expect(isSettingsConflictCode('settings-conflict')).toBe(true)
    expect(isSettingsConflictCode('settings/conflict')).toBe(true)

    f.mutate.mockClear()
    const laterNs = {
      ns: 'mcp-manager',
      revision: 9,
      value: { servers: { fs: { transport: 'stdio', command: 'npx', args: ['-y', '@mcp/fs'], enabled: true, url: 'https://new.example/mcp' } } },
      user: { servers: { fs: { transport: 'stdio', command: 'npx', args: ['-y', '@mcp/fs'], enabled: true, url: 'https://new.example/mcp' } } },
      base: {},
    }
    f.setMirror({
      status: 'ready',
      error: null,
      view: { writable: true, hasDocument: true, namespaces: [laterNs] },
    })
    await f.store.load()
    expect(f.store.getSnapshot().namespace?.revision).toBe(9)
    await f.store.saveServer('fs', { transport: 'stdio', command: 'npx', enabled: true }, 3)
    expect(f.mutate).toHaveBeenLastCalledWith(
      'mcp-manager',
      [{ op: 'set', path: ['servers', 'fs'], value: { transport: 'stdio', command: 'npx', enabled: true } }],
      3,
    )

    const probed = await f.store.probeServer('fs')
    expect(probed.ok).toBe(true)
    expect(f.probe).toHaveBeenCalledWith('fs', undefined)

    const restarted = await f.store.restartServer('fs')
    expect(restarted.ok).toBe(true)
    expect(f.restart).toHaveBeenCalledWith('fs')
  })

  it('degrades gracefully when remote.mcpManager is absent', async () => {
    const f = fixture({ withManager: false })
    await f.store.load()
    f.store.startWatch()
    expect(f.store.getSnapshot().managerAvailable).toBe(false)
    expect(await f.store.probeServer('fs')).toEqual({ ok: false, error: { code: 'unavailable', message: t('mcp.unavailable') } })
    expect(await f.store.restartServer('fs')).toEqual({ ok: false, error: { code: 'unavailable', message: t('mcp.unavailable') } })
  })
})
