import type { Context } from '@deepseek-ai/cordis'
import {
  BlockAssembler,
  type GenerateOptions,
  type LlmResolvedModelInfo,
  type Message,
  type ReasoningEffortId,
  type StreamChunk,
  type ToolHistory,
  type ToolSchema,
} from '@deepseek-ai/dsh-llm'
import type { Session } from '@deepseek-ai/dsh-session'
import { optionalService } from './prefs.ts'
import { estimateTokens } from './transcript.ts'

export const BOT_SUMMARY_INSTRUCTION = '请暂停当前工作，整理到目前为止的对话。不要调用任何工具，只输出下面两段：\n'
  + '<recap>\n用一到三句话记录本轮的进展、变更和待确认事项，供内部回顾。\n</recap>\n'
  + '<handoff>\n为下一段写作搭档整理可独立使用的交接。结合此前交接与本轮对话，保留仍有效的作品背景、当前目标和已定事项。照录作者的关键要求，以最新纠正为准，区分作者确认的决定与搭档的建议。列出已完成的修改、相关文件路径、未完成事项和下一步。简明扼要，避免复述正文全文。\n</handoff>'

export type BotSummaryResult = { recap: string; handoff: string; provider: string; model: string }
export type SummarizeSessionOptions = {
  /** Optional final gate invoked after `resolveModelInfo` and right before `llm.stream`. */
  beforeStream?: () => Promise<boolean> | boolean
}

const MARGIN_TOKENS = 32768
const MARGIN_ROOM_SHARE = 4
const MIN_SUMMARY_OUTPUT_TOKENS = 256
const INSTRUCTION_TOKENS = estimateTokens(BOT_SUMMARY_INSTRUCTION) + 8

type LlmHost = {
  stream(options: GenerateOptions<string>): AsyncIterable<StreamChunk>
  resolveModelInfo?(provider: string, model: string, signal?: AbortSignal): Promise<(LlmResolvedModelInfo & { maxOutputTokens?: number }) | undefined>
}

function positiveNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : undefined
}

type ProjectionRegistryHost = {
  getProjections?(session: Session, keys?: readonly string[]): {
    values?: {
      contextPressure?: { projectedTokens?: number; contextWindow?: number }
    }
  }
}

export function parseSummaryBlocks(text: string): { recap: string; handoff: string } | undefined {
  const recaps = [...text.matchAll(/<recap>([\s\S]*?)<\/recap>/g)]
  const handoffs = [...text.matchAll(/<handoff>([\s\S]*?)<\/handoff>/g)]
  const recap = recaps.at(-1)?.[1]?.trim() ?? ''
  const handoff = handoffs.at(-1)?.[1]?.trim() ?? ''
  if (!handoff) return undefined
  return { recap, handoff }
}

/**
 * Guard against appending a side-query user message while any prior assistant
 * tool-call lacks a matching tool result message.
 */
export function hasUnansweredToolCall(messages: readonly Message[]): boolean {
  const pending = new Set<string>()
  for (const message of messages) {
    if (message.role === 'assistant' && Array.isArray(message.content)) {
      for (const block of message.content) {
        if (block?.type === 'tool-call' && typeof block.id === 'string') pending.add(block.id)
      }
    } else if (message.role === 'tool' && typeof (message as { toolCallId?: unknown }).toolCallId === 'string') {
      pending.delete((message as { toolCallId: string }).toolCallId)
    }
  }
  return pending.size > 0
}

/**
 * Fit the summary output cap inside the model's remaining context window
 * (matching `dsh-compaction-basic`'s safety margin).
 */
export function fittedOutputCap(maxTokens: number, contextWindow: number, inputTokens: number): number {
  const room = contextWindow - inputTokens
  if (room <= 0) return 0
  return Math.min(maxTokens, Math.floor(room - Math.min(MARGIN_TOKENS, room / MARGIN_ROOM_SHARE)))
}

function estimateDerivedInputTokens(messages: readonly Message[], tools?: readonly ToolSchema[]): number {
  let tokens = 0
  for (const message of messages) {
    tokens += 4
    if (!Array.isArray(message.content)) continue
    for (const block of message.content) {
      if (!block || typeof block !== 'object') continue
      if (block.type === 'text' || block.type === 'reasoning') {
        tokens += estimateTokens(block.text) + 4
      } else if (block.type === 'tool-call') {
        tokens += estimateTokens(block.name) + estimateTokens(block.arguments) + 4
      } else {
        tokens += Math.ceil(JSON.stringify(block).length / 4) + 4
      }
    }
  }
  if (tools && tools.length > 0) {
    tokens += Math.ceil(JSON.stringify(tools).length / 4) + 4
  }
  return tokens
}

function estimatePrefixTokens(ctx: Context, session: Session, messages: readonly Message[], tools?: readonly ToolSchema[]): number {
  try {
    const projections = optionalService<ProjectionRegistryHost>(ctx, 'sessionProjections')
    const projected = projections?.getProjections?.(session, ['contextPressure'])?.values?.contextPressure?.projectedTokens
    if (typeof projected === 'number' && Number.isFinite(projected) && projected > 0) {
      return projected
    }
  } catch { /* fall back to message estimate */ }
  return estimateDerivedInputTokens(messages, tools)
}

