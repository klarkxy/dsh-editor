import { WebError } from '@deepseek-ai/dsh-web'

/** Injected transport so unit tests never touch the network. */
export type FetchLike = typeof fetch

export interface RequestLimits {
  /** Own deadline for the request and its body read, in milliseconds. */
  readonly timeoutMs: number
  /** Body cap in bytes. */
  readonly maxBytes: number
  /** Operation name used in error messages. */
  readonly label: string
}

/**
 * Run one GET under the caller's abort signal plus an owned deadline, hand the response to
 * `handle`, and translate transport, cancellation, timeout, and size failures into WebErrors.
 * A caller abort always surfaces as `WEB_ABORTED`; `handle` errors keep their own code.
 */
export async function requestAndRead<T>(
  fetchImpl: FetchLike,
  url: string,
  headers: Record<string, string>,
  callerSignal: AbortSignal | undefined,
  limits: RequestLimits,
  handle: (response: Response, readText: () => Promise<string>) => Promise<T>,
): Promise<T> {
  const aborted = (cause?: unknown): WebError => new WebError(
    `${limits.label}已取消。`,
    'WEB_ABORTED',
    cause === undefined ? undefined : { cause },
  )
  if (callerSignal?.aborted) throw aborted()
  const deadline = new AbortController()
  const timer = setTimeout(() => { deadline.abort() }, limits.timeoutMs)
  const signal = callerSignal === undefined ? deadline.signal : AbortSignal.any([callerSignal, deadline.signal])
  try {
    let response: Response
    try {
      response = await fetchImpl(url, { method: 'GET', headers, redirect: 'follow', signal })
    } catch (error) {
      if (callerSignal?.aborted) throw aborted(error)
      if (deadline.signal.aborted) throw new WebError(`${limits.label}超时。`, 'WEB_PROVIDER_ERROR', { cause: error })
      throw new WebError(`${limits.label}请求失败：${errorText(error)}`, 'WEB_PROVIDER_ERROR', { cause: error })
    }
    try {
      return await handle(response, () => readTextCapped(response, limits.maxBytes, limits.label))
    } catch (error) {
      if (callerSignal?.aborted) throw aborted(error)
      if (error instanceof WebError) throw error
      if (deadline.signal.aborted) {
        throw new WebError(`${limits.label}超时。`, 'WEB_PROVIDER_ERROR', { cause: error })
      }
      throw new WebError(`${limits.label}请求失败：${errorText(error)}`, 'WEB_PROVIDER_ERROR', { cause: error })
    }
  } finally {
    clearTimeout(timer)
  }
}

/** Release a response body the caller does not read; a body that cannot be cancelled is already unusable. */
export async function cancelBody(response: Response): Promise<void> {
  try {
    await response.body?.cancel()
  } catch {
    // The stream already errored or closed; nothing is left to release.
  }
}

async function readTextCapped(response: Response, maxBytes: number, label: string): Promise<string> {
  const tooLarge = (): WebError => new WebError(
    `${label}响应超过 ${(maxBytes / (1024 * 1024)).toFixed(0)} MB 上限。`,
    'WEB_PROVIDER_ERROR',
  )
  const declared = response.headers.get('content-length')
  if (declared !== null && Number.isFinite(Number(declared)) && Number(declared) > maxBytes) {
    await cancelBody(response)
    throw tooLarge()
  }
  if (!response.body) return ''
  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      total += value.byteLength
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined)
        throw tooLarge()
      }
      chunks.push(value)
    }
  } finally {
    reader.releaseLock()
  }
  const merged = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    merged.set(chunk, offset)
    offset += chunk.byteLength
  }
  return new TextDecoder().decode(merged)
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
