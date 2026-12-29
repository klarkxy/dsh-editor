import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import { Button, Flex, Notice, Text } from '../ui/index.ts'
import { readModels, selectModel } from '../adapter.ts'
import type { ModelCatalogFailure, SessionFace, SessionModels } from '../dsh-compat.ts'
import { Select } from './select.tsx'
import { ActivityText } from './ui/index.ts'
import { t } from '../i18n/index.ts'
import type { ShellContext } from './shared.ts'
import { formatCatalogFailures, ModelsStore, subscribeModelCatalogInvalidations } from './settings-models-state.ts'
import { currentModelNeedsKey, effortDisplay } from '../model/chat-model-picker.ts'
import { sharedEffortPreference, type EffortPreference, type EffortSelectResult } from '../model/effort-preference.ts'

/* 'unavailable' = 目录请求失败（有 note）或全部 provider 均报错（failures 非空且无可用模型）；
   'empty' = 请求成功、无任何 provider 报错且没有任何可用模型组。 */
export type ModelPickerState = 'loading' | 'ready' | 'empty' | 'unavailable'

export type ModelPickerDiagnostics = {
  state: ModelPickerState
  error?: string
  failures: readonly ModelCatalogFailure[]
}

const EMPTY_FAILURES: readonly ModelCatalogFailure[] = []

const ROUTE_DELIMITER = '\u001f'

export function routeKey(provider: string, model: string): string {
  return `${provider}${ROUTE_DELIMITER}${model}`
}

export function parseRouteKey(value: string): [string, string] | undefined {
  const index = value.indexOf(ROUTE_DELIMITER)
  if (index <= 0) return undefined
  const provider = value.slice(0, index)
  const model = value.slice(index + ROUTE_DELIMITER.length)
  return provider && model ? [provider, model] : undefined
}

function catalogErrorNote(message: string | undefined): string {
  const trimmed = message?.trim()
  return trimmed ? t('models.catalogLoadFailed', { message: trimmed }) : t('chat.apiUnavailable')
}

