import { describe, expect, it } from 'vitest'
import { decideOutlineJump, historyWindowFingerprint } from './chat-outline-jump.ts'

describe('historyWindowFingerprint', () => {
  it('captures length and the first/last seq', () => {
    expect(historyWindowFingerprint([])).toBe('0::')
    expect(historyWindowFingerprint([{ seq: 8 }, { seq: 12 }])).toBe('2:8:12')
  })
})

describe('decideOutlineJump', () => {
  const pending = {
    pendingSeq: 2,
    targetFound: false,
    hasMore: true,
    loadingOlder: false,
    loadFailed: false,
    historyUnchangedAfterLoad: false,
  }

  it('is idle when no jump is pending', () => {
    expect(decideOutlineJump({ ...pending, pendingSeq: null })).toBe('idle')
  })

  it('is done once the target row is on screen', () => {
    expect(decideOutlineJump({ ...pending, targetFound: true })).toBe('done')
  })

  it('fails after a rejected page load or a finished load that did not move history', () => {
    expect(decideOutlineJump({ ...pending, loadFailed: true })).toBe('fail')
    expect(decideOutlineJump({ ...pending, historyUnchangedAfterLoad: true })).toBe('fail')
    expect(decideOutlineJump({ ...pending, hasMore: false })).toBe('fail')
  })

  it('waits while a page is in flight and otherwise loads the next page', () => {
    expect(decideOutlineJump({ ...pending, loadingOlder: true })).toBe('wait')
    expect(decideOutlineJump(pending)).toBe('load')
  })

  it('does not keep loading the same page after a failed cycle even if hasMore stays true', () => {
    const afterError = decideOutlineJump({
      ...pending,
      loadingOlder: false,
      loadFailed: true,
      historyUnchangedAfterLoad: true,
    })
    expect(afterError).toBe('fail')
    expect(decideOutlineJump({
      ...pending,
      loadingOlder: false,
      loadFailed: true,
      historyUnchangedAfterLoad: true,
    })).toBe('fail')
  })
})
