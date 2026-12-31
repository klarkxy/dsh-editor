import type { ViewNode } from '@klarkxy/dsh-deep-view/contracts'

/*
 * 记忆更新卡的纯视图构建器：把记录状态翻译成 deep-view ViewNode。
 * 不读全局状态、不发 RPC；文案由调用方传入，动作 id 见下方常量表。
 */

export const MEMORY_ACTION = {
  confirm: 'memory:confirm',
  undo: 'memory:undo',
  back: 'memory:back',
} as const

export type MemoryViewStatus = 'pending' | 'applied' | 'stale' | 'failed' | 'undone'

export type MemoryEvidenceViewItem = {
  /** 文件路径或「来自对话」等来源标签。 */
  source: string
  quote: string
}

export type MemoryChangeViewInput = {
  summary: string
  path: string
  status: MemoryViewStatus
  /** 分类 · 确定性 · 创建时间等次要信息。 */
  meta: readonly string[]
  before: string | null
  after: string
  evidence: readonly MemoryEvidenceViewItem[]
  failedMessage: string
  note: string
  /** note 是动作失败/拒绝原因：用 assertive bad callout 即时播报，普通结果走 polite。 */
  noteFailed: boolean
  busy: '' | 'apply' | 'undo'
  canConfirm: boolean
  canUndo: boolean
  canBack: boolean
  labels: {
    status: string
    newContent: string
    before: string
    after: string
    evidence: string
    confirm: string
    applying: string
    undo: string
    undoing: string
    back: string
  }
}

function statusTone(status: MemoryViewStatus): 'neutral' | 'info' | 'warn' | 'bad' {
  if (status === 'failed') return 'bad'
  if (status === 'stale') return 'warn'
  if (status === 'pending') return 'info'
  return 'neutral'
}

function needsAttention(status: MemoryViewStatus): boolean {
  return status === 'pending' || status === 'failed' || status === 'stale'
}

/** deep-view disclosure 只在挂载时读 defaultOpen；聊天卡按状态换 key 重建，状态变化后重新折叠/展开。 */
export function memoryCardKey(status: MemoryViewStatus): MemoryViewStatus {
  return status
}

export function memoryChangeView(input: MemoryChangeViewInput): ViewNode {
  const { labels } = input
  const children: ViewNode[] = []
  if (input.meta.length) children.push({ type: 'text', tone: 'muted', text: input.meta.join(' · ') })
  if (input.before === null) {
    children.push({ type: 'code', code: input.after, title: labels.newContent, wrap: true, maxLines: 22 })
  } else {
    children.push({ type: 'code', code: input.before, title: labels.before, wrap: true, maxLines: 22 })
    children.push({ type: 'code', code: input.after, title: labels.after, wrap: true, maxLines: 22 })
  }
  if (input.evidence.length) {
    children.push({ type: 'text', tone: 'muted', text: labels.evidence })
    for (const item of input.evidence) {
      children.push({ type: 'text', tone: 'muted', text: `${item.source} ${item.quote}` })
    }
  }
  if (input.failedMessage) children.push({ type: 'callout', tone: 'bad', text: input.failedMessage, live: 'assertive' })
  if (input.note) {
    children.push(input.noteFailed
      ? { type: 'callout', tone: 'bad', text: input.note, live: 'assertive' }
      : { type: 'callout', tone: 'info', text: input.note, live: 'polite' })
  }
  const actions: ViewNode[] = []
  if (input.canConfirm) {
    const applying = input.busy === 'apply'
    actions.push({
      type: 'submit',
      id: MEMORY_ACTION.confirm,
      label: applying ? labels.applying : labels.confirm,
      tone: 'primary',
      busy: applying,
      disabled: Boolean(input.busy),
    })
  }
  if (input.canUndo) {
    const undoing = input.busy === 'undo'
    actions.push({
      type: 'submit',
      id: MEMORY_ACTION.undo,
      label: undoing ? labels.undoing : labels.undo,
      tone: 'neutral',
      busy: undoing,
      disabled: Boolean(input.busy),
    })
  }
  if (input.canBack) {
    actions.push({
      type: 'submit',
      id: MEMORY_ACTION.back,
      label: labels.back,
      tone: 'neutral',
      disabled: Boolean(input.busy),
    })
  }
  if (actions.length) children.push({ type: 'submit-row', children: actions })
  return {
    type: 'disclosure',
    summary: `${input.summary} · ${input.path} · ${labels.status}`,
    tone: statusTone(input.status),
    defaultOpen: needsAttention(input.status),
    children: [{ type: 'stack', children }],
  }
}
