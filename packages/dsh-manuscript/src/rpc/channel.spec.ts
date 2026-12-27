import { EventEmitter } from 'node:events'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { describe, expect, it, vi } from 'vitest'
import { endpointFromRpcPath, registerHostRpc, type HostRpcPeer } from './channel.ts'

function request(options: {
  method?: string
  url: string
  headers?: Record<string, string>
  body?: string
}): IncomingMessage {
  const emitter = new EventEmitter() as IncomingMessage & EventEmitter
  emitter.method = options.method ?? 'POST'
  emitter.url = options.url
  emitter.headers = options.headers ?? { 'content-type': 'application/json' }
  ;(emitter as IncomingMessage & { [Symbol.asyncIterator](): AsyncGenerator<Buffer> })[Symbol.asyncIterator] = async function* () {
    if (options.body) yield Buffer.from(options.body)
  }
  emitter.destroy = vi.fn()
  return emitter
}

function response() {
  const writes: Array<{ status: number; body: string; headers?: Record<string, string | number | string[]> }> = []
  const res = {
    writableEnded: false,
    writeHead(status: number, headers?: Record<string, string | number | string[]>) {
      writes.push({ status, body: '', headers })
      return res
    },
    end(body?: string) {
      res.writableEnded = true
      if (!writes.length) writes.push({ status: 200, body: '' })
      writes[writes.length - 1]!.body = body === undefined ? '' : String(body)
      return res
    },
    on() { return res },
  }
  return { res: res as unknown as ServerResponse, writes }
}

