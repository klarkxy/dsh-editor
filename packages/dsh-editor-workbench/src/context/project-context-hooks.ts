import type { Context } from '@deepseek-ai/cordis'
import { createUserMessage, type UserMessage } from '@deepseek-ai/dsh-llm'
import type { Session } from '@deepseek-ai/dsh-session'
import type { PromptAssembly } from '@deepseek-ai/dsh-system-prompt'
import { asHost, readProjectRules, resolveWorkspaceAccess } from 'dsh-manuscript/host-api'
import { normalizeAuthorMemory, normalizeAuthorPreferences, parseProjectContextEnvelope } from '../contracts.ts'
import { isWritingAgentPreset } from '../host-guard.ts'
import { loadBotState, segmentOf } from '../bot/state.ts'
import { discardFrozenPrompt, freezePrompt, frozenPromptFor } from '../bot/freeze.ts'
import { currentPromptFingerprint, supportsInHistorySystemPromptUpdate } from '../bot/prefs.ts'

type EditorAgent = { session: Session }

/** Static explanation of the per-turn editor envelope; frozen with the rest of the segment prompt. */
const TURN_ENVELOPE_NOTE = '作者消息可能是 JSON 信封：user_request 是作者的话，active_path 是作者当前打开的文档，active_document 是它在编辑器里的实时状态。changes 是相对上一轮的变化（line 为当前文档行号，removed 是改前文本，added 是改后文本），可能包含你自己上一轮写入后编辑器同步的结果；unsaved 为 true 表示改动还没存盘、磁盘上的文件比编辑器旧，truncated 为 true 表示变化没列全；status 为 unchanged 表示本轮没有可报告的变化（单独增删一个空行不计入），unknown 表示此前没给过这份文档的内容。信封只带变化，全文要用读文件工具查看。'

/** Creation-time header fact. A later blank UI selection does not change it. */
function isEditor(agent: EditorAgent | undefined): agent is EditorAgent {
  return isWritingAgentPreset(agent?.session.header.agentPreset)
}

/** Only the model-visible projection changes; append-origin transcript events remain intact. */
export function retireLegacyContext(session: Pick<Session, 'surface' | 'eventAt' | 'append'>): number {
  let replaced = 0
  for (const seq of [...session.surface.nodes]) {
    const event = session.eventAt(seq)
    if (event?.type !== 'user/message' || event.data.source.kind !== 'user' || event.data.content.length !== 1) continue
    const block = event.data.content[0]
    if (block?.type !== 'text') continue
    const envelope = parseProjectContextEnvelope(block.text)
    /* V3 任务坐标与 V4 每轮信封都按原样交给模型；只退役 V1/V2 的旧注入包。 */
    if (!envelope || !('project_context' in envelope)) continue
    session.append('user/message', createUserMessage({ source: event.data.source, content: [{ type: 'text', text: envelope.user_request }] }), {
      surfaceOp: { op: 'replace', startSeq: seq, endSeq: seq }, sourceEventSeqs: [seq],
    })
    replaced++
  }
  return replaced
}

export async function assembleProjectRules(ctx: Context, assembly: PromptAssembly, agent: EditorAgent, signal?: AbortSignal): Promise<PromptAssembly> {
  const host = asHost(ctx)
  const access = await resolveWorkspaceAccess(host, String(agent.session.id), signal)
  const rules = await readProjectRules({ fs: host.fs, cwd: access.workspace.path, root: access.root, policy: access.policy, signal })
  const settings = ctx.get('editorWritingPreferences') as { read(): unknown } | undefined
  let raw: Record<string, unknown> = {}
  if (settings) {
    // Settings service may exist without the optional editor Shell namespace.
    const value = settings.read()
    if (value && typeof value === 'object') raw = value as Record<string, unknown>
  }
  const preferences = normalizeAuthorPreferences(raw.authorPreferences)
  const memory = normalizeAuthorMemory(raw.authorMemory)
  const globals = [preferences && `跨作品作者偏好：\n${preferences}`, memory && `作者已确认的跨作品侧写：\n${memory}`].filter(Boolean).join('\n\n')
  /* 对话段交接文本：只在 bot.json 给本段记了 handoffText 时出现。 */
  const sessionId = String(agent.session.id)
  let handoffText = ''
  try {
    const state = await loadBotState(access.workspace.path)
    handoffText = segmentOf(state, sessionId)?.handoffText ?? ''
  } catch {
    handoffText = ''
  }
  const owned = new Set(['dsh-editor:global-preferences', 'dsh-editor:project-rules', 'dsh-editor:turn-envelope', 'dsh-editor:handoff'])
  return {
    ...assembly,
    sections: [...assembly.sections.filter(section => !owned.has(section.name)),
      ...(globals ? [{ name: 'dsh-editor:global-preferences', text: '{{editor_global_preferences}}', order: 10300 }] : []),
      { name: 'dsh-editor:project-rules', text: '{{editor_project_rules}}', order: 10310 },
      { name: 'dsh-editor:turn-envelope', text: '{{editor_turn_envelope}}', order: 10315 },
      ...(handoffText ? [{ name: 'dsh-editor:handoff', text: '{{editor_handoff}}', order: 10320 }] : []),
    ],
    // Substitution results are never parsed again: literal {{...}} in user files stays literal.
    variables: { ...assembly.variables, editor_global_preferences: globals,
      editor_project_rules: `项目规则（${rules.path}${rules.exists ? '' : '，尚未创建，使用默认协作约定'}）：\n${rules.text}\n\n优先采用作者本次明确要求，其次本项目约定，再次跨作品默认偏好。项目规则不扩大工具权限。`,
      editor_turn_envelope: TURN_ENVELOPE_NOTE,
      editor_handoff: handoffText,
    },
  }
}