export function ModelPicker({ ctx, session, onConfigure, onStateChange, onDiagnosticsChange, inlineSetup = true, onSelectModel, disabled, effortPreference = sharedEffortPreference }: {
  ctx: ShellContext
  session: SessionFace
  onConfigure(): void
  onStateChange?(state: ModelPickerState): void
  onDiagnosticsChange?(diagnostics: ModelPickerDiagnostics): void
  /* false 时空/不可用交给调用方的主状态呈现（搭档空态、composer 提示），
     工具栏里的内联设置行不再渲染。 */
  inlineSetup?: boolean
  /* 提供时代替 selectModel：调用方决定换段（provider/model 变化）或原位选择。 */
  onSelectModel?(provider: string, model: string, reasoningEffort?: string): Promise<void | { ok: boolean }>
  disabled?: boolean
  effortPreference?: EffortPreference
}) {
  const providerStore = useMemo(() => new ModelsStore(ctx.remote, ctx.configForms.describe(), ctx.settingsSchema), [ctx])
  const providers = useSyncExternalStore(providerStore.subscribe, providerStore.getSnapshot, providerStore.getSnapshot)
  const [models, setModels] = useState<SessionModels | null>(null)
  const [catalogNote, setCatalogNote] = useState('')
  const [selectionNote, setSelectionNote] = useState('')
  const [busy, setBusy] = useState(false)
  const refreshGeneration = useRef(0)
  const selectionGeneration = useRef(0)
  const refresh = async () => {
    const ticket = ++refreshGeneration.current
    void providerStore.load()
    try {
      const result = await readModels(ctx.remote, session)
      if (ticket !== refreshGeneration.current) return
      if (!result.ok) { setCatalogNote(catalogErrorNote(result.error?.message)); return }
      setModels(result.value)
      setCatalogNote('')
    } catch (error) {
      if (ticket === refreshGeneration.current) {
        setCatalogNote(catalogErrorNote(error instanceof Error ? error.message : undefined))
      }
    }
  }
  useEffect(() => {
    setModels(null)
    setCatalogNote('')
    setSelectionNote('')
    void refresh()
    return () => {
      refreshGeneration.current++
      selectionGeneration.current++
      providerStore.generation++
    }
  }, [ctx, session.sessionId, providerStore])
  useEffect(() => {
    const onCatalog = () => { void refresh() }
    return subscribeModelCatalogInvalidations(
      ctx as unknown as { remote: ShellContext['remote']; on?: (event: string, listener: () => void) => unknown },
      onCatalog,
    )
  }, [ctx, session.sessionId, providerStore])

  const submitSelection = async (provider: string, model: string, reasoningEffort?: string): Promise<EffortSelectResult> => {
    if (onSelectModel) {
      const outcome = await onSelectModel(provider, model, reasoningEffort)
      if (outcome && typeof outcome === 'object' && 'ok' in outcome) return outcome
      return { ok: true }
    }
    return selectModel(ctx.remote.session, session.sessionId, provider, model, reasoningEffort)
  }

  const chooseModel = async (provider: string, model: string) => {
    if (!models || busy) return
    const ticket = ++selectionGeneration.current
    setBusy(true); setSelectionNote('')
    try {
      const targetModel = models.groups
        .find((group) => group.id === provider)?.models
        .find((entry) => entry.id === model)
      const targetEfforts = targetModel?.reasoning?.efforts.map((effort) => effort.id)
      const targetReasoning = targetEfforts ? { efforts: targetEfforts } : undefined
      const result = await effortPreference.submit(
        { provider, model },
        targetReasoning,
        (intent) => submitSelection(intent.provider, intent.model, intent.reasoningEffort),
      )
      if (ticket !== selectionGeneration.current) return
      if (result?.ok !== true) { setSelectionNote(t('chat.modelSwitchFailed')); return }
      await refresh()
    } catch {
      if (ticket === selectionGeneration.current) setSelectionNote(t('chat.modelSwitchFailed'))
    } finally {
      if (ticket === selectionGeneration.current) setBusy(false)
    }
  }

  const chooseEffort = async (provider: string, model: string, nextEffort: string) => {
    if (!models || busy) return
    const ticket = ++selectionGeneration.current
    setBusy(true); setSelectionNote('')
    try {
      const effort = nextEffort === '' ? undefined : nextEffort
      const route = { provider, model }
      const seq = effortPreference.begin(route)
      const result = await submitSelection(provider, model, effort)
      if (ticket !== selectionGeneration.current) return
      if (result?.ok !== true) { setSelectionNote(t('chat.modelSwitchFailed')); return }
      effortPreference.commit(route, seq, effort)
      await refresh()
    } catch {
      if (ticket === selectionGeneration.current) setSelectionNote(t('chat.modelSwitchFailed'))
    } finally {
      if (ticket === selectionGeneration.current) setBusy(false)
    }
  }

  const failures = models?.failures ?? EMPTY_FAILURES
  const failureSummary = failures.length > 0
    ? t('models.catalogPartialFailure', { details: formatCatalogFailures(failures) })
    : ''
  const diagnosticError = catalogNote || failureSummary || undefined
  const state: ModelPickerState = models && models.groups.length > 0
    ? 'ready'
    : diagnosticError ? 'unavailable' : models ? 'empty' : 'loading'
  useEffect(() => { onStateChange?.(state) }, [state, onStateChange])
  useEffect(() => {
    onDiagnosticsChange?.({ state, error: diagnosticError, failures })
  }, [state, diagnosticError, failures, onDiagnosticsChange])
  if (!inlineSetup && (state === 'empty' || state === 'unavailable')) return null
  if (!models || models.groups.length === 0) {
    const emptyText = catalogNote
      || failureSummary
      || (models ? t('chat.noModels') : '')
    return (
      <Flex className="model-picker" align="center" gap="2" wrap="wrap" minWidth="0">
        <Text size="1" color="gray">
          {emptyText || <ActivityText>
            {t('common.loading')}
          </ActivityText>}
        </Text>
        <Button type="button" size="sm" variant="secondary" onClick={() => void refresh()}>
          {t('common.retry')}
        </Button>
        <Button type="button" size="sm" variant="secondary" onClick={onConfigure}>
          {t('chat.setApi')}
        </Button>
      </Flex>
    );
  }
  const options = models.groups.flatMap((group) => group.models.map((model) => ({
    value: routeKey(group.id, model.id),
    label: `${group.name} · ${model.name || model.id}`,
  })))
  const currentValue = routeKey(models.current.provider, models.current.model)
  const currentCatalogModel = models.groups
    .find((group) => group.id === models.current.provider)?.models
    .find((model) => model.id === models.current.model)
  const currentFull = currentCatalogModel
    ? `${models.groups.find((group) => group.id === models.current.provider)?.name ?? models.current.provider} · ${currentCatalogModel.name || currentCatalogModel.id}`
    : models.current.model
  const efforts = currentCatalogModel?.reasoning?.efforts ?? []
  const explicitEffort = models.current.reasoningEffort
  const displayEffortId = explicitEffort ?? currentCatalogModel?.reasoning?.defaultEffort ?? ''
  const effortOptions = [
    { value: '', label: t('chat.effortDefault') },
    ...efforts.map((effort) => ({ value: effort.id, label: effortDisplay(effort.id, effort.name) })),
  ]
  if (explicitEffort && !effortOptions.some((option) => option.value === explicitEffort)) {
    effortOptions.push({ value: explicitEffort, label: effortDisplay(explicitEffort) || explicitEffort })
  }
  const selectedEffort = efforts.find((effort) => effort.id === displayEffortId)
  const effortName = effortDisplay(displayEffortId, selectedEffort?.name) || t('chat.effortDefault')
  const effortLabel = t('chat.effortTrigger', { name: effortName })
  const effortSelectValue = explicitEffort || ''
  const displayNote = selectionNote || catalogNote
  return (
    <Flex direction="column" gap="2" minWidth="0">
    <Flex className="model-picker" align="center" gap="1" wrap="nowrap" minWidth="0">
      <Select
        value={options.some((option) => option.value === currentValue) ? currentValue : ''}
        placeholder={currentCatalogModel?.name || models.current.model}
        selectedLabel={currentCatalogModel?.name || models.current.model}
        aria-label={t('chat.chooseModel')}
        title={currentFull}
        align="start"
        disabled={busy || disabled}
        options={options}
        onChange={(next) => {
          const parsed = parseRouteKey(next)
          if (parsed) void chooseModel(parsed[0], parsed[1])
        }} />
      {efforts.length > 0 || Boolean(explicitEffort) ? <Flex className="model-effort" flexShrink="0">
        <Select
          value={effortSelectValue}
          placeholder={t('chat.effortDefault')}
          selectedLabel={effortLabel}
          aria-label={t('chat.reasoning')}
          title={t('chat.effortValue', { name: effortName })}
          align="end"
          disabled={busy || disabled}
          options={effortOptions}
          onChange={(next) => { void chooseEffort(models.current.provider, models.current.model, next) }} />
      </Flex> : null}
      {displayNote ? <Text size="1" className="warning" color="red" role="alert">
        {displayNote}
      </Text> : null}
    </Flex>
    {failures.length > 0 ? <Notice tone="warning"
      action={<Button type="button" size="sm" variant="secondary" onClick={() => void refresh()}>{t('common.retry')}</Button>}>
      {t('models.catalogPartialFailure', { details: formatCatalogFailures(failures) })}
    </Notice> : null}
    {!busy && !displayNote && currentModelNeedsKey(models.current.provider, providers) ? <Flex align="center" gap="2" wrap="wrap" role="status">
      <Text size="2" color="gray">{t('chat.modelKeyMissing')}</Text>
      <Button type="button" size="sm" variant="secondary" onClick={onConfigure}>
        {t('chat.setApi')}
      </Button>
    </Flex> : null}
    </Flex>
  );
}

