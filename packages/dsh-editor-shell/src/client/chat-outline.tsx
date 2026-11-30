import { useState } from 'react'
import type { ObservableSource, SessionFace } from '../dsh-compat.ts'
import { formatNumber, t, type Locale } from '../i18n/index.ts'
import {
  formatDecodeRate,
  formatOutlineDuration,
  type OutlineItemView,
  type OutlineStateView,
  type StatsStateView,
} from '../model/chat-outline-stats.ts'
import { Badge, Button, DataList, OutlineIcon, Popover, ScrollArea, Separator } from '../ui/index.ts'

export const EMPTY_PROJECTION_SOURCE: ObservableSource<unknown> = {
  getSnapshot: () => undefined,
  subscribe: () => () => {},
}

/** Safely obtain a projection observable from `session.projections.faceOf(key)`. */
export function projectionSource(
  session: Pick<SessionFace, 'projections'> | undefined,
  key: 'turnOutline' | 'sessionStats',
): ObservableSource<unknown> {
  try {
    const face = session?.projections?.faceOf?.(key)
    if (face && typeof face.getSnapshot === 'function' && typeof face.subscribe === 'function') {
      return face
    }
  } catch {
    /* Hosts or test doubles without projections degrade cleanly to unavailable. */
  }
  return EMPTY_PROJECTION_SOURCE
}

export type ChatOutlinePopoverProps = {
  locale: Locale
  outline: OutlineStateView
  stats: StatsStateView
  hasMore?: boolean
  onSelectTurn(item: OutlineItemView): void
}