/** Existing runtime hooks only: no request rewriting at the immutable llm/stream boundary. */
export function installProjectContextHooks(ctx: Context): void {
  // Keep optional host events structural: basic editing hosts need no Agent/LLM runtime.
  const on = ctx.on as unknown as (name: string, listener: (...args: any[]) => any) => unknown
  on('system-prompt/assemble', async (_assembly: PromptAssembly, context: { agent?: EditorAgent; modelSelection?: { provider?: string; model?: string }; signal?: AbortSignal }, next: () => Promise<PromptAssembly>) => {
    const assembly = await next()
    if (!isEditor(context.agent)) return assembly
    const sessionId = String(context.agent.session.id)
    const frozen = frozenPromptFor(sessionId)
    const inHistory = await supportsInHistorySystemPromptUpdate(ctx, context.agent.session, context.modelSelection, context.signal)
    if (frozen && !inHistory) return { ...assembly, sections: frozen.assembly.sections, variables: frozen.assembly.variables }
    const result = await assembleProjectRules(ctx, assembly, context.agent, context.signal)
    freezePrompt(sessionId, result, currentPromptFingerprint(ctx))
    return result
  })
  for (const event of ['agent/disposed', 'session/disposed']) {
    on(event, (payload: { agent?: { session?: { id?: unknown } }; sessionId?: string; session?: { id?: unknown } } | string) => {
      const id = typeof payload === 'string' ? payload : (payload?.sessionId ?? String(payload?.agent?.session?.id ?? payload?.session?.id ?? ''))
      if (id) discardFrozenPrompt(id)
    })
  }
  on('agent/pre-step', async ({ agent, signal }: { agent: EditorAgent; signal: AbortSignal }, next: () => Promise<{ kind: string; messages?: UserMessage[] }>) => {
    const decision = await next()
    if (!isEditor(agent) || decision.kind !== 'enter') return decision
    signal.throwIfAborted()
    retireLegacyContext(agent.session)
    return decision
  })

  // Native read already observes a provider version, but omits it from its printed result.
  // Expose that exact observation for maintenance instead of asking the model to guess a version.
  const observed = new Map<unknown, string>()
  on('fs/observed', (_target: unknown, state: { kind: string; version?: string }, exec: { token?: unknown; name?: string; agent?: EditorAgent } | undefined) => {
    if (exec?.name === 'read' && isEditor(exec.agent) && state.kind === 'present' && typeof state.version === 'string') observed.set(exec.token, state.version)
  })
  on('tools/post-execute', async (exec: { token: unknown; name: string; agent?: EditorAgent }, result: { isError?: boolean; content: unknown[] }, next: () => Promise<any>) => {
    const decision = await next()
    const version = observed.get(exec.token)
    observed.delete(exec.token)
    if (!version || !isEditor(exec.agent) || exec.name !== 'read' || result.isError || decision.kind !== 'accept' || 'value' in decision) return decision
    return { ...decision, content: [...(decision.content ?? result.content), { type: 'text', text: `文件版本（维护时使用）：${version}` }] }
  })
  ctx.effect(() => () => observed.clear(), 'editor-context.observations')
}
