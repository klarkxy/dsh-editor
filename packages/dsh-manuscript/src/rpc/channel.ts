import type { IncomingMessage, ServerResponse } from 'node:http'

const CHANNEL_PATTERN = /^\/[A-Za-z0-9._~-]+$/
const ENDPOINT_SEGMENT = /^[A-Za-z0-9_$.-]+$/
const MAX_BODY_BYTES = 64 * 1024 * 1024

export type HostRpcHandler = (endpoint: string, payload: unknown, signal: AbortSignal) => Promise<unknown>

/** Authenticated peer supplied by the host router, never client input. */
export type HostRpcPeer = {
  readonly principal: { readonly kind: string }
  readonly signal: AbortSignal
}

export type HostRpcAdmission =
  | { readonly rejection: number }
  | { readonly peer: HostRpcPeer }

export type HostRpcContext = {
  webServer: {
    register: (route: {
      kind: 'prefix'
      path: string
      auth: 'required'
      handler: (req: IncomingMessage, res: ServerResponse, peer?: HostRpcPeer) => void | Promise<void>
    }) => () => void
  }
  connection: {
    admit?: (request: IncomingMessage) => HostRpcAdmission
    requestRejection?: (request: IncomingMessage) => number | undefined
  }
}

/**
 * Mount a Connection-compatible RPC channel on `ctx.webServer`.
 *
 * `connection.rpc.handle` in DSH 0.1.5 still reads `owner.webServer` through the
 * Connection fiber's shadow, so a consumer inject of `webServer` never applies.
 * Official host plugins register the HTTP route themselves instead.
 */
export function registerHostRpc(ctx: HostRpcContext, channel: string, handler: HostRpcHandler): () => void {
  if (!CHANNEL_PATTERN.test(channel) || channel === '/api') {
    throw new Error(`invalid RPC channel ${JSON.stringify(channel)}`)
  }
  return ctx.webServer.register({
    kind: 'prefix',
    path: channel,
    auth: 'required',
    handler: (req, res, peer) => dispatchHostRpc(ctx, channel, handler, req, res, peer),
  })
}

export function endpointFromRpcPath(channel: string, pathname: string): string | undefined {
  if (!pathname.startsWith(`${channel}/`)) return undefined
  const endpoint = pathname.slice(channel.length + 1)
  if (endpoint.split('/').some((segment) => segment === '' || segment === '.' || segment === '..' || !ENDPOINT_SEGMENT.test(segment))) {
    return undefined
  }
  return endpoint
}

function writeAdmissionRejection(res: ServerResponse, status: number): void {
  if (res.destroyed) return
  res.writeHead(status, { 'cache-control': 'no-store' })
  res.end(status === 401 ? 'unauthorized' : status === 403 ? 'forbidden' : 'service unavailable')
}

async function dispatchHostRpc(
  ctx: HostRpcContext,
  channel: string,
  handler: HostRpcHandler,
  req: IncomingMessage,
  res: ServerResponse,
  peer?: HostRpcPeer,
): Promise<void> {
  let admittedPeer: HostRpcPeer | undefined
  let rejection: number | undefined
  if (peer !== undefined) {
    if (peer.signal.aborted) rejection = 401
    else if (peer.principal.kind !== 'owner') rejection = 403
    else admittedPeer = peer
  } else if (typeof ctx.connection?.admit === 'function') {
    const admission = ctx.connection.admit(req)
    if ('rejection' in admission) {
      rejection = admission.rejection
    } else if (admission.peer.signal.aborted) {
      rejection = 401
    } else if (admission.peer.principal.kind !== 'owner') {
      rejection = 403
    } else {
      admittedPeer = admission.peer
    }
  } else if (typeof ctx.connection?.requestRejection === 'function') {
    rejection = ctx.connection.requestRejection(req)
  } else {
    writeAdmissionRejection(res, 503)
    return
  }
  if (rejection !== undefined) {
    writeAdmissionRejection(res, rejection)
    return
  }
  const abort = new AbortController()
  res.on('close', () => {
    if (!res.writableEnded) abort.abort()
  })
  const signal = admittedPeer === undefined ? abort.signal : AbortSignal.any([abort.signal, admittedPeer.signal])
  const url = new URL(req.url ?? '/', 'http://dsh.internal')
  const endpoint = endpointFromRpcPath(channel, url.pathname)
  if (req.method !== 'POST' || endpoint === undefined) {
    res.writeHead(404)
    res.end('not found')
    return
  }
  const contentType = String(req.headers['content-type'] ?? '').split(';', 1)[0]?.trim().toLowerCase()
  if (contentType !== 'application/json') {
    res.writeHead(415)
    res.end('content type must be application/json')
    return
  }
  const chunks: Buffer[] = []
  let received = 0
  const abortBodyRead = () => {
    req.destroy()
  }
  signal.addEventListener('abort', abortBodyRead, { once: true })
  try {
    signal.throwIfAborted()
    for await (const chunk of req) {
      signal.throwIfAborted()
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
      received += buffer.byteLength
      if (received > MAX_BODY_BYTES) {
        res.writeHead(413, { connection: 'close' })
        res.end()
        req.destroy()
        return
      }
      chunks.push(buffer)
    }
    signal.throwIfAborted()
  } catch (error) {
    if (admittedPeer?.signal.aborted) {
      if (!res.headersSent) writeAdmissionRejection(res, 401)
      return
    }
    if (abort.signal.aborted) return
    res.writeHead(500)
    res.end(`handler failure: ${String(error)}`)
    return
  } finally {
    signal.removeEventListener('abort', abortBodyRead)
  }
  let body: unknown
  try {
    body = JSON.parse(Buffer.concat(chunks).toString('utf8') || 'null')
  } catch {
    res.writeHead(400)
    res.end('body is not JSON')
    return
  }
  const record = body && typeof body === 'object' && !Array.isArray(body) ? body as Record<string, unknown> : {}
  const rpcId = typeof record.rpcId === 'string' ? record.rpcId : 'invalid-request'
  if (record.type !== 'client-request' || record.method !== endpoint) {
    writeJson(res, {
      type: 'server-response',
      rpcId,
      result: {
        ok: false,
        error: {
          code: 'gateway/bad-request',
          message: record.method !== endpoint
            ? `method ${JSON.stringify(record.method)} does not match endpoint ${JSON.stringify(endpoint)}`
            : 'invalid client-request message',
          details: { issues: [] },
        },
      },
    })
    return
  }
  try {
    const result = await handler(endpoint, record.payload, signal)
    if (admittedPeer?.signal.aborted) {
      if (!res.headersSent) writeAdmissionRejection(res, 401)
      return
    }
    if (abort.signal.aborted) return
    writeJson(res, { type: 'server-response', rpcId, result })
  } catch (error) {
    if (admittedPeer?.signal.aborted) {
      if (!res.headersSent) writeAdmissionRejection(res, 401)
      return
    }
    if (abort.signal.aborted) return
    res.writeHead(500)
    res.end(`handler failure: ${String(error)}`)
  }
}

function writeJson(res: ServerResponse, body: unknown): void {
  res.writeHead(200, { 'content-type': 'application/json' })
  res.end(JSON.stringify(body))
}