/**
 * Same-prefix side request (matching `dsh-compaction-basic` and `dsh-session-manager`):
 * replay the session's exact `requestHeader().config`, `tools`, `deriveMessages()`,
 * and `toolHistory()` plus one user instruction, without appending to the session log.
 * Uses `BlockAssembler` so reasoning deltas never leak into parsed text, tool calls
 * abort cleanly, and error/aborted finishes fail closed.
 */
export async function summarizeSession(
  ctx: Context,
  session: Session,
  signal?: AbortSignal,
  summarizeOptions?: SummarizeSessionOptions,
): Promise<BotSummaryResult | undefined> {
  const llm = optionalService<LlmHost>(ctx, 'llm')
  if (!llm || typeof llm.stream !== 'function' || signal?.aborted) return undefined
  const header = session.requestHeader()
  const config = (header?.config ?? {}) as {
    provider?: string
    model?: string
    reasoningEffort?: ReasoningEffortId
    temperature?: number
    maxTokens?: number
    maxOutputTokens?: number
    stop?: readonly string[]
  }
  const provider = typeof config.provider === 'string' ? config.provider.trim() : ''
  const model = typeof config.model === 'string' ? config.model.trim() : ''
  if (!provider || !model || signal?.aborted) return undefined

  let messages: Message[]
  try {
    messages = session.deriveMessages()
  } catch {
    return undefined
  }
  if (!Array.isArray(messages) || messages.length === 0) return undefined
  if (hasUnansweredToolCall(messages)) return undefined

  const info = typeof llm.resolveModelInfo === 'function'
    ? await llm.resolveModelInfo(provider, model, signal).catch(() => undefined)
    : undefined
  if (signal?.aborted) return undefined

  const routedEffort = config.reasoningEffort
  const reasoningEffort = routedEffort !== undefined && (
    info?.reasoning?.efforts === undefined
    || info.reasoning.efforts.some((effort) => effort.id === routedEffort)
  ) ? routedEffort : undefined

  const tools: readonly ToolSchema[] | undefined = header?.tools
  let requestContextWindow: number | undefined
  try {
    requestContextWindow = positiveNumber(session.requestContext?.()?.contextWindow)
  } catch {
    requestContextWindow = undefined
  }
  const contextWindow = requestContextWindow ?? positiveNumber(info?.context?.contextWindow)
  const configuredCap = positiveNumber(config.maxTokens) ?? positiveNumber(config.maxOutputTokens)
  const modelDefaultCap = positiveNumber(info?.maxOutputTokens) ?? positiveNumber(info?.defaultMaxTokens)
  let maxTokens = configuredCap
  if (contextWindow !== undefined) {
    const inputTokens = estimatePrefixTokens(ctx, session, messages, tools) + INSTRUCTION_TOKENS
    const targetCap = configuredCap ?? modelDefaultCap ?? contextWindow
    const fitted = fittedOutputCap(targetCap, contextWindow, inputTokens)
    if (fitted < MIN_SUMMARY_OUTPUT_TOKENS) return undefined
    if (configuredCap !== undefined || modelDefaultCap !== undefined || fitted < MARGIN_TOKENS) {
      maxTokens = fitted
    }
  }

  const toolHistory: ToolHistory | undefined = typeof session.toolHistory === 'function' ? session.toolHistory() : undefined
  const options: GenerateOptions<string> = {
    provider,
    model,
    ...(reasoningEffort !== undefined ? { reasoningEffort } : {}),
    ...(typeof config.temperature === 'number' ? { temperature: config.temperature } : {}),
    ...(maxTokens !== undefined ? { maxTokens } : {}),
    ...(Array.isArray(config.stop) && config.stop.length > 0 ? { stop: [...config.stop] } : {}),
    messages: [...messages, { role: 'user', content: [{ type: 'text', text: BOT_SUMMARY_INSTRUCTION }] }],
    ...(tools !== undefined ? { tools: [...tools] } : {}),
    ...(toolHistory !== undefined ? { toolHistory } : {}),
    sessionId: session.id,
    purpose: 'compaction',
    ...(signal !== undefined ? { signal } : {}),
  }

  if (signal?.aborted) return undefined
  if (summarizeOptions?.beforeStream && !(await summarizeOptions.beforeStream())) return undefined
  if (signal?.aborted) return undefined

  try {
    const assembler = new BlockAssembler()
    const stream = llm.stream(options)
    const iterator = stream[Symbol.asyncIterator]()
    let sawToolCall = false
    try {
      while (!signal?.aborted) {
        const next = await iterator.next()
        if (next.done) break
        const chunk = next.value
        if (
          chunk.type === 'tool-call-delta'
          || (chunk.type === 'block-start' && chunk.blockType === 'tool-call')
          || (chunk.type === 'block-end' && chunk.block.type === 'tool-call')
        ) {
          sawToolCall = true
          break
        }
        assembler.push(chunk)
      }
    } finally {
      await iterator.return?.()
    }
    if (signal?.aborted || sawToolCall) return undefined
    const finish = assembler.finish
    if (finish.kind === 'error' || finish.kind === 'aborted' || finish.kind === 'tool-calls') return undefined
    if (finish.kind !== 'stop' && finish.kind !== 'max-tokens') return undefined
    const blocks = assembler.blocks()
    if (blocks.some((block) => block.type === 'tool-call')) return undefined
    const text = blocks
      .filter((block): block is { type: 'text'; text: string } => block.type === 'text')
      .map((block) => block.text)
      .join('')
    const parsed = parseSummaryBlocks(text)
    if (!parsed) return undefined
    return { ...parsed, provider, model }
  } catch {
    return undefined
  }
}