describe('registerHostRpc', () => {
  const validBody = JSON.stringify({
    type: 'client-request',
    rpcId: 'rpc-1',
    method: 'file.read',
    payload: { path: '正文/1.md' },
  })

  it('mounts a prefix route with auth required on webServer, not connection.rpc.handle', () => {
    const register = vi.fn(() => () => undefined)
    registerHostRpc({
      webServer: { register },
      connection: {},
    }, '/manuscript', async () => ({ ok: true }))
    expect(register).toHaveBeenCalledWith({
      kind: 'prefix',
      path: '/manuscript',
      auth: 'required',
      handler: expect.any(Function),
    })
  })

  it('admits an owner peer and propagates peer signal aborts into handler signal', async () => {
    const register = vi.fn()
    let capturedSignal: AbortSignal | undefined
    registerHostRpc({
      webServer: { register },
      connection: {},
    }, '/manuscript', async (endpoint, payload, signal) => {
      capturedSignal = signal
      return { endpoint, payload }
    })
    const handler = register.mock.calls[0]![0].handler as (req: IncomingMessage, res: ServerResponse, peer?: HostRpcPeer) => Promise<void>
    const peerController = new AbortController()
    const { res, writes } = response()
    await handler(request({ url: '/manuscript/file.read', body: validBody }), res, {
      principal: { kind: 'owner' },
      signal: peerController.signal,
    })
    expect(writes[0]).toMatchObject({ status: 200 })
    expect(JSON.parse(writes[0]!.body)).toEqual({
      type: 'server-response',
      rpcId: 'rpc-1',
      result: { endpoint: 'file.read', payload: { path: '正文/1.md' } },
    })
    expect(capturedSignal?.aborted).toBe(false)
    peerController.abort()
    expect(capturedSignal?.aborted).toBe(true)
  })

  it('rejects non-owner and already-aborted peers fail-closed', async () => {
    const register = vi.fn()
    const rpc = vi.fn(async () => ({ ok: true }))
    registerHostRpc({ webServer: { register }, connection: {} }, '/manuscript', rpc)
    const handler = register.mock.calls[0]![0].handler as (req: IncomingMessage, res: ServerResponse, peer?: HostRpcPeer) => Promise<void>

    const nonOwner = response()
    await handler(request({ url: '/manuscript/file.read', body: validBody }), nonOwner.res, {
      principal: { kind: 'guest' },
      signal: new AbortController().signal,
    })
    expect(nonOwner.writes[0]).toMatchObject({ status: 403, body: 'forbidden', headers: { 'cache-control': 'no-store' } })

    const abortedPeer = new AbortController()
    abortedPeer.abort()
    const aborted = response()
    await handler(request({ url: '/manuscript/file.read', body: validBody }), aborted.res, {
      principal: { kind: 'owner' },
      signal: abortedPeer.signal,
    })
    expect(aborted.writes[0]).toMatchObject({ status: 401, body: 'unauthorized', headers: { 'cache-control': 'no-store' } })
    expect(rpc).not.toHaveBeenCalled()
  })

  it('falls back to connection.admit when router peer is absent', async () => {
    const register = vi.fn()
    let seenSignal: AbortSignal | undefined
    const peerController = new AbortController()
    const admit = vi.fn()
      .mockReturnValueOnce({ rejection: 403 })
      .mockReturnValueOnce({ peer: { principal: { kind: 'guest' }, signal: new AbortController().signal } })
      .mockReturnValueOnce({ peer: { principal: { kind: 'owner' }, signal: peerController.signal } })
    registerHostRpc({
      webServer: { register },
      connection: { admit },
    }, '/manuscript', async (endpoint, _payload, signal) => {
      seenSignal = signal
      return { endpoint }
    })
    const handler = register.mock.calls[0]![0].handler as (req: IncomingMessage, res: ServerResponse) => Promise<void>

    const rejected = response()
    await handler(request({ url: '/manuscript/file.read', body: validBody }), rejected.res)
    expect(rejected.writes[0]).toMatchObject({ status: 403, body: 'forbidden', headers: { 'cache-control': 'no-store' } })

    const guest = response()
    await handler(request({ url: '/manuscript/file.read', body: validBody }), guest.res)
    expect(guest.writes[0]).toMatchObject({ status: 403, body: 'forbidden', headers: { 'cache-control': 'no-store' } })

    const ok = response()
    await handler(request({ url: '/manuscript/file.read', body: validBody }), ok.res)
    expect(ok.writes[0]).toMatchObject({ status: 200 })
    expect(JSON.parse(ok.writes[0]!.body)).toEqual({ type: 'server-response', rpcId: 'rpc-1', result: { endpoint: 'file.read' } })
    peerController.abort()
    expect(seenSignal?.aborted).toBe(true)
  })

  it('dispatches a Connection client-request envelope via legacy requestRejection', async () => {
    const register = vi.fn()
    registerHostRpc({
      webServer: { register },
      connection: { requestRejection: () => undefined },
    }, '/manuscript', async (endpoint, payload) => ({ endpoint, payload }))
    const handler = register.mock.calls[0]![0].handler as (req: IncomingMessage, res: ServerResponse) => Promise<void>
    const { res, writes } = response()
    await handler(request({
      url: '/manuscript/file.read',
      body: validBody,
    }), res)
    expect(writes[0]).toMatchObject({ status: 200 })
    expect(JSON.parse(writes[0]!.body)).toEqual({
      type: 'server-response',
      rpcId: 'rpc-1',
      result: { endpoint: 'file.read', payload: { path: '正文/1.md' } },
    })
  })

  it('honors legacy requestRejection denials', async () => {
    const register = vi.fn()
    registerHostRpc({
      webServer: { register },
      connection: { requestRejection: () => 401 },
    }, '/manuscript', async () => ({ ok: true }))
    const handler = register.mock.calls[0]![0].handler as (req: IncomingMessage, res: ServerResponse) => Promise<void>
    const { res, writes } = response()
    await handler(request({ url: '/manuscript/file.read', body: '{}' }), res)
    expect(writes[0]).toMatchObject({ status: 401, body: 'unauthorized', headers: { 'cache-control': 'no-store' } })
  })

  it('fails closed with 503 when peer, admit, and requestRejection are all unavailable', async () => {
    const register = vi.fn()
    const rpc = vi.fn(async () => ({ ok: true }))
    registerHostRpc({
      webServer: { register },
      connection: {},
    }, '/manuscript', rpc)
    const handler = register.mock.calls[0]![0].handler as (req: IncomingMessage, res: ServerResponse) => Promise<void>
    const { res, writes } = response()
    await handler(request({ url: '/manuscript/file.read', body: validBody }), res)
    expect(writes[0]).toMatchObject({ status: 503, body: 'service unavailable', headers: { 'cache-control': 'no-store' } })
    expect(rpc).not.toHaveBeenCalled()
  })
})

describe('endpointFromRpcPath', () => {
  it('accepts a single endpoint segment under the channel', () => {
    expect(endpointFromRpcPath('/manuscript', '/manuscript/file.read')).toBe('file.read')
    expect(endpointFromRpcPath('/manuscript', '/manuscript/../secret')).toBeUndefined()
    expect(endpointFromRpcPath('/manuscript', '/other/file.read')).toBeUndefined()
  })
})
