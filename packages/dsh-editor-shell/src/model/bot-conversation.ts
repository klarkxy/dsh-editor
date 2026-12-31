import type { BotCheckResult, BotRolloverReason } from 'dsh-editor-workbench/contracts'
import type { t as Translate } from '../i18n/index.ts'

export type BotGuard = { running: boolean; rolling: boolean; pendingInteractions: boolean }

export function rolloverGuardBlocked(guard: BotGuard): boolean {
  return guard.running || guard.rolling || guard.pendingInteractions
}

/** Reasons a submit should roll over first, in fixed priority order. */
export function rolloverReasonOnSubmit(check: BotCheckResult, cacheTtlMinutes: number, now: number): BotRolloverReason | undefined {
  if (!check.hasMessages) return undefined
  if (cacheTtlMinutes > 0 && check.lastActivityAt !== undefined && now - check.lastActivityAt > cacheTtlMinutes * 60_000) return 'idle-expired'
  if (check.promptChanged) return 'prompt-changed'
  return undefined
}

/** Reasons to roll over after a turn ends. Deferred when the guard blocks. */
export function rolloverReasonAfterTurn(check: BotCheckResult): BotRolloverReason | undefined {
  if (check.ratio !== undefined && check.ratio >= 0.7) return 'context-full'
  if (check.wrapUpRequested) return 'wrap-up'
  return undefined
}

export type IdleRecapInput = {
  guard: BotGuard
  check: BotCheckResult
  idleRecapMinutes: number
  lastPreparedSeq: number | undefined
  lastActivityAt: number | undefined
  now: number
}

/** Idle-tick: prepare a stored handoff once per new message seq after the idle gap. */
export function idleRecapDue(input: IdleRecapInput): boolean {
  if (rolloverGuardBlocked(input.guard)) return false
  if (!input.check.hasMessages) return false
  if (input.lastActivityAt === undefined || input.now - input.lastActivityAt < input.idleRecapMinutes * 60_000) return false
  const seq = input.check.lastMessageSeq
  if (seq === undefined || seq === input.lastPreparedSeq) return false
  return true
}

/** Fill short windows and prefetch near the top, always finishing the live log first. */
export function earlierHistorySource(input: {
  clientHeight: number; scrollTop: number; hasMore?: boolean; loading?: boolean
  hasEarlier: boolean; failed: boolean; retry?: boolean
}): 'live' | 'previous' | undefined {
  if (input.loading || !input.clientHeight) return
  if (!input.retry && (input.scrollTop > 120 || input.failed)) return
  if (input.hasMore) return 'live'
  if (input.hasEarlier || input.retry) return 'previous'
}

export function cacheTtlOptionMinutes(): number[] {
  return [5, 15, 30, 60, 120, 240, 1440, 0]
}

/** TTL option label: hours at 60+, minutes below, 0 = never. */
export function cacheTtlLabel(minutes: number, t: typeof Translate): string {
  if (minutes === 0) return t('settings.botCacheTtlNever')
  if (minutes >= 60) return t('settings.botCacheTtlHours', { hours: minutes / 60 })
  return t('settings.botCacheTtlMinutesShort', { minutes })
}

/** Settings validation: TTL ≠ 0 requires idle < TTL. */
export function botSettingsError(idleRecapMinutes: number, cacheTtlMinutes: number): 'idle-too-long' | undefined {
  if (cacheTtlMinutes !== 0 && idleRecapMinutes >= cacheTtlMinutes) return 'idle-too-long'
  return undefined
}
