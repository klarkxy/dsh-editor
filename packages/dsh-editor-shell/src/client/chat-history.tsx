import { Component, Fragment, useEffect, useRef, useState, type KeyboardEvent, type MutableRefObject, type ReactNode, type RefObject } from 'react'
import { Box, Button, Flex, isImeEvent, Notice, ScrollArea, Text, TextArea } from '../ui/index.ts'
import { resumeQueue, runningCallRow, toolCallObject, toolRunningKey, turnFailureCopy, updateQueue, type PendingInteraction, type partialView } from '../adapter.ts'
import type { ChatTranscript, EditorSessionReference, QueueAction, SessionFace, SessionId, SessionLifecycle } from '../dsh-compat.ts'
import type { DurableQueueItem } from '../model/submission-policy.ts'
import { rewriteAuthorRequest } from '../model/turn-context.ts'
import type { ProjectContextReceiptBundle } from 'dsh-editor-workbench/contracts'
import type { ShellMessageCardContext, ShellMessageCardRegistry } from '../seats.ts'
import { t, type Locale } from '../i18n/index.ts'
import type { ShellContext } from './shared.ts'
import { Markdown } from './markdown.tsx'
import { ActivityDots, SuccessMark } from './ui/index.ts'
import { PluginChatEvents } from './plugin-surfaces.tsx'
import type { SettingsRenderSlot } from './settings-plugins.tsx'
import {
  ChatEntry, ChatProcessBlock, ChatProcessStack, ChatRowView, ChatStepFromRow, ChatStepItem,
  PendingCard, ProjectContextReceiptView, UserBubbleText,
} from './chat-cards.tsx'
import { ChatSecretText } from './chat-secret-text.tsx'
import { scanSecretSegments } from '../model/secret-mask.ts'
import { clusterChatRows, processDetailRows } from '../model/chat-cards.ts'


import type { ChatOutgoing } from '../model/chat-history.ts'

type ChatHistoryProps = {
  ctx: ShellContext
  session: SessionFace
  locale: Locale
  hidden: boolean
  renderSlot?: SettingsRenderSlot
  /** Retained session reference for session-scoped slots (fence layers). */
  sessionRef?: EditorSessionReference | null
  snapshot: SessionLifecycle & { hasMore?: boolean; loadingOlder?: boolean }
  historyRef: RefObject<HTMLDivElement>
  bottomPinnedRef: MutableRefObject<boolean>
  historyBlocks: ReturnType<typeof clusterChatRows>
  messageCards?: ShellMessageCardRegistry
  messageCardTick: number
  messageCardContext: ShellMessageCardContext
  handleApplied(path: string): void
  isNewMessage(id: string): boolean
  partial: ReturnType<typeof partialView>
  hasPartial: boolean
  visibleCalls: NonNullable<ChatTranscript['runningCalls']>
  queuedSubmissions: SessionLifecycle['pendingSubmissions']
  durableQueued?: readonly DurableQueueItem[]
  durableSteering?: readonly DurableQueueItem[]
  pendingItems: PendingInteraction[]
  outgoing: ChatOutgoing | null
  outgoingIsCanonical: boolean
  hasTurnError: boolean
  /** Map from row id to `data-turn-seq` anchor value. */
  turnSeqByRowId?: ReadonlyMap<string, number>
  /** §5 空状态（三条起步建议），由 Chat 在确认为空时传入。 */
  empty?: ReactNode
  stitched?: ReactNode
  firstRowKey?: string
  onHistoryScroll?(): void
  retryHistory?(): void
}

// Measure immediately before React mutates the list. A pending read may span
// additional scrolling and live replies, so a request-time height delta is stale.
export class HistoryAnchor extends Component<Pick<ChatHistoryProps, 'historyRef' | 'bottomPinnedRef' | 'firstRowKey'> & { children: ReactNode }> {
  getSnapshotBeforeUpdate(previous: HistoryAnchor['props']) {
    const el = this.props.historyRef.current
    if (!el || this.props.bottomPinnedRef.current || previous.firstRowKey === this.props.firstRowKey) return null
    const first = el.firstElementChild?.firstElementChild
    if (!first) return null
    // The first process group may merge with older steps. Its neighbour remains keyed.
    const anchor = first.nextElementSibling ?? first
    return { anchor, top: anchor.getBoundingClientRect().top - el.getBoundingClientRect().top }
  }

