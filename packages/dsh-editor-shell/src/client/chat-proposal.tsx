import {
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react'
import type { AuthorProposal } from '../adapter.ts'
import { WORKBENCH_RPC_CHANNEL } from 'dsh-editor-workbench/contracts'
import { t } from '../i18n/index.ts'
import {
  errorMessage,
  isStaleFailure,
  partialApplyDetails,
  safeRpcCall,
  type RpcResult,
  type ShellContext,
} from './shared.ts'
import {
  buildExpectedVersions,
  proposalFingerprint,
  unwrapWorkbenchPrepared,
  type ProposalApplyResult,
  type ProposalFileApplyResult,
  type ProposalPrepared,
  type WorkbenchPrepareResponse,
} from '../model/chat-proposal.ts'
import { ProposalDiffView } from './proposal-diff-view.tsx'
import { DeepViewCard, DeepViewRoot } from './deep-view/host.tsx'
import {
  PROPOSAL_ACTION,
  legacyProposalView,
  proposalView,
  type ProposalCardState,
} from './deep-view/views.ts'

type ProposalCardStatus = ProposalCardState

export function ProposalCard(props: {
  ctx: ShellContext
  sessionId: string
  proposal: AuthorProposal
  receiptId?: string
  onApplied(path: string): void
}) {
  const [prepared, setPrepared] = useState<ProposalPrepared | null>(null)
  const [appliedVersion, setAppliedVersion] = useState('')
  const [undoText, setUndoText] = useState('')
  const [state, setCardState] = useState<ProposalCardStatus>('checking')
  /* 批量应用跑完一条立刻读 status()，不能等 React 下一帧渲染：
     状态提交同步写 ref，组件内所有 setState 都走这个包装。 */
  const statusRef = useRef(state)
  const setState = (next: ProposalCardStatus) => { statusRef.current = next; setCardState(next) }
  /* 可恢复失败（传输中断、一般核对/应用失败、部分写入后的谨慎回读）允许重新核对，不需要新的模型请求；
     stale（含章纲/章末小结 sourceVersion 过期）必须重新生成提案，不提供重新核对。 */
  const [canRecheck, setCanRecheck] = useState(false)
  const [note, setNote] = useState(t('chat.checkingFiles'))
  const requestGeneration = useRef(0)

  /* edit 留在 /manuscript；create、章纲/章末小结与 split/merge/renames 一起走 workbench 通道。 */
  const isWorkbenchProposal = props.proposal.kind !== 'edit'

  const check = async () => {
    const generation = ++requestGeneration.current
    setAppliedVersion('')
    setUndoText('')
    setPrepared(null)
    setCanRecheck(false)
    setState('checking'); setNote(t('chat.checkingFiles'))
    /* workbench 通道的 prepare 传嵌套 proposal，响应按 kind 包裹；edit 仍走 /manuscript 平铺字段。 */
    const channel = isWorkbenchProposal ? WORKBENCH_RPC_CHANNEL : '/manuscript'
    let raw: unknown
    try {
      if (!isWorkbenchProposal && props.receiptId) {
        const saved = await props.ctx.connection.rpc.call('/manuscript', 'proposal.receipt', {
          sessionId: props.sessionId, ...props.proposal, receiptId: props.receiptId,
        }) as RpcResult<{ receipt: { state: 'applied' | 'undone'; path: string; version: string } | null }>
        if (requestGeneration.current !== generation) return
        if (!saved.ok) { setState('expired'); setCanRecheck(true); setNote(t('chat.checkFailed')); return }
        if (saved.value.receipt) {
          const current = await props.ctx.connection.rpc.call('/manuscript', 'file.read', {
            sessionId: props.sessionId, path: saved.value.receipt.path,
          }) as RpcResult<{ version: string }>
          if (requestGeneration.current !== generation) return
          if (!current.ok) { setState('expired'); setCanRecheck(true); setNote(errorMessage(current)); return }
          if (current.value.version !== saved.value.receipt.version) {
            setState('expired'); setNote(t('chat.receiptChanged'))
            return
          }
          setState(saved.value.receipt.state)
          setNote(t(saved.value.receipt.state === 'applied' ? 'chat.applied' : 'chat.undone'))
          return
        }
      }
      raw = isWorkbenchProposal
        ? await props.ctx.connection.rpc.call(channel, 'proposal.prepare', {
          sessionId: props.sessionId,
          proposal: props.proposal,
        })
        : await props.ctx.connection.rpc.call(channel, 'proposal.prepare', {
          sessionId: props.sessionId,
          ...props.proposal,
        })
    } catch {
      if (requestGeneration.current !== generation) return
      setState('expired'); setCanRecheck(true); setNote(t('chat.checkFailed'))
      return
    }
    if (requestGeneration.current !== generation) return
    const result = raw as RpcResult<ProposalPrepared | WorkbenchPrepareResponse>
    if (!result.ok) {
      /* stale：文件/版本已变化（章纲与章末小结即 sourceVersion 过期），要求重新生成而不是反复核对。 */
      const stale = isStaleFailure(result)
      setState('expired'); setCanRecheck(!stale)
      /* 非 stale 的失败给出可操作原因（details.reason：目录缺失/权限/重名等）。 */
      setNote(stale ? t('chat.filesChangedNoWrite') : errorMessage(result))
      return
    }
    const value = isWorkbenchProposal
      ? unwrapWorkbenchPrepared(props.proposal, result.value)
      : result.value as ProposalPrepared
    if (!value) { setState('expired'); setCanRecheck(true); setNote(t('chat.checkFailed')); return }
    setPrepared(value); setState('ready'); setNote(t('chat.safeToApply'))
  }

  /* 指纹含 V2 生成基线与有序依据条目；变更会重跑 prepare。 */
  /* 绝不把当前 file.read 写回目标生成基线。 */
  const fingerprint = useMemo(() => proposalFingerprint(props.proposal), [props.proposal])

  useEffect(() => {
    void check()
    return () => { requestGeneration.current += 1 }
  }, [props.sessionId, props.receiptId, fingerprint])

  const apply = async () => {
    if (!prepared) return
    const generation = ++requestGeneration.current
    setState('applying'); setNote(t('chat.applying'))
    /* 运输层异常也必须落地到终态，否则会永远卡在 applying。 */
    try {
      let beforeApplyText = ''
      /* edit 路径在应用前再读一次文件,把"撤回到原内容"所需的快照存起来;其它 kind 没有撤销按钮。 */
      if (props.proposal.kind === 'edit' && prepared.kind === 'edit') {
        const read = await props.ctx.connection.rpc.call('/manuscript', 'file.read', {
          sessionId: props.sessionId,
          path: props.proposal.path,
        }) as RpcResult<{ text: string; version: string }>
        if (requestGeneration.current !== generation) return
        if (!read.ok || read.value.version !== prepared.version) {
          setState('expired'); setCanRecheck(false); setNote(t('chat.filesChangedNoWrite'))
          return
        }
        beforeApplyText = read.value.text
      }
      /* edit 走 /manuscript 的 proposal.apply,带 expectedVersion;create/章纲/章末小结与 split/merge/renames 走 workbench,带 expectedVersions。 */
      let result: RpcResult<ProposalApplyResult>
      if (props.proposal.kind === 'edit') {
        const expectedVersion = prepared.kind === 'edit' ? prepared.version : ''
        result = await props.ctx.connection.rpc.call('/manuscript', 'proposal.apply', {
          sessionId: props.sessionId,
          ...props.proposal,
          expectedVersion,
          ...(props.receiptId ? { receiptId: props.receiptId } : {}),
        }) as RpcResult<ProposalApplyResult>
      } else {
        const expectedVersions = buildExpectedVersions(props.proposal, prepared) ?? {}
        result = await props.ctx.connection.rpc.call(WORKBENCH_RPC_CHANNEL, 'proposal.apply', {
          sessionId: props.sessionId,
          proposal: props.proposal,
          expectedVersions,
        }) as RpcResult<ProposalApplyResult>
      }
      if (requestGeneration.current !== generation) return
      if (!result.ok) {
        /* Host 用 details.partial 报告"写了一半"：刷新已变路径、展示备份位置，
           并停在 expired——既不伪装成功，也不自动重试；只允许用户手动重新核对（谨慎回读）。 */
        const partial = partialApplyDetails(result)
        if (partial) {
          setState('expired'); setCanRecheck(true)
          const wrote = partial.appliedPaths.length ? t('chat.partialPaths', { paths: partial.appliedPaths.join('、') }) : t('chat.partialTouched')
          const backup = partial.recoveryPath ? t('chat.partialBackup', { path: partial.recoveryPath }) : ''
          const snapshot = partial.safetySnapshotId ? t('chat.partialSnapshot', { id: partial.safetySnapshotId }) : ''
          setNote(t('chat.applyPartial', { wrote, backup, snapshot }))
          for (const appliedPath of partial.appliedPaths) props.onApplied(appliedPath)
          return
        }
        /* stale（含章纲/章末小结 sourceVersion 过期）：提案必须重新生成，前端绝不改写 sourceVersion 蒙混重试。
           其它失败用 details.reason 的可操作消息（目录缺失/权限/重名等）；普通 edit/create 失败后仍可重新核对现状。 */
        const stale = isStaleFailure(result)
        setState('expired'); setCanRecheck(!stale)
        setNote(stale ? t('chat.filesChangedNoWrite') : errorMessage(result))
        return
      }
      /* /manuscript 的 edit 与 workbench 的 create/章纲/章末小结都回单文件回执 {path, version, operation}。 */
      if (props.proposal.kind === 'edit' || props.proposal.kind === 'create' || props.proposal.kind === 'chapter_plan' || props.proposal.kind === 'chapter_summary') {
        const applyValue = result.value as ProposalFileApplyResult
        if (props.proposal.kind === 'edit') {
          setAppliedVersion(applyValue.version)
          setUndoText(beforeApplyText)
        }
        setState('applied'); setNote(t('chat.applied'))
        props.onApplied(applyValue.path)
        return
      }
      const applyValue = result.value as Extract<ProposalApplyResult, { applied: string[] }>
      const applied = applyValue.applied
      if (props.proposal.kind === 'split') {
        setState('applied'); setNote(t('chat.splitApplied'))
      } else if (props.proposal.kind === 'merge') {
        setState('applied'); setNote(t('chat.mergeApplied'))
      } else {
        const failed = applyValue.failed
        const ok = applied.length
        const total = props.proposal.renames.length
        const tail = failed ? t('chat.renameFailedItem', { from: failed.from, reason: failed.reason }) : ''
        setState('applied'); setNote(ok === total ? t('chat.renamedOk', { ok }) : t('chat.renamedPartial', { ok, total, tail }))
      }
      /* 通知树刷新:按 applied 顺序逐个回调,让 onApplied 自然处理导航与展开。 */
      for (const path of applied) props.onApplied(path)
    } catch {
      if (requestGeneration.current !== generation) return
      setState('expired'); setCanRecheck(true)
      setNote(t('chat.applyFailed'))
    }
  }

  const undo = async () => {
    if (props.proposal.kind !== 'edit' || !appliedVersion || !undoText) return
    const generation = ++requestGeneration.current
    setState('undoing'); setNote(t('chat.undoing'))
    try {
      const result = await props.ctx.connection.rpc.call('/manuscript', 'file.write', {
        sessionId: props.sessionId,
        path: props.proposal.path,
        text: undoText,
        version: appliedVersion,
        ...(props.receiptId ? { receiptId: props.receiptId, undoProposal: props.proposal } : {}),
      }) as RpcResult<{ version: string }>
      if (requestGeneration.current !== generation) return
      if (!result.ok) {
        setState('expired')
        setCanRecheck(false)
        const partial = partialApplyDetails(result)
        if (partial) {
          setNote(errorMessage(result))
          for (const path of partial.appliedPaths) props.onApplied(path)
        } else {
          setNote(isStaleFailure(result) ? t('chat.undoStale') : errorMessage(result))
        }
        return
      }
      setAppliedVersion(result.value.version)
      setState('undone'); setNote(t('chat.undone'))
      props.onApplied(props.proposal.path)
    } catch {
      if (requestGeneration.current !== generation) return
      setState('expired')
      setNote(t('chat.undoFailed'))
    }
  }

  const handleAction = (action: string) => {
    if (action === PROPOSAL_ACTION.apply) void apply()
    else if (action === PROPOSAL_ACTION.dismiss) { setState('ignored'); setNote(t('chat.ignoredNoChange')) }
    else if (action === PROPOSAL_ACTION.defer) { setState('deferred'); setNote(t('chat.deferred')) }
    else if (action === PROPOSAL_ACTION.recheck) void check()
    else if (action === PROPOSAL_ACTION.undo) void undo()
  }

  const settled = state === 'applied' || state === 'ignored' || state === 'deferred' || state === 'undone'
  const { title, view } = proposalView({
    proposal: props.proposal,
    prepared,
    state,
    note,
    canRecheck,
    canUndo: Boolean(appliedVersion),
    t,
  })
  const editPrepared = prepared?.kind === 'edit' ? prepared : null
  const busy = state === 'checking' || state === 'applying' || state === 'undoing'

  return (
    <article
      className={`proposal-card ${state}${settled ? ' proposal-card-settled' : ''} dsh-deep-view-card`}
      aria-label={t('chat.fileProposal')}>
      <DeepViewRoot>
        <DeepViewCard title={title} view={view} busy={busy} onSubmit={handleAction} />
      </DeepViewRoot>
      {!settled && props.proposal.kind === 'edit'
        ? <ProposalDiffView
          before={editPrepared?.before ?? props.proposal.oldText}
          after={editPrepared?.after ?? props.proposal.newText} />
        : null}
    </article>
  )
}

/** 旧版提案只读：按当时审批回执区分「已写入 / 已撤销 / 从未写入」，不能再应用。 */
export function LegacyProposalCard(props: {
  ctx: ShellContext
  sessionId: string
  proposal: AuthorProposal
  receiptId: string
}) {
  const [detail, setDetail] = useState(t('adapter.legacyProposal'))
  useEffect(() => {
    let live = true
    void (async () => {
      const result = await safeRpcCall<{ receipt: { state: 'applied' | 'undone' } | null }>(() => props.ctx.connection.rpc.call('/manuscript', 'proposal.receipt', {
        sessionId: props.sessionId,
        ...props.proposal,
        receiptId: props.receiptId,
      }))
      if (!live) return
      const state = result.ok ? result.value.receipt?.state : undefined
      setDetail(state === 'applied' ? t('adapter.legacyProposalApplied')
        : state === 'undone' ? t('adapter.legacyProposalUndone')
          : t('adapter.legacyProposal'))
    })()
    return () => { live = false }
  }, [props.sessionId, props.receiptId])
  return (
    <article className="proposal-card legacy dsh-deep-view-card" data-testid="dsh-chat-legacy-proposal" aria-label={t('adapter.legacyProposal')}>
      <DeepViewRoot>
        <DeepViewCard title={props.proposal.summary} view={legacyProposalView({ detail })} />
      </DeepViewRoot>
    </article>
  )
}
