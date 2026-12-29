import type { Context } from '@deepseek-ai/cordis'
import type { GenerateOptions, Message, ReasoningEffortId, StreamChunk, ToolCallId, ToolHistory, ToolSchema } from '@deepseek-ai/dsh-llm'
import type { Session, SessionId } from '@deepseek-ai/dsh-session'
import { describe, expect, it, vi } from 'vitest'
import {
  BOT_SUMMARY_INSTRUCTION,
  fittedOutputCap,
  hasUnansweredToolCall,
  parseSummaryBlocks,
  summarizeSession,
} from './summary.ts'

function userMsg(text: string): Message {
  return { role: 'user', content: [{ type: 'text', text }] } as Message
}

function assistantToolCall(id: string, name = 'read'): Message {
  return {
    role: 'assistant',
    content: [{ type: 'tool-call', id: id as ToolCallId, name, arguments: '{}' }],
  } as Message
}

function toolResult(toolCallId: string, text = 'ok'): Message {
  return {
    role: 'tool',
    toolCallId: toolCallId as ToolCallId,
    content: [{ type: 'text', text }],
  } as Message
}

function fakeSession(options?: {
  config?: {
    provider?: string
    model?: string
    reasoningEffort?: ReasoningEffortId
    temperature?: number
    maxTokens?: number
    stop?: readonly string[]
  }
  tools?: ToolSchema[]
  messages?: Message[]
  toolHistory?: ToolHistory
  contextWindow?: number
}): Session {
  return {
    id: 'session-summary-1' as SessionId,
    requestHeader: () => ({
      config: {
        provider: 'anthropic',
        model: 'claude-test',
        ...options?.config,
      },
      ...(options?.tools ? { tools: options.tools } : {}),
    }),
    requestContext: () => (options?.contextWindow ? { contextWindow: options.contextWindow } : undefined),
    deriveMessages: () => options?.messages ?? [userMsg('第一段对话')],
    toolHistory: () => options?.toolHistory ?? { tools: [], updates: [] },
  } as unknown as Session
}

function asyncChunks(chunks: StreamChunk[], onReturn?: () => void): AsyncIterable<StreamChunk> {
  return {
    [Symbol.asyncIterator]() {
      let index = 0
      return {
        async next() {
          if (index < chunks.length) return { value: chunks[index++]!, done: false }
          return { value: undefined, done: true }
        },
        async return() {
          onReturn?.()
          return { value: undefined, done: true }
        },
      }
    },
  }
}

describe('summary parsing', () => {
  it('takes the last recap and handoff blocks', () => {
    const text = '前言 <recap>旧回顾</recap> 中间 <recap>\n新回顾\n</recap> <handoff>\n交接内容\n</handoff> 尾部'
    expect(parseSummaryBlocks(text)).toEqual({ recap: '新回顾', handoff: '交接内容' })
  })

  it('fails on a missing or empty handoff block', () => {
    expect(parseSummaryBlocks('<recap>回顾</recap>')).toBeUndefined()
    expect(parseSummaryBlocks('<recap>回顾</recap><handoff>   </handoff>')).toBeUndefined()
    expect(parseSummaryBlocks('no blocks')).toBeUndefined()
  })

  it('instruction text matches the specified verbatim form', () => {
    expect(BOT_SUMMARY_INSTRUCTION).toContain('请暂停当前工作，整理到目前为止的对话')
    expect(BOT_SUMMARY_INSTRUCTION).toContain('<recap>')
    expect(BOT_SUMMARY_INSTRUCTION).toContain('<handoff>')
    expect(BOT_SUMMARY_INSTRUCTION).toContain('不要调用任何工具')
  })
})

describe('hasUnansweredToolCall', () => {
  it('returns false when no tool calls are pending', () => {
    expect(hasUnansweredToolCall([userMsg('hello')])).toBe(false)
    expect(hasUnansweredToolCall([userMsg('hi'), assistantToolCall('c1'), toolResult('c1')])).toBe(false)
  })

  it('returns true when any assistant tool call has no matching tool result', () => {
    expect(hasUnansweredToolCall([userMsg('hi'), assistantToolCall('c1')])).toBe(true)
    expect(hasUnansweredToolCall([
      userMsg('hi'),
      assistantToolCall('c1'),
      toolResult('c1'),
      assistantToolCall('c2'),
    ])).toBe(true)
  })
})

