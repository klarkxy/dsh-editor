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
})