  componentDidUpdate(_previous: HistoryAnchor['props'], _state: unknown, snapshot: ReturnType<HistoryAnchor['getSnapshotBeforeUpdate']>) {
    const el = this.props.historyRef.current
    if (!el || !snapshot || !el.contains(snapshot.anchor)) return
    el.scrollTop += snapshot.anchor.getBoundingClientRect().top - el.getBoundingClientRect().top - snapshot.top
  }

  render() { return this.props.children }
}

function hasDetectedSecret(text: string): boolean {
  return scanSecretSegments(text).some((segment) => segment.kind === 'secret')
}

export function ChatQueueSection({
  ctx,
  sessionId,
  running,
  durableQueued,
  durableSteering,
  isNewMessage,
}: {
  ctx: ShellContext
  sessionId: SessionId
  running: boolean
  durableQueued: readonly DurableQueueItem[]
  durableSteering: readonly DurableQueueItem[]
  isNewMessage(id: string): boolean
}) {
  const [editing, setEditing] = useState<{ id: string; text: string } | null>(null)
  const [confirmRevealId, setConfirmRevealId] = useState<string | null>(null)
  const [busyId, setBusyId] = useState<string | null>(null)
  const [resuming, setResuming] = useState(false)
  const [queueError, setQueueError] = useState('')
  const requestGenRef = useRef(0)
  const sessionRemote = ctx.remote?.session
  const canUpdateQueue = typeof sessionRemote?.updateQueue === 'function'
  const canResumeQueue = typeof sessionRemote?.resumeQueue === 'function'

  useEffect(() => {
    requestGenRef.current += 1
    setEditing(null)
    setConfirmRevealId(null)
    setBusyId(null)
    setResuming(false)
    setQueueError('')
  }, [sessionId])

  useEffect(() => {
    if (editing && busyId !== editing.id && !durableQueued.some((item) => item.id === editing.id)) {
      setEditing(null)
    }
    if (confirmRevealId && !durableQueued.some((item) => item.id === confirmRevealId)) {
      setConfirmRevealId(null)
    }
  }, [durableQueued, editing, confirmRevealId, busyId])

  const startEdit = (item: DurableQueueItem) => {
    if (hasDetectedSecret(item.text)) {
      setConfirmRevealId(item.id)
      return
    }
    setConfirmRevealId(null)
    setEditing({ id: item.id, text: item.text })
  }

  const runUpdate = async (itemId: string, action: QueueAction, onSucceeded?: () => void) => {
    if (!sessionRemote || busyId !== null) return
    const ticket = requestGenRef.current
    setBusyId(itemId)
    setConfirmRevealId((current) => current === itemId ? null : current)
    setQueueError('')
    try {
      const result = await updateQueue(sessionRemote, sessionId, itemId, action)
      if (ticket !== requestGenRef.current) return
      if (!result.ok) {
        setQueueError(t('chat.queueActionFailed'))
        return
      }
      onSucceeded?.()
    } catch {
      if (ticket !== requestGenRef.current) return
      setQueueError(t('chat.queueActionFailed'))
    } finally {
      if (ticket === requestGenRef.current) {
        setBusyId((current) => current === itemId ? null : current)
      }
    }
  }

  const saveEdit = async () => {
    if (!editing) return
    const next = editing.text.trim()
    if (!next) return
    const item = durableQueued.find((entry) => entry.id === editing.id)
    await runUpdate(
      editing.id,
      { kind: 'edit', content: [{ type: 'text', text: rewriteAuthorRequest(item?.wire ?? item?.text ?? next, next) }] },
      () => setEditing(null),
    )
  }

  const handleResume = async () => {
    if (!sessionRemote || resuming || busyId !== null) return
    const ticket = requestGenRef.current
    setResuming(true)
    setQueueError('')
    try {
      const result = await resumeQueue(sessionRemote, sessionId)
      if (ticket !== requestGenRef.current) return
      if (!result.ok) setQueueError(t('chat.queueActionFailed'))
    } catch {
      if (ticket !== requestGenRef.current) return
      setQueueError(t('chat.queueActionFailed'))
    } finally {
      if (ticket === requestGenRef.current) setResuming(false)
    }
  }

  if (durableQueued.length === 0 && durableSteering.length === 0 && !queueError) return null

  return (
    <Fragment>
      {durableQueued.map((item) => {
        const isEditing = editing?.id === item.id
        const isConfirmingReveal = confirmRevealId === item.id
        return (
          <ChatEntry
            className="chat-row notice"
            key={`inbox-queue:${item.id}`}
            enter={isNewMessage(`inbox-queue:${item.id}`)}>
            {isEditing ? (
              <Flex direction="column" gap="2">
                <TextArea
                  minRows={2}
                  maxRows={6}
                  value={editing.text}
                  disabled={busyId !== null}
                  aria-label={t('chat.queueEdit')}
                  data-testid="dsh-chat-queue-input"
                  onChange={(value) => setEditing((current) => current ? { ...current, text: value } : null)}
                  onKeyDown={(event: KeyboardEvent<HTMLTextAreaElement>) => {
                    if (event.key === 'Escape') {
                      event.preventDefault()
                      setEditing(null)
                      return
                    }
                    if (
                      event.key === 'Enter'
                      && !event.shiftKey
                      && !event.repeat
                      && !isImeEvent({ isComposing: event.nativeEvent.isComposing, keyCode: event.nativeEvent.keyCode })
                    ) {
                      event.preventDefault()
                      void saveEdit()
                    }
                  }} />
                <Flex align="center" justify="end" gap="1" wrap="wrap">
                  <Button
                    type="button"
                    variant="secondary"
                    size="sm"
                    data-testid="dsh-chat-queue-save"
                    disabled={busyId !== null || !editing.text.trim()}
                    onClick={() => void saveEdit()}>
                    {t('chat.queueEditSave')}
                  </Button>
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    data-testid="dsh-chat-queue-cancel"
                    disabled={busyId !== null}
                    onClick={() => setEditing(null)}>
                    {t('common.cancel')}
                  </Button>
                </Flex>
              </Flex>
            ) : (
              <Fragment>
                <Text size="2" as="p">
                  <ChatSecretText text={item.text} />
                </Text>
                {isConfirmingReveal ? (
                  <Notice
                    tone="warning"
                    mt="2"
                    data-testid="dsh-chat-queue-secret-confirm"
                    title={t('chat.queueEditSecretWarning')}
                    action={<Flex align="center" gap="1" wrap="wrap">
                      <Button
                        type="button"
                        variant="secondary"
                        size="sm"
                        data-testid="dsh-chat-queue-secret-reveal"
                        disabled={busyId !== null}
                        onClick={() => {
                          setConfirmRevealId(null)
                          setEditing({ id: item.id, text: item.text })
                        }}>
                        {t('chat.queueEditSecretConfirm')}
                      </Button>
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        data-testid="dsh-chat-queue-secret-cancel"
                        disabled={busyId !== null}
                        onClick={() => setConfirmRevealId(null)}>
                        {t('common.cancel')}
                      </Button>
                    </Flex>} />
                ) : null}
                <Flex align="center" justify="between" gap="2" wrap="wrap" mt="1">
                  <Text size="1" color="gray">
                    {t('chat.queuePending')}
                  </Text>
                  {canUpdateQueue ? (
                    <Flex align="center" gap="1" wrap="wrap">
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        data-testid="dsh-chat-queue-edit"
                        disabled={busyId !== null || !item.editable}
                        onClick={() => startEdit(item)}>
                        {t('chat.queueEdit')}
                      </Button>
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        data-testid="dsh-chat-queue-steer"
                        disabled={busyId !== null || !running}
                        onClick={() => void runUpdate(item.id, { kind: 'steer' })}>
                        {t('chat.queueSteerNow')}
                      </Button>
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        data-testid="dsh-chat-queue-remove"
                        disabled={busyId !== null}
                        onClick={() => void runUpdate(item.id, { kind: 'remove' })}>
                        {t('chat.queueRemove')}
                      </Button>
                    </Flex>
                  ) : null}
                </Flex>
              </Fragment>
            )}
          </ChatEntry>
        )
      })}
      {!running && durableQueued.length > 0 && canResumeQueue ? (
        <Flex align="center" justify="end" gap="2">
          <Button
            type="button"
            variant="secondary"
            size="sm"
            data-testid="dsh-chat-queue-resume"
            disabled={resuming || busyId !== null}
            onClick={() => void handleResume()}>
            {t('chat.queueResume')}
          </Button>
        </Flex>
      ) : null}
      {durableSteering.map((item) => (
        <ChatEntry
          className="chat-row notice"
          key={`inbox-steer:${item.id}`}
          enter={isNewMessage(`inbox-steer:${item.id}`)}>
          <Text size="2" as="p">
            <ChatSecretText text={item.text} />
          </Text>
          <Text size="1" color="gray">
            {t('chat.steering')}
          </Text>
        </ChatEntry>
      ))}
      {queueError ? (
        <Notice
          tone="danger"
          title={queueError}
          onDismiss={() => setQueueError('')}
          dismissLabel={t('common.close')} />
      ) : null}
    </Fragment>
  )
}