export function ChatOutlinePopoverContent({
  locale,
  outline,
  stats,
  hasMore,
  onSelectTurn,
}: ChatOutlinePopoverProps) {
  return (
    <div className="dsh-chat-outline" data-testid="dsh-chat-outline-popover">
      <section className="dsh-chat-outline__section" aria-label={t('chat.statsTitle')}>
        <div className="dsh-chat-outline__head">
          <span className="dsh-chat-outline__title">{t('chat.statsTitle')}</span>
          {stats.status === 'ready' ? (
            <Badge tone="accent">
              {t('chat.statsTurnsStepsValue', {
                turns: formatNumber(stats.stats.turns, locale),
                steps: formatNumber(stats.stats.steps, locale),
              })}
            </Badge>
          ) : null}
        </div>
        {stats.status === 'ready' ? (
          <DataList.Root size="1" className="dsh-chat-outline__stats">
            <DataList.Item>
              <DataList.Label>{t('chat.statsTurns')}</DataList.Label>
              <DataList.Value>{formatNumber(stats.stats.turns, locale)}</DataList.Value>
            </DataList.Item>
            <DataList.Item>
              <DataList.Label>{t('chat.statsTools')}</DataList.Label>
              <DataList.Value>{t('chat.statsCountValue', { count: formatNumber(stats.stats.tools, locale) })}</DataList.Value>
            </DataList.Item>
            {stats.stats.totalDurationMs > 0 ? (
              <DataList.Item>
                <DataList.Label>{t('chat.statsDuration')}</DataList.Label>
                <DataList.Value>{formatOutlineDuration(stats.stats.totalDurationMs, locale)}</DataList.Value>
              </DataList.Item>
            ) : null}
            {stats.stats.avgTtftMs !== null ? (
              <DataList.Item>
                <DataList.Label>{t('chat.statsTtft')}</DataList.Label>
                <DataList.Value>{formatOutlineDuration(stats.stats.avgTtftMs, locale)}</DataList.Value>
              </DataList.Item>
            ) : null}
            {stats.stats.tokensPerSecond !== null ? (
              <DataList.Item>
                <DataList.Label>{t('chat.statsSpeed')}</DataList.Label>
                <DataList.Value>{t('chat.statsSpeedValue', { tps: formatDecodeRate(stats.stats.tokensPerSecond) })}</DataList.Value>
              </DataList.Item>
            ) : null}
          </DataList.Root>
        ) : (
          <p className="dsh-chat-outline__empty" role="status">
            {stats.status === 'empty' ? t('chat.statsEmpty') : t('chat.statsUnavailable')}
          </p>
        )}
      </section>

      <Separator />

      <section className="dsh-chat-outline__section" aria-label={t('chat.outlineTitle')}>
        <div className="dsh-chat-outline__head">
          <span className="dsh-chat-outline__title">{t('chat.outlineTitle')}</span>
          {outline.status === 'ready' ? (
            <span className="dsh-chat-outline__count">{formatNumber(outline.items.length, locale)}</span>
          ) : null}
        </div>
        {outline.status === 'ready' ? (
          <ScrollArea scrollbars="vertical" className="dsh-chat-outline__scroll">
            <ul className="dsh-chat-outline__list">
              {outline.items.map((item) => {
                const promptId = `dsh-outline-prompt-${item.turn}`
                const responseId = `dsh-outline-response-${item.turn}`
                const describedBy = [
                  item.prompt ? promptId : undefined,
                  item.response ? responseId : undefined,
                ].filter(Boolean).join(' ')
                return (
                  <li key={item.turn} className="dsh-chat-outline__entry">
                    <button
                      type="button"
                      className="dsh-chat-outline__item"
                      data-testid="dsh-chat-outline-item"
                      data-turn={item.turn}
                      data-turn-target={item.seq}
                      aria-label={item.loaded || !hasMore
                        ? t('chat.outlineJumpHint', { turn: item.turn })
                        : t('chat.outlineJumpLoadHint', { turn: item.turn })}
                      aria-describedby={describedBy || undefined}
                      onClick={() => onSelectTurn(item)}
                    >
                      <span className="dsh-chat-outline__item-head">
                        <span className="dsh-chat-outline__turn">
                          {t('chat.outlineTurnLabel', { turn: item.turn })}
                        </span>
                        {!item.loaded && hasMore ? (
                          <span className="dsh-chat-outline__earlier">{t('chat.outlineEarlier')}</span>
                        ) : null}
                      </span>
                      <span id={promptId} className="dsh-chat-outline__prompt">
                        {item.prompt || t('chat.outlineNoPrompt', { turn: item.turn })}
                      </span>
                      {item.response ? (
                        <span id={responseId} className="dsh-chat-outline__response">{item.response}</span>
                      ) : null}
                    </button>
                  </li>
                )
              })}
            </ul>
          </ScrollArea>
        ) : (
          <p className="dsh-chat-outline__empty" role="status">
            {outline.status === 'empty' ? t('chat.outlineEmpty') : t('chat.outlineUnavailable')}
          </p>
        )}
      </section>
    </div>
  )
}

export function ChatOutlineTrigger(props: {
  locale: Locale
  outline: OutlineStateView
  stats: StatsStateView
  hasMore?: boolean
  onSelectTurn(item: OutlineItemView): void
}) {
  const [open, setOpen] = useState(false)
  const turnCount = props.outline.status === 'ready'
    ? props.outline.items.length
    : props.stats.status === 'ready'
      ? props.stats.stats.turns
      : 0

  return (
    <Popover
      open={open}
      onOpenChange={setOpen}
      side="bottom"
      align="end"
      aria-label={t('chat.outlineStats')}
      trigger={
        <Button
          type="button"
          variant="ghost"
          size="sm"
          className="dsh-chat-outline__trigger"
          data-testid="dsh-chat-outline-trigger"
          icon={<OutlineIcon size="sm" />}
          aria-label={t('chat.outlineStats')}
        >
          {turnCount > 0
            ? `${t('chat.outlineTrigger')} · ${formatNumber(turnCount, props.locale)}`
            : t('chat.outlineTrigger')}
        </Button>
      }
      content={
        <ChatOutlinePopoverContent
          locale={props.locale}
          outline={props.outline}
          stats={props.stats}
          hasMore={props.hasMore}
          onSelectTurn={(item) => {
            setOpen(false)
            props.onSelectTurn(item)
          }}
        />
      }
    />
  )
}
