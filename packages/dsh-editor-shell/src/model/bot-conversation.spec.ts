import { describe, expect, it } from 'vitest'
import { botSettingsError, cacheTtlLabel, cacheTtlOptionMinutes, earlierHistorySource, idleRecapDue, rolloverGuardBlocked, rolloverReasonAfterTurn, rolloverReasonOnSubmit } from './bot-conversation.ts'
import type { BotCheckResult } from 'dsh-editor-workbench/contracts'

const check = (over: Partial<BotCheckResult> = {}): BotCheckResult => ({
  hasMessages: true, promptChanged: false, wrapUpRequested: false, ...over,
})
const guard = { running: false, rolling: false, pendingInteractions: false }
const MIN = 60_000

describe('rolloverReasonOnSubmit', () => {
  it('skips when there are no messages', () => {
    expect(rolloverReasonOnSubmit(check({ hasMessages: false }), 60, 10_000_000)).toBeUndefined()
  })
  it('fires idle-expired only past the TTL boundary, never when TTL is 0', () => {
    const activity = 10_000_000
    expect(rolloverReasonOnSubmit(check({ lastActivityAt: activity - 60 * MIN }), 60, activity)).toBeUndefined()
    expect(rolloverReasonOnSubmit(check({ lastActivityAt: activity - 60 * MIN - 1 }), 60, activity)).toBe('idle-expired')
    expect(rolloverReasonOnSubmit(check({ lastActivityAt: activity - 9999 * MIN }), 0, activity)).toBeUndefined()
  })
  it('prefers idle-expired over prompt-changed', () => {
    expect(rolloverReasonOnSubmit(check({ lastActivityAt: 0, promptChanged: true }), 60, 10_000_000)).toBe('idle-expired')
    expect(rolloverReasonOnSubmit(check({ promptChanged: true }), 60, 10_000_000)).toBe('prompt-changed')
  })
})

describe('rolloverReasonAfterTurn', () => {
  it('context-full at exactly 0.7, wrap-up otherwise', () => {
    expect(rolloverReasonAfterTurn(check({ ratio: 0.7 }))).toBe('context-full')
    expect(rolloverReasonAfterTurn(check({ ratio: 0.69 }))).toBeUndefined()
    expect(rolloverReasonAfterTurn(check({ ratio: 0.69, wrapUpRequested: true }))).toBe('wrap-up')
    expect(rolloverReasonAfterTurn(check({ ratio: 0.8, wrapUpRequested: true }))).toBe('context-full')
  })
})

describe('idleRecapDue', () => {
  const base = { guard, check: check({ lastMessageSeq: 7 }), idleRecapMinutes: 15, lastPreparedSeq: undefined, lastActivityAt: 0, now: 20 * MIN }
  it('fires when idle past the setting with a newer message seq', () => {
    expect(idleRecapDue(base)).toBe(true)
  })
  it('dedupes on the prepared seq and respects the idle gap', () => {
    expect(idleRecapDue({ ...base, lastPreparedSeq: 7 })).toBe(false)
    expect(idleRecapDue({ ...base, lastActivityAt: 10 * MIN })).toBe(false)
    expect(idleRecapDue({ ...base, guard: { ...guard, running: true } })).toBe(false)
    expect(idleRecapDue({ ...base, check: check({ hasMessages: false }) })).toBe(false)
    expect(idleRecapDue({ ...base, check: check({ lastMessageSeq: undefined }) })).toBe(false)
  })
})

describe('rollover guard', () => {
  it('blocks on any pending surface', () => {
    /* 提案板已删除：待处理提案不再阻塞 rollover，只有未决交互继续阻塞。 */
    expect(rolloverGuardBlocked({ ...guard, pendingInteractions: true })).toBe(true)
    expect(rolloverGuardBlocked(guard)).toBe(false)
  })
})

describe('settings validation', () => {
  it('requires idle below a non-zero TTL and exposes the option list', () => {
    expect(botSettingsError(15, 60)).toBeUndefined()
    expect(botSettingsError(60, 60)).toBe('idle-too-long')
    expect(botSettingsError(240, 0)).toBeUndefined()
    expect(cacheTtlOptionMinutes()).toContain(0)
  })
})

describe('earlierHistorySource', () => {
  const view = { scrollTop: 0, clientHeight: 300, hasEarlier: true, failed: false }
  it('loads live pages before previous sessions and stops at the beginning', () => {
    expect(earlierHistorySource({ ...view, hasMore: true })).toBe('live')
    expect(earlierHistorySource(view)).toBe('previous')
    expect(earlierHistorySource({ ...view, hasEarlier: false })).toBeUndefined()
  })
  it('does not loop on errors, hidden views, in-flight reads or distant pages', () => {
    for (const override of [{ failed: true }, { clientHeight: 0 }, { loading: true }, { scrollTop: 500 }]) {
      expect(earlierHistorySource({ ...view, ...override })).toBeUndefined()
    }
    expect(earlierHistorySource({ ...view, failed: true, retry: true })).toBe('previous')
  })
})

describe('cacheTtlLabel', () => {
  const labels: Record<string, string> = {
    'settings.botCacheTtlNever': '永不失效',
    'settings.botCacheTtlMinutesShort': '{minutes} 分钟',
    'settings.botCacheTtlHours': '{hours} 小时',
  }
  const fakeT = ((key: string, params?: { [key: string]: string | number }) =>
    (labels[key] ?? key).replace(/\{(\w+)\}/g, (_, name) => String(params?.[name] ?? ''))) as never
  it('uses minutes below 60, hours at 60+, never at 0', () => {
    expect(cacheTtlLabel(5, fakeT)).toBe('5 分钟')
    expect(cacheTtlLabel(30, fakeT)).toBe('30 分钟')
    expect(cacheTtlLabel(60, fakeT)).toBe('1 小时')
    expect(cacheTtlLabel(120, fakeT)).toBe('2 小时')
    expect(cacheTtlLabel(240, fakeT)).toBe('4 小时')
    expect(cacheTtlLabel(1440, fakeT)).toBe('24 小时')
    expect(cacheTtlLabel(0, fakeT)).toBe('永不失效')
  })
})