/** Render the transcript without owning its subscription or scroll-follow lifetime. */
export function ChatHistory({
  ctx, session, locale, hidden, renderSlot, sessionRef, snapshot, historyRef, bottomPinnedRef, historyBlocks,
  messageCards, messageCardTick, messageCardContext, handleApplied, isNewMessage, partial,
  hasPartial, visibleCalls, queuedSubmissions, durableQueued, durableSteering, pendingItems, outgoing, outgoingIsCanonical,
  hasTurnError, turnSeqByRowId, empty, stitched, firstRowKey, onHistoryScroll, retryHistory,
}: ChatHistoryProps) {
  const liveOpen = snapshot.running
  const liveSteps = <Fragment>
    {visibleCalls.map((call) => {
      /* A registered card (deep-view ask_view/show_view) must mount while the call is
         still running: a blocking ask_view only resolves through its live card. */
      const card = messageCards?.get(call.name)
      if (card) {
        const row = runningCallRow(call)
        const rendered = card.render({
          result: undefined,
          context: messageCardContext,
          ...(row.callId !== undefined ? { callId: row.callId } : {}),
          ...(row.argsRaw !== undefined ? { argsRaw: row.argsRaw } : {}),
          pending: true,
        })
        if (rendered != null) return <Fragment key={`running:${call.callId}`}>{rendered}</Fragment>
      }
      return <ChatStepItem
        key={`running:${call.callId}`}
        className="tool"
        busy
        label={t(toolRunningKey(call.name))}
        preview={toolCallObject(call.name, call.argsRaw)} />
    })}
    {partial.thinking ? <ChatStepItem
      key="partial-thinking"
      className="thinking"
      expandable
      live
      busy
      label={t('chat.think')}>
      {partial.thinking}
    </ChatStepItem> : null}
  </Fragment>
  return (
    <Box className="chat-history" data-running={snapshot.running ? 'true' : 'false'} minWidth="0" minHeight="0" height="100%">
      <ScrollArea
        ref={historyRef}
        scrollbars="vertical"
        style={{ height: '100%' }}
        onScroll={(event: { currentTarget: HTMLDivElement }) => {
          const el = event.currentTarget
          bottomPinnedRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 48
          onHistoryScroll?.()
        }}>
        <HistoryAnchor historyRef={historyRef} bottomPinnedRef={bottomPinnedRef} firstRowKey={firstRowKey}>
        <Flex direction="column" gap="3" p="3" minWidth="0" width="100%" flexGrow="1">
          {retryHistory ? <Notice tone="danger" title={t('chat.botHistoryFailed')}
            action={<Button type="button" variant="secondary" size="sm" onClick={retryHistory}>{t('common.retry')}</Button>} /> : null}
          {stitched}
          {empty}
          {historyBlocks.map((block, index) => {
            if (block.kind === 'item') return (
              <ChatRowView
                key={block.row.id}
                row={block.row}
                ctx={ctx}
                sessionId={session.sessionId}
                locale={locale}
                cardTick={messageCardTick}
                enter={isNewMessage(block.row.id)}
                turnSeq={turnSeqByRowId?.get(block.row.id)}
                messageCards={messageCards}
                messageCardContext={messageCardContext}
                renderSlot={renderSlot}
                sessionRef={sessionRef}
                onApplied={handleApplied} />
            )
            const blockTurnSeq = block.rows
              .map((row) => turnSeqByRowId?.get(row.id))
              .find((value) => value !== undefined)
            const attachLive = liveOpen && index === historyBlocks.length - 1
            if (attachLive) return (
              <ChatProcessStack
                key={block.rows[0]!.id}
                data-turn-seq={blockTurnSeq}
                enter={block.rows.some((row) => isNewMessage(row.id)) || visibleCalls.some((call) => isNewMessage(`running:${call.callId}`)) || isNewMessage('partial-thinking')}>
                {processDetailRows(block.rows).map((row) => <ChatStepFromRow key={row.id} row={row} running />)}
                {liveSteps}
              </ChatProcessStack>
            )
            return (
              <ChatProcessBlock
                key={block.rows[0]!.id}
                rows={block.rows}
                data-turn-seq={blockTurnSeq}
                enter={block.rows.some((row) => isNewMessage(row.id))} />
            )
          })}
          {liveOpen && (visibleCalls.length > 0 || Boolean(partial.thinking)) && historyBlocks.at(-1)?.kind !== 'steps' ? <ChatProcessStack
            enter={visibleCalls.some((call) => isNewMessage(`running:${call.callId}`)) || isNewMessage('partial-thinking')}>
            {liveSteps}
          </ChatProcessStack> : null}
          {outgoing && !outgoingIsCanonical ? <ChatEntry
            className="chat-row user"
            key="local-outgoing"
            enter={isNewMessage('local-outgoing')}>
            <div className="dsh-partner__bubble">
              <UserBubbleText text={outgoing.text} />
              {outgoing.projectContextReceipt ? <ProjectContextReceiptView receipt={outgoing.projectContextReceipt} /> : null}
              <Text size="1" color="gray" mt="1" role={outgoing.state === 'failed' ? 'alert' : 'status'}>
                {outgoing.state === 'sending'
                  ? <Fragment>
                  <ActivityDots />
                  {t('chat.sending')}
                </Fragment>
                  : outgoing.state === 'accepted'
                    ? <Fragment>
                  <SuccessMark />
                  {' '}
                  {t('chat.sent')}
                </Fragment>
                    : t('chat.sendFailed')}
              </Text>
            </div>
          </ChatEntry> : null}
          {outgoing?.state === 'accepted' && !outgoingIsCanonical
            ? <ChatEntry
            className="chat-row assistant"
            key="local-replying"
            aria-live="polite"
            enter={isNewMessage('local-replying')}>
            <Text size="2">
              <ActivityDots variant="typing" />
              {t('chat.replying')}
            </Text>
          </ChatEntry>
            : null}
          <ChatQueueSection
            ctx={ctx}
            sessionId={session.sessionId}
            running={snapshot.running}
            durableQueued={durableQueued ?? []}
            durableSteering={durableSteering ?? []}
            isNewMessage={isNewMessage} />
          {queuedSubmissions.map((item) => <ChatEntry
            className="chat-row notice"
            key={`queue:${item.requestId}`}
            enter={isNewMessage(`queue:${item.requestId}`)}>
            <Text size="2" as="p">
              <ChatSecretText text={item.text} />
            </Text>
            <Text size="1" color="gray">
              {item.placement === 'queued' ? t('chat.queued') : t('chat.steering')}
            </Text>
          </ChatEntry>)}
          {partial.text ? <ChatEntry
            className="chat-row assistant"
            key="partial-text"
            enter={isNewMessage('partial-text')}>
            <Text size="2" as="div">
              <Markdown text={partial.text} renderSlot={renderSlot} session={sessionRef} streaming />
            </Text>
          </ChatEntry> : hasPartial && !partial.thinking ? <ChatEntry
            className="chat-row assistant"
            key="partial-replying"
            aria-live="polite"
            enter={isNewMessage('partial-replying')}>
            <Text size="2">
              <ActivityDots variant="typing" />
              {t('chat.replying')}
            </Text>
          </ChatEntry> : null}
          {pendingItems.map((item) => <PendingCard key={item.key} item={item} />)}
          <PluginChatEvents ctx={ctx} renderSlot={renderSlot} sessionId={session.sessionId} locale={locale} hidden={hidden} onApplied={handleApplied} />
          {snapshot.openState === 'error' ? <Notice tone="danger" title={t('chat.connectionInterrupted')} /> : null}
          {snapshot.promptError && !hasTurnError ? (() => {
            const copy = turnFailureCopy(snapshot.promptError.error?.code, snapshot.promptError.error?.message)
            return <Notice tone="danger" title={copy.text}>{copy.detail ?? null}</Notice>
          })() : null}
        </Flex>
        </HistoryAnchor>
      </ScrollArea>
    </Box>
  )
}