describe('fittedOutputCap', () => {
  it('preserves configured maxTokens when window headroom is ample', () => {
    expect(fittedOutputCap(8192, 200_000, 80_000)).toBe(8192)
  })

  it('shrinks maxTokens inside tight context windows with safety margin', () => {
    // room = 8000, margin = min(32768, 2000) = 2000 -> fitted = 6000
    expect(fittedOutputCap(16384, 128_000, 120_000)).toBe(6000)
    expect(fittedOutputCap(8192, 10_000, 10_500)).toBe(0)
  })
})

describe('summarizeSession with BlockAssembler', () => {
  it('assembles text-delta chunks and preserves full warm-KV-cache config parity', async () => {
    let captured: GenerateOptions<string> | undefined
    const tools: ToolSchema[] = [{ name: 'read', description: 'read file', parameters: { type: 'object' } }]
    const toolHistory: ToolHistory = { tools, updates: [] }
    const controller = new AbortController()
    const ctx = {
      llm: {
        resolveModelInfo: vi.fn(async () => ({
          provider: 'anthropic',
          id: 'claude-test',
          name: 'Claude Test',
          context: { contextWindow: 200_000 },
          reasoning: { efforts: [{ id: 'high' as ReasoningEffortId, name: 'High' }] },
        })),
        stream(options: GenerateOptions<string>) {
          captured = options
          return asyncChunks([
            { type: 'block-start', index: 0, blockType: 'text' },
            { type: 'text-delta', index: 0, text: '<recap>\n已完成第一章\n</recap>\n' },
            { type: 'text-delta', index: 0, text: '<handoff>\n继续写第二章\n</handoff>' },
            { type: 'finish', reason: { kind: 'stop' } },
          ])
        },
      },
    } as unknown as Context

    const session = fakeSession({
      config: {
        reasoningEffort: 'high' as ReasoningEffortId,
        temperature: 0.7,
        maxTokens: 4096,
        stop: ['</end>'],
      },
      tools,
      toolHistory,
    })

    const result = await summarizeSession(ctx, session, controller.signal)
    expect(result).toEqual({
      recap: '已完成第一章',
      handoff: '继续写第二章',
      provider: 'anthropic',
      model: 'claude-test',
    })
    expect(captured).toMatchObject({
      provider: 'anthropic',
      model: 'claude-test',
      reasoningEffort: 'high',
      temperature: 0.7,
      maxTokens: 4096,
      stop: ['</end>'],
      tools,
      toolHistory,
      sessionId: 'session-summary-1',
      purpose: 'compaction',
      signal: controller.signal,
    })
    expect(captured?.messages.at(-1)).toEqual({
      role: 'user',
      content: [{ type: 'text', text: BOT_SUMMARY_INSTRUCTION }],
    })
  })

  it('never leaks reasoning-delta into parsed text even if reasoning contains fake tags', async () => {
    const ctx = {
      llm: {
        stream: () => asyncChunks([
          { type: 'block-start', index: 0, blockType: 'reasoning' },
          { type: 'reasoning-delta', index: 0, text: '思考中 <recap>错误回顾</recap><handoff>错误交接</handoff>' },
          { type: 'block-start', index: 1, blockType: 'text' },
          { type: 'text-delta', index: 1, text: '<recap>真实回顾</recap><handoff>真实交接</handoff>' },
          { type: 'finish', reason: { kind: 'stop' } },
        ]),
      },
    } as unknown as Context

    const result = await summarizeSession(ctx, fakeSession())
    expect(result).toEqual({
      recap: '真实回顾',
      handoff: '真实交接',
      provider: 'anthropic',
      model: 'claude-test',
    })

    // Reasoning-only output must fail (not parse tags from reasoning)
    const reasoningOnlyCtx = {
      llm: {
        stream: () => asyncChunks([
          { type: 'block-start', index: 0, blockType: 'reasoning' },
          { type: 'reasoning-delta', index: 0, text: '<recap>思考</recap><handoff>思考交接</handoff>' },
          { type: 'finish', reason: { kind: 'stop' } },
        ]),
      },
    } as unknown as Context
    expect(await summarizeSession(reasoningOnlyCtx, fakeSession())).toBeUndefined()
  })

  it('rejects tool calls via block-start or tool-call-delta and closes the iterator', async () => {
    const returnedStart = vi.fn()
    const ctxStart = {
      llm: {
        stream: () => asyncChunks([
          { type: 'block-start', index: 0, blockType: 'text' },
          { type: 'text-delta', index: 0, text: '<recap>r</recap><handoff>h</handoff>' },
          { type: 'block-start', index: 1, blockType: 'tool-call' },
          { type: 'finish', reason: { kind: 'tool-calls' } },
        ], returnedStart),
      },
    } as unknown as Context
    expect(await summarizeSession(ctxStart, fakeSession())).toBeUndefined()
    expect(returnedStart).toHaveBeenCalledTimes(1)

    const returnedDelta = vi.fn()
    const ctxDelta = {
      llm: {
        stream: () => asyncChunks([
          { type: 'tool-call-delta', index: 0, id: 'call-1' as ToolCallId, name: 'read', argumentsDelta: '{}' },
          { type: 'finish', reason: { kind: 'tool-calls' } },
        ], returnedDelta),
      },
    } as unknown as Context
    expect(await summarizeSession(ctxDelta, fakeSession())).toBeUndefined()
    expect(returnedDelta).toHaveBeenCalledTimes(1)
  })

  it('fails closed on finish.reason.kind error or aborted', async () => {
    const errorCtx = {
      llm: {
        stream: () => asyncChunks([
          { type: 'text-delta', index: 0, text: '<recap>r</recap><handoff>h</handoff>' },
          { type: 'finish', reason: { kind: 'error', failure: { code: 'PROVIDER', message: 'boom' } } },
        ]),
      },
    } as unknown as Context
    expect(await summarizeSession(errorCtx, fakeSession())).toBeUndefined()

    const abortedCtx = {
      llm: {
        stream: () => asyncChunks([
          { type: 'text-delta', index: 0, text: '<recap>r</recap><handoff>h</handoff>' },
          { type: 'finish', reason: { kind: 'aborted', failure: { code: 'ABORTED', message: 'cancelled' } } },
        ]),
      },
    } as unknown as Context
    expect(await summarizeSession(abortedCtx, fakeSession())).toBeUndefined()
  })

  it('skips LLM call completely when messages contain an unanswered tool call', async () => {
    const stream = vi.fn()
    const ctx = { llm: { stream } } as unknown as Context
    const session = fakeSession({
      messages: [userMsg('查文件'), assistantToolCall('call-pending')],
    })
    expect(await summarizeSession(ctx, session)).toBeUndefined()
    expect(stream).not.toHaveBeenCalled()
  })

  it('fits maxTokens against contextPressure projectedTokens when context window is tight', async () => {
    let capturedMaxTokens: number | undefined
    const ctx = {
      sessionProjections: {
        getProjections: () => ({ values: { contextPressure: { projectedTokens: 120_000, contextWindow: 128_000 } } }),
      },
      llm: {
        resolveModelInfo: async () => ({
          provider: 'anthropic',
          id: 'claude-test',
          name: 'Claude Test',
          context: { contextWindow: 128_000 },
        }),
        stream(options: GenerateOptions<string>) {
          capturedMaxTokens = options.maxTokens
          return asyncChunks([
            { type: 'text-delta', index: 0, text: '<recap>r</recap><handoff>h</handoff>' },
            { type: 'finish', reason: { kind: 'stop' } },
          ])
        },
      },
    } as unknown as Context

    const session = fakeSession({ config: { maxTokens: 16384 }, contextWindow: 128_000 })
    const result = await summarizeSession(ctx, session)
    expect(result?.handoff).toBe('h')
    expect(capturedMaxTokens).toBeDefined()
    expect(capturedMaxTokens!).toBeLessThan(16384)
    expect(capturedMaxTokens!).toBeGreaterThan(256)
  })

  it('enforces the 256-token minimum headroom check and fits output cap even when config.maxTokens is omitted', async () => {
    const streamSpy = vi.fn()
    // 1. Nearly full context window with config.maxTokens omitted -> must skip LLM call
    const fullCtx = {
      sessionProjections: {
        getProjections: () => ({ values: { contextPressure: { projectedTokens: 127_800, contextWindow: 128_000 } } }),
      },
      llm: {
        resolveModelInfo: async () => ({
          provider: 'anthropic',
          id: 'claude-test',
          name: 'Claude Test',
          context: { contextWindow: 128_000 },
        }),
        stream: streamSpy,
      },
    } as unknown as Context
    const fullSession = fakeSession({ contextWindow: 128_000 })
    expect(await summarizeSession(fullCtx, fullSession)).toBeUndefined()
    expect(streamSpy).not.toHaveBeenCalled()

    // 2. config.maxTokens omitted, model has defaultMaxTokens=8192, tight window -> fits below 8192
    let capturedWithDefault: number | undefined
    const tightDefaultCtx = {
      sessionProjections: {
        getProjections: () => ({ values: { contextPressure: { projectedTokens: 124_000, contextWindow: 128_000 } } }),
      },
      llm: {
        resolveModelInfo: async () => ({
          provider: 'anthropic',
          id: 'claude-test',
          name: 'Claude Test',
          context: { contextWindow: 128_000 },
          defaultMaxTokens: 8192,
        }),
        stream(options: GenerateOptions<string>) {
          capturedWithDefault = options.maxTokens
          return asyncChunks([
            { type: 'text-delta', index: 0, text: '<recap>r</recap><handoff>h</handoff>' },
            { type: 'finish', reason: { kind: 'stop' } },
          ])
        },
      },
    } as unknown as Context
    const resDefault = await summarizeSession(tightDefaultCtx, fakeSession({ contextWindow: 128_000 }))
    expect(resDefault?.handoff).toBe('h')
    expect(capturedWithDefault).toBeDefined()
    expect(capturedWithDefault!).toBeLessThan(4000)
    expect(capturedWithDefault!).toBeGreaterThanOrEqual(256)

    // 3. Both config.maxTokens and defaultMaxTokens omitted, tight headroom -> caps to fitted headroom
    let capturedNoDefault: number | undefined
    const tightNoDefaultCtx = {
      sessionProjections: {
        getProjections: () => ({ values: { contextPressure: { projectedTokens: 124_000, contextWindow: 128_000 } } }),
      },
      llm: {
        stream(options: GenerateOptions<string>) {
          capturedNoDefault = options.maxTokens
          return asyncChunks([
            { type: 'text-delta', index: 0, text: '<recap>r</recap><handoff>h</handoff>' },
            { type: 'finish', reason: { kind: 'stop' } },
          ])
        },
      },
    } as unknown as Context
    const resNoDefault = await summarizeSession(tightNoDefaultCtx, fakeSession({ contextWindow: 128_000 }))
    expect(resNoDefault?.handoff).toBe('h')
    expect(capturedNoDefault).toBeDefined()
    expect(capturedNoDefault!).toBeLessThan(4000)
    expect(capturedNoDefault!).toBeGreaterThanOrEqual(256)
  })

  it('invokes beforeStream after resolveModelInfo and skips llm.stream when beforeStream returns false (#14)', async () => {
    const order: string[] = []
    const stream = vi.fn(() => {
      order.push('stream')
      return asyncChunks([
        { type: 'text-delta', index: 0, text: '<recap>r</recap><handoff>h</handoff>' },
        { type: 'finish', reason: { kind: 'stop' } },
      ])
    })
    const ctx = {
      llm: {
        resolveModelInfo: vi.fn(async () => {
          order.push('resolveModelInfo')
          return { provider: 'anthropic', id: 'claude-test', name: 'Claude Test', context: { contextWindow: 128_000 } }
        }),
        stream,
      },
    } as unknown as Context

    // Returning false blocks llm.stream
    const skipped = await summarizeSession(ctx, fakeSession(), undefined, {
      beforeStream: () => {
        order.push('beforeStream:false')
        return false
      },
    })
    expect(skipped).toBeUndefined()
    expect(stream).not.toHaveBeenCalled()
    expect(order).toEqual(['resolveModelInfo', 'beforeStream:false'])

    // Returning true proceeds to llm.stream
    order.length = 0
    const ok = await summarizeSession(ctx, fakeSession(), undefined, {
      beforeStream: async () => {
        order.push('beforeStream:true')
        return true
      },
    })
    expect(ok).toEqual({ recap: 'r', handoff: 'h', provider: 'anthropic', model: 'claude-test' })
    expect(stream).toHaveBeenCalledTimes(1)
    expect(order).toEqual(['resolveModelInfo', 'beforeStream:true', 'stream'])
  })
})
