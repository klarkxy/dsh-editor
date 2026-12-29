import { describe, expect, it, vi } from 'vitest'
import { EffortPreference } from './effort-preference.ts'

describe('EffortPreference', () => {
  it('remembers confirmed explicit effort per (provider, model) and re-attaches when advertised', async () => {
    const pref = new EffortPreference()
    const select = vi.fn(async () => ({ ok: true }))

    await pref.submit({ provider: 'openai', model: 'gpt-5', reasoningEffort: 'high' }, { efforts: ['low', 'high'] }, select)
    expect(select).toHaveBeenLastCalledWith({ provider: 'openai', model: 'gpt-5', reasoningEffort: 'high' })
    expect(pref.effortFor({ provider: 'openai', model: 'gpt-5' })).toBe('high')

    // Switching to another model does not leak openai/gpt-5's effort.
    await pref.submit({ provider: 'deepseek', model: 'deepseek-chat' }, { efforts: ['off', 'high'] }, select)
    expect(select).toHaveBeenLastCalledWith({ provider: 'deepseek', model: 'deepseek-chat' })
    expect(pref.effortFor({ provider: 'deepseek', model: 'deepseek-chat' })).toBeUndefined()

    // Switching back re-attaches 'high' because the destination advertises it.
    await pref.submit({ provider: 'openai', model: 'gpt-5' }, { efforts: ['low', 'high'] }, select)
    expect(select).toHaveBeenLastCalledWith({ provider: 'openai', model: 'gpt-5', reasoningEffort: 'high' })
  })

  it('drops remembered effort if destination catalog no longer advertises it', async () => {
    const pref = new EffortPreference()
    pref.remember({ provider: 'p', model: 'm' }, 'xhigh')

    expect(pref.resolve({ provider: 'p', model: 'm' }, { efforts: ['low', 'high'] })).toBeUndefined()
    expect(pref.resolve({ provider: 'p', model: 'm' }, undefined)).toBeUndefined()

    const select = vi.fn(async () => ({ ok: true }))
    await pref.submit({ provider: 'p', model: 'm' }, { efforts: ['low', 'high'] }, select)
    expect(select).toHaveBeenCalledWith({ provider: 'p', model: 'm' })
    expect(pref.effortFor({ provider: 'p', model: 'm' })).toBeUndefined()
  })

  it('does not update memory when select fails or returns undefined', async () => {
    const pref = new EffortPreference()
    pref.remember({ provider: 'p', model: 'm' }, 'medium')

    const failed = vi.fn(async () => ({ ok: false, error: 'rejected' }))
    await expect(pref.submit({ provider: 'p', model: 'm', reasoningEffort: 'high' }, { efforts: ['medium', 'high'] }, failed)).resolves.toEqual({ ok: false, error: 'rejected' })
    expect(pref.effortFor({ provider: 'p', model: 'm' })).toBe('medium')

    const absent = vi.fn(async () => undefined)
    await expect(pref.submit({ provider: 'p', model: 'm', reasoningEffort: 'high' }, { efforts: ['medium', 'high'] }, absent)).resolves.toBeUndefined()
    expect(pref.effortFor({ provider: 'p', model: 'm' })).toBe('medium')
  })

  it('clears the remembered entry explicitly when the user picks default', async () => {
    const pref = new EffortPreference()
    pref.remember({ provider: 'p', model: 'm' }, 'high')
    pref.remember({ provider: 'p', model: 'm' }, undefined)

    expect(pref.effortFor({ provider: 'p', model: 'm' })).toBeUndefined()
    const select = vi.fn(async () => ({ ok: true }))
    await pref.submit({ provider: 'p', model: 'm' }, { efforts: ['low', 'high'] }, select)
    expect(select).toHaveBeenCalledWith({ provider: 'p', model: 'm' })
  })

  it('rejects stale commits from older sequence tokens on the same route while isolating other routes (#12)', async () => {
    const pref = new EffortPreference()
    const route = { provider: 'openai', model: 'gpt-5' }
    const otherRoute = { provider: 'deepseek', model: 'deepseek-chat' }

    const seq1 = pref.begin(route)
    const seq2 = pref.begin(route)
    const otherSeq = pref.begin(otherRoute)

    /* Newer request commits first. */
    expect(pref.commit(route, seq2, 'low')).toBe(true)
    expect(pref.effortFor(route)).toBe('low')

    /* Late-resolving older request cannot overwrite the newer confirmed preference. */
    expect(pref.commit(route, seq1, 'high')).toBe(false)
    expect(pref.effortFor(route)).toBe('low')

    /* Another route's token is completely independent. */
    expect(pref.commit(otherRoute, otherSeq, 'high')).toBe(true)
    expect(pref.effortFor(otherRoute)).toBe('high')

    /* Out-of-order async submit() calls also drop the stale completion. */
    let resolveSlow!: (result: { ok: boolean }) => void
    const slowSelect = () => new Promise<{ ok: boolean }>((resolve) => { resolveSlow = resolve })
    const slowPromise = pref.submit({ ...route, reasoningEffort: 'high' }, { efforts: ['low', 'high'] }, slowSelect)

    const fastSeq = pref.begin(route)
    expect(pref.commit(route, fastSeq, undefined)).toBe(true)
    expect(pref.effortFor(route)).toBeUndefined()

    resolveSlow({ ok: true })
    await slowPromise
    expect(pref.effortFor(route)).toBeUndefined()
  })

  it('commits an earlier succeeding selection or default-clear when a newer overlapping request fails (#11)', async () => {
    const pref = new EffortPreference()
    const route = { provider: 'openai', model: 'gpt-5' }

    /* Newer overlapping request seq2 fails (never commits): earlier seq1 still commits cleanly. */
    const seq1 = pref.begin(route)
    const seq2 = pref.begin(route)
    expect(seq2).toBeGreaterThan(seq1)
    expect(pref.commit(route, seq1, 'high')).toBe(true)
    expect(pref.effortFor(route)).toBe('high')

    /* Newer overlapping request fails while an earlier default-clear succeeds: default-clear commits and advances committedSeq. */
    const clearSeq = pref.begin(route)
    const failedNewerSeq = pref.begin(route)
    expect(failedNewerSeq).toBeGreaterThan(clearSeq)
    expect(pref.commit(route, clearSeq, undefined)).toBe(true)
    expect(pref.effortFor(route)).toBeUndefined()
    /* Replaying an older token is still rejected after default-clear committed. */
    expect(pref.commit(route, seq1, 'low')).toBe(false)
    expect(pref.effortFor(route)).toBeUndefined()

    /* Async submit(): earlier submit succeeds after newer submit fails -> earlier submit commits. */
    let resolveEarlier!: (result: { ok: boolean }) => void
    const earlierPromise = pref.submit(
      { ...route, reasoningEffort: 'medium' },
      { efforts: ['low', 'medium', 'high'] },
      () => new Promise<{ ok: boolean }>((resolve) => { resolveEarlier = resolve }),
    )
    const newerFailed = await pref.submit(
      { ...route, reasoningEffort: 'high' },
      { efforts: ['low', 'medium', 'high'] },
      async () => ({ ok: false, error: 'rejected' }),
    )
    expect(newerFailed).toEqual({ ok: false, error: 'rejected' })

    resolveEarlier({ ok: true })
    await earlierPromise
    expect(pref.effortFor(route)).toBe('medium')
  })
})
