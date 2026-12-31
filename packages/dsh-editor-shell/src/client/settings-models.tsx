/** Models settings entry points and provider page orchestration. */
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from 'react'
import type { ModelCatalogFailure, SettingsNamespaceView, SettingsScope } from '../dsh-compat.ts'
import { credentialDot, isAccountRow, modelDrafts, needsSetup, protocolChoices, providerIdOf, providerUsable, type ProviderRow } from './settings-models-store.ts'
import { isHiddenSettingsProvider, isSpecialAuthProvider, providerFriendlyName, providerPickerLabel, settingsAddableRows, settingsConfiguredRows } from './settings-models-protocols.ts'
import { accountPresence, useDeepseekAccount, useDeepseekAccountControls, type DeepseekAccountStatus } from './settings-models-account.tsx'
import { Badge, Box, Button, Card, Flex, Heading, Notice, SearchField, Text } from '../ui/index.ts'
import { Select } from './select.tsx'
import type { SelectOption } from '../model/select.ts'
import { ConfirmDialog } from './dialogs.tsx'
import { ActivitySkeleton, ActivityText } from './ui/index.ts'

import { isSuccessWorkbenchNote, TRANSIENT_STATUS_NOTE_MS, type SettingsSchemaService, type ShellContext } from './shared.ts'
import { t, useLocale, type Locale } from '../i18n/index.ts'
import type { RpcResult } from '../dsh-compat.ts'
import type { WritingPreferences } from '../writing-settings.tsx'
import { WritingModelRoutes, EditorModelSettings } from './writing-model-routes.tsx'
import { catalogFromSessionGroups, mergeCatalogOptions, type CatalogModelOption } from '../model/writing-model-routes.ts'
import { failureMessage, formatTemplate, targetLabel, text } from './settings-models-copy.ts'
import { formatCatalogFailures, managedCredentialRef, ModelsStore, removeProviderProfile, subscribeModelCatalogInvalidations, type ModelsSnapshot as Snapshot } from './settings-models-state.ts'
import { ProviderEditor, CustomProviderCard } from './settings-models-provider.tsx'

type Store = ModelsStore

/* Top-level page state the section owns. The three card kinds each track
   their own draft; this object only records which card (if any) is open. */
type SectionState = {
  editing: ProviderRow | undefined
  editingNamespace?: SettingsNamespaceView
  setups: Map<string, { row: ProviderRow; namespace: SettingsNamespaceView }>
  adding: boolean
  providerSearch: string
  declaring: boolean
  deleteTarget: ProviderRow | undefined
  dismissing: Set<string>
  savedNote: string | null
  deleteError: string | null
}

function emptySectionState(): SectionState {
  return { editing: undefined, setups: new Map(), adding: false, providerSearch: '', declaring: false, deleteTarget: undefined, dismissing: new Set(), savedNote: null, deleteError: null }
}

/* The exported entry point. Builds the store once, subscribes to the
   store, and registers the host's invalidation listeners. The component
   delegates all rendering to `Loaded` once the store is ready. */
export function SettingsModelsSection(props: {
  ctx: ShellContext
  writingScope: SettingsScope<WritingPreferences>
  showWritingRoutes?: boolean
}): ReactNode {
  useLocale()
  const store = useMemo(
    () => new ModelsStore(props.ctx.remote, props.ctx.configForms.describe(), props.ctx.settingsSchema),
    [props.ctx],
  )

  const state = useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot)

  useEffect(() => {
    const refresh = () => store.refreshIfLoaded()
    return subscribeModelCatalogInvalidations(
      props.ctx as unknown as { remote: ShellContext['remote']; on?: (event: string, listener: () => void) => unknown },
      refresh,
    )
  }, [props.ctx, store])

  useEffect(() => {
    void store.load()
  }, [store])

  return (
    <Loaded
      ctx={props.ctx}
      store={store}
      state={state}
      writingScope={props.writingScope}
      showWritingRoutes={props.showWritingRoutes !== false} />
  );
}

type ModelCatalogState = {
  options: CatalogModelOption[]
  failures: readonly ModelCatalogFailure[]
  error: string | null
  refresh: () => void
}

/** Runtime-owned model catalogue; a newer refresh or connection supersedes older responses. */
function useModelCatalog(ctx: ShellContext, enabled = true): ModelCatalogState {
  const [options, setOptions] = useState<CatalogModelOption[]>([])
  const [failures, setFailures] = useState<readonly ModelCatalogFailure[]>([])
  const [error, setError] = useState<string | null>(null)
  const generationRef = useRef(0)
  const liveRef = useRef(true)

  const load = useCallback(async () => {
    if (!enabled) return
    const ticket = ++generationRef.current
    try {
      const result = await ctx.remote.models.catalog()
      if (!liveRef.current || ticket !== generationRef.current) return
      if (!result.ok) {
        setFailures([])
        setError(failureMessage(result))
        return
      }
      setOptions(catalogFromSessionGroups(result.value.groups))
      setFailures(result.value.failures ?? [])
      setError(null)
    } catch (caught) {
      if (!liveRef.current || ticket !== generationRef.current) return
      setFailures([])
      setError(caught instanceof Error ? caught.message : String(caught))
    }
  }, [ctx, enabled])

  const refresh = useCallback(() => { void load() }, [load])

  useEffect(() => {
    liveRef.current = true
    if (!enabled) return () => { liveRef.current = false; generationRef.current++ }
    void load()
    const onFocus = () => { void load() }
    if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
      window.addEventListener('focus', onFocus)
    }
    const disposeEvents = subscribeModelCatalogInvalidations(
      ctx as unknown as { remote: ShellContext['remote']; on?: (event: string, listener: () => void) => unknown },
      onFocus,
    )
    return () => {
      liveRef.current = false
      generationRef.current++
      if (typeof window !== 'undefined' && typeof window.removeEventListener === 'function') {
        window.removeEventListener('focus', onFocus)
      }
      disposeEvents()
    }
  }, [ctx, enabled, load])

  return { options, failures, error, refresh }
}

function CatalogDiagnostics(props: { error: string | null; failures: readonly ModelCatalogFailure[]; onRetry(): void }): ReactNode {
  const { error, failures, onRetry } = props
  if (error !== null) {
    return (
      <Notice tone="warning" className="models-warning"
        action={<Button variant="secondary" size="sm" onClick={onRetry}>{t('common.retry')}</Button>}>
        {t('models.catalogLoadFailed', { message: error })}
      </Notice>
    )
  }
  if (failures.length === 0) return null
  return (
    <Notice tone="warning" className="models-warning"
      action={<Button variant="secondary" size="sm" onClick={onRetry}>{t('common.retry')}</Button>}>
      {t('models.catalogPartialFailure', { details: formatCatalogFailures(failures) })}
    </Notice>
  )
}

export function SettingsEditorModelsSection(props: { ctx: ShellContext; writingScope: SettingsScope<WritingPreferences> }): ReactNode {
  const catalog = useModelCatalog(props.ctx)
  const locale = useLocale()
  const [migrationFailure, setMigrationFailure] = useState('')
  const [migrationBusy, setMigrationBusy] = useState(true)
  useEffect(() => {
    let live = true
    setMigrationBusy(true)
    void props.ctx.connection.rpc.call('/dsh-editor-shell', 'models.migration.status', {}).then(raw => {
      const result = raw as RpcResult<{ error?: string }>
      if (live) setMigrationFailure(result.ok ? result.value.error ?? '' : failureMessage(result))
    }).catch(error => { if (live) setMigrationFailure(error instanceof Error ? error.message : String(error)) })
      .finally(() => { if (live) setMigrationBusy(false) })
    return () => { live = false }
  }, [props.ctx])
  const retryMigration = async () => {
    setMigrationBusy(true)
    try {
      const result = await props.ctx.connection.rpc.call('/dsh-editor-shell', 'models.migrate', {}) as RpcResult<{ error?: string }>
      setMigrationFailure(result.ok ? result.value.error ?? '' : failureMessage(result))
    } catch (error) { setMigrationFailure(error instanceof Error ? error.message : String(error)) }
    finally { setMigrationBusy(false) }
  }
  return <>
    {migrationBusy ? <ActivityText>{t('common.loading')}</ActivityText> : null}
    {migrationFailure ? <Notice tone="danger"
      action={<Button variant="secondary" size="sm" disabled={migrationBusy} onClick={() => { void retryMigration() }}>{t('common.retry')}</Button>}>
      {migrationFailure}
    </Notice> : null}
    <CatalogDiagnostics error={catalog.error} failures={catalog.failures} onRetry={catalog.refresh} />
    <EditorModelSettings scope={props.writingScope} catalog={catalog.options} writable={!migrationBusy} />
    <Heading as="h3" size="3" mt="4" mb="3">{locale === 'en' ? 'Providers' : '供应商'}</Heading>
    <SettingsModelsSection {...props} showWritingRoutes={false} />
  </>
}

export function SettingsChatModelRoute(props: {
  ctx: ShellContext
  writingScope: SettingsScope<WritingPreferences>
}): ReactNode {
  const catalog = useModelCatalog(props.ctx)
  return <>
    <CatalogDiagnostics error={catalog.error} failures={catalog.failures} onRetry={catalog.refresh} />
    <WritingModelRoutes
      connection={props.ctx.connection}
      scope={props.writingScope}
      catalog={catalog.options}
      writable={true}
      showSharedPurposes={false} />
  </>
}

function catalogOptions(rows: ProviderRow[], namespaces: Map<string, SettingsNamespaceView>, schema: SettingsSchemaService): CatalogModelOption[] {
  const options: CatalogModelOption[] = []
  const seen = new Set<string>()
  for (const row of rows) {
    if (!row.configured) continue
    const namespace = namespaces.get(row.entry.settingsNs)
    if (namespace === undefined) continue
    const profile = schema.getPath(namespace.value, row.entry.settingsPath)
    const models = modelDrafts(typeof profile === 'object' && profile !== null ? (profile as Record<string, unknown>)['models'] : undefined)
    const provider = providerIdOf(row.entry)
    const providerLabel = targetLabel(row)
    for (const model of models) {
      const id = typeof model['id'] === 'string' ? model['id'].trim() : ''
      if (!id) continue
      const key = `${provider}\0${id}`
      if (seen.has(key)) continue
      seen.add(key)
      const name = typeof model['name'] === 'string' && model['name'].trim() ? model['name'].trim() : id
      options.push({ provider, model: id, label: `${providerLabel} · ${name}` })
    }
  }
  return options
}

/* Inner component: renders the page after the store is wired up. Owns the
   open-card bookkeeping and the delete confirmation target. */
function Loaded(props: {
  ctx: ShellContext
  store: Store
  state: Snapshot
  writingScope: SettingsScope<WritingPreferences>
  showWritingRoutes: boolean
}): ReactNode {
  const { ctx, store, state } = props
  const locale = useLocale()
  const [section, setSection] = useState<SectionState>(emptySectionState)
  const account = useDeepseekAccount(ctx)
  const presence = accountPresence(account)
  useEffect(() => {
    if (state.status !== 'ready' || state.refreshing) return
    const anyUsable = state.rows.some((row) => providerUsable(row, presence))
    setSection((current) => {
      const setups = new Map(current.setups)
      for (const row of state.rows) {
        const id = providerIdOf(row.entry)
        if (isHiddenSettingsProvider(id)) continue
        const namespace = state.namespaces.get(row.entry.settingsNs)
        if (namespace && needsSetup(row, anyUsable) && !current.dismissing.has(id) && !setups.has(id)) setups.set(id, { row, namespace })
      }
      return setups.size === current.setups.size ? current : { ...current, setups }
    })
  }, [state.rows, state.namespaces, state.status, state.refreshing, presence])
  useEffect(() => {
    const saved = section.savedNote
    if (!saved || !isSuccessWorkbenchNote(saved)) return
    const timer = globalThis.setTimeout(() => {
      setSection((current) => current.savedNote === saved ? { ...current, savedNote: null } : current)
    }, TRANSIENT_STATUS_NOTE_MS)
    return () => globalThis.clearTimeout(timer)
  }, [section.savedNote])
  const runtimeCatalog = useModelCatalog(ctx, props.showWritingRoutes)
  const piAiNamespace = state.namespaces.get('llm-pi-ai')
  const protocols = useMemo(() => protocolChoices(piAiNamespace, ctx.settingsSchema), [piAiNamespace, ctx.settingsSchema])


  if (state.status === 'idle' || state.status === 'loading') {
    return (
      <section className="models-page" aria-label={t('settings.models')}>
        <Header />
        <Box className="models-status" role="status" aria-live="polite">
          <ActivitySkeleton lines={4} className="models-loading" />
          <span className="sr-only">
            {text().loading}
          </span>
        </Box>
      </section>
    );
  }

  if (state.status === 'error') {
    const message = state.error ?? text().loadFailed
    return (
      <section className="models-page" aria-label={t('settings.models')}>
        <Header />
        <Notice tone="danger" className="models-error"
          action={<Button variant="secondary" size="sm" className="models-button" onClick={() => void store.load()}>
            {text().retry}
          </Button>}>
          {`${text().loadFailed}：${message}`}
        </Notice>
      </section>
    );
  }

  const writable = state.writable
  const anyUsable = state.rows.some((row) => providerUsable(row, presence))
  const configured = settingsConfiguredRows(state.rows)
  if (!section.adding && section.editing && !isHiddenSettingsProvider(providerIdOf(section.editing.entry)) && !configured.some((row) => providerIdOf(row.entry) === providerIdOf(section.editing!.entry))) {
    configured.push(section.editing)
  }
  for (const { row } of section.setups.values()) {
    if (isHiddenSettingsProvider(providerIdOf(row.entry))) continue
    if (!configured.some((entry) => providerIdOf(entry.entry) === providerIdOf(row.entry))) configured.push(row)
  }
  const addable = settingsAddableRows(state.rows, '', locale)
  const filteredAddable = settingsAddableRows(state.rows, section.providerSearch, locale)
  const rawAddTarget = section.adding ? section.editing : undefined
  const addTarget = rawAddTarget === undefined
    ? undefined
    : filteredAddable.find((row) => providerIdOf(row.entry) === providerIdOf(rawAddTarget.entry)) ?? filteredAddable[0]
  const addNamespace = addTarget === undefined ? undefined : state.namespaces.get(addTarget.entry.settingsNs) ?? section.editingNamespace

  return (
    <section className="models-page" aria-label={t('settings.models')}>
      <Header note={section.savedNote} />
      {state.refreshing ? <ActivityText>{text().loading}</ActivityText> : null}
      {state.error ? <Notice tone="danger" className="models-error"
        action={<Button variant="secondary" size="sm" onClick={() => void store.load()}>{text().retry}</Button>}>
        {`${text().loadFailed}：${state.error}`}
      </Notice> : null}
      {section.deleteError ? <Notice tone="danger" className="models-error">
        {section.deleteError}
      </Notice> : null}
      {props.showWritingRoutes ? <>
        <CatalogDiagnostics error={runtimeCatalog.error} failures={runtimeCatalog.failures} onRetry={runtimeCatalog.refresh} />
        <WritingModelRoutes
          connection={ctx.connection}
          scope={props.writingScope}
          catalog={mergeCatalogOptions(runtimeCatalog.options, catalogOptions(state.rows, state.namespaces, ctx.settingsSchema))}
          writable={writable} />
      </> : null}
      {!writable ? <Text size="1" color="gray" className="models-notice" role="status">
        {text().readOnly}
      </Text> : null}
      {state.credentialError !== null
        ? <Notice tone="danger" className="models-warning" role="status">
        {`${text().credentialErrorPrefix}${state.credentialError}`}
      </Notice>
        : null}
      <Flex asChild direction="column" gap="3" m="0" p="0">
        <ul className="models-rows">
        {configured.map((row) => {
          const target = row
          const namespace = state.namespaces.get(target.entry.settingsNs) ?? section.setups.get(providerIdOf(target.entry))?.namespace ?? section.editingNamespace
          if (namespace === undefined) return null
          const editing = !section.adding && section.editing !== undefined && providerIdOf(section.editing.entry) === providerIdOf(target.entry)
          const wantsSetup = (section.setups.has(providerIdOf(target.entry)) || needsSetup(target, anyUsable)) && !section.dismissing.has(providerIdOf(target.entry))
          if (wantsSetup) {
            return (
              <Card asChild key={providerIdOf(target.entry)}>
                <li className="models-row-card">
                <ProviderEditor
                  ctx={ctx}
                  store={store}
                  namespace={namespace}
                  row={target}
                  hideTitle={false}
                  setup={true}
                  readOnly={!writable}
                  unavailable={!state.rows.some((row) => row.configured && providerIdOf(row.entry) === providerIdOf(target.entry))}
                  onClose={(changed) => {
                    setSection((current) => {
                      const dismissing = new Set(current.dismissing)
                      dismissing.add(providerIdOf(target.entry))
                      const setups = new Map(current.setups)
                      setups.delete(providerIdOf(target.entry))
                      return {
                        ...current,
                        dismissing,
                        setups,
                        savedNote: changed ? text().saved : current.savedNote,
                      }
                    })
                  }} />
                </li>
              </Card>
            );
          }
          return (
            <Card asChild key={providerIdOf(target.entry)}>
              <li className="models-row-card">
              <RowHead
                ctx={ctx}
                row={target}
                locale={locale}
                account={account}
                writable={writable}
                open={editing}
                onEdit={() => {
                  setSection((current) => ({
                    ...current,
                    editing: editing ? undefined : target,
                    editingNamespace: editing ? undefined : namespace,
                    adding: false,
                    declaring: false,
                    savedNote: null,
                  }))
                }}
                onDelete={() => {
                  setSection((current) => ({ ...current, deleteTarget: target, savedNote: null, deleteError: null }))
                }} />
              {editing ? <ProviderEditor
                ctx={ctx}
                store={store}
                namespace={namespace}
                row={target}
                hideTitle={false}
                setup={false}
                readOnly={!writable}
                unavailable={!state.rows.some((row) => row.configured && providerIdOf(row.entry) === providerIdOf(target.entry))}
                onClose={(changed) => {
                  setSection((current) => ({
                    ...current,
                    editing: undefined,
                    adding: false,
                    declaring: false,
                    savedNote: changed ? text().saved : current.savedNote,
                  }))
                }} /> : null}
              </li>
            </Card>
          );
        })}
        </ul>
      </Flex>
      {section.adding
        ? <Card className="models-add-card">
        <Box className="models-add-picker">
          <Flex direction="column" gap="2" className="models-field">
            <Text size="2" weight="medium" className="models-field-label">
              {t('models.provider')}
            </Text>
            <SearchField
              value={section.providerSearch}
              placeholder={t('models.providerSearchPlaceholder')}
              aria-label={t('models.providerSearchPlaceholder')}
              clearLabel={t('common.close')}
              data-testid="dsh-models-provider-search"
              onClear={() => setSection((current) => ({ ...current, providerSearch: '' }))}
              onChange={(providerSearch) => setSection((current) => ({ ...current, providerSearch }))} />
            {filteredAddable.length === 0
              ? <Text size="1" color="gray" className="models-hint">{t('models.providerSearchEmpty')}</Text>
              : addTarget !== undefined
                ? <Select
                  value={providerIdOf(addTarget.entry)}
                  options={filteredAddable.map<SelectOption>((row) => {
                    const baseLabel = providerPickerLabel(row.entry, locale)
                    const label = isSpecialAuthProvider(row.entry)
                      ? `${baseLabel} · ${t('models.providerSpecialAuthBadge')}`
                      : baseLabel
                    return { value: providerIdOf(row.entry), label }
                  })}
                  onChange={(provider) => {
                    const next = filteredAddable.find((row) => providerIdOf(row.entry) === provider)
                    if (next === undefined) return
                    setSection((current) => ({ ...current, editing: next, editingNamespace: state.namespaces.get(next.entry.settingsNs), adding: true }))
                  }}
                  disabled={!writable}
                  aria-label={t('models.provider')} />
                : null}
          </Flex>
        </Box>
        {addTarget !== undefined && addNamespace !== undefined
          ? <ProviderEditor
            key={providerIdOf(addTarget.entry)}
            ctx={ctx}
            store={store}
            namespace={addNamespace}
            row={addTarget}
            hideTitle={true}
            setup={false}
            readOnly={!writable}
            onClose={(changed) => {
              setSection((current) => ({
                ...current,
                editing: undefined,
                adding: false,
                providerSearch: '',
                declaring: false,
                savedNote: changed ? text().saved : current.savedNote,
              }))
            }} />
          : <Flex className="models-editor-actions" gap="2" justify="end">
            <Button
              variant="secondary"
              className="models-button"
              onClick={() => setSection((current) => ({ ...current, editing: undefined, adding: false, providerSearch: '' }))}>
              {text().cancel}
            </Button>
          </Flex>}
      </Card>
        : section.declaring
          ? <Card className="models-add-card">
        <CustomProviderCard
          ctx={ctx}
          store={store}
          protocols={protocols}
          taken={state.rows.map((row) => providerIdOf(row.entry))}
          readOnly={!writable}
          onClose={(changed, note) => {
            setSection((current) => ({
              ...current,
              declaring: false,
              savedNote: changed ? note ?? text().saved : current.savedNote,
            }))
          }} />
      </Card>
          : <Flex className="models-add-actions" gap="2" wrap="wrap">
        <Button
          variant="primary"
          className="models-button models-button-primary"
          data-testid="dsh-models-add-endpoint-open"
          disabled={!writable || protocols.length === 0}
          onClick={() => setSection({ ...emptySectionState(), declaring: true })}>
          {text().addEndpoint}
        </Button>
        <Button
          variant="secondary"
          className="models-button"
          data-testid="dsh-models-add"
          disabled={!writable || addable.length === 0}
          onClick={() => {
            const first = addable[0]
            if (first === undefined) return
            setSection({ ...emptySectionState(), editing: first, editingNamespace: state.namespaces.get(first.entry.settingsNs), adding: true })
          }}>
          {text().add}
        </Button>
      </Flex>}
      <DeleteDialog
        open={section.deleteTarget !== undefined}
        row={section.deleteTarget}
        onCancel={() => setSection((current) => ({ ...current, deleteTarget: undefined }))}
        onConfirm={() => {
          const target = section.deleteTarget
          if (target === undefined) return
          void removeProviderProfile(ctx.remote, store, target)
            .then(() => setSection((current) => ({ ...current, deleteTarget: undefined, savedNote: text().saved, deleteError: null })))
            .catch((error: unknown) => {
              const message = error instanceof Error ? error.message : String(error)
              setSection((current) => ({ ...current, deleteTarget: undefined, deleteError: message }))
            })
        }} />
    </section>
  );
}

function Header(props: { note?: string | null }): ReactNode {
  if (!props.note) return null
  return (
    <header className="models-header settings-block-head">
      <Notice tone="success" className="models-saved">
        {props.note}
      </Notice>
    </header>
  );
}

export function RowHead(props: {
  ctx: ShellContext
  row: ProviderRow
  locale?: Locale
  account: DeepseekAccountStatus
  writable: boolean
  open: boolean
  onEdit(): void
  onDelete(): void
}): ReactNode {
  const { row, locale = 'zh', writable, open, onEdit, onDelete } = props
  const accountRow = isAccountRow(row)
  const controls = useDeepseekAccountControls(props.ctx, props.account, accountRow)
  const dot = credentialDot(row, accountPresence(props.account))
  const dotLabel = accountRow
    ? dot === 'configured' ? t('models.accountSignedIn') : t('models.accountSignedOut')
    : dot === 'configured' ? t('models.keyConfigured') : t('models.keyMissing')
  const routeId = providerIdOf(row.entry)
  const label = providerFriendlyName(row.entry, locale) || targetLabel(row)
  const rowError = typeof row.entry.error === 'string' && row.entry.error.trim().length > 0 ? row.entry.error.trim() : undefined
  return (
    <>
    <Flex className="models-row-head" align="center" justify="between" gap="3">
      <Flex className="models-row-identity" align="center" gap="2" minWidth="0" wrap="wrap">
        <Text size="2" weight="medium" className="models-row-name">
          {label}
        </Text>
        {label !== routeId ? <span className="models-row-route">{routeId}</span> : null}
        {row.entry.declared === true ? <Badge tone="neutral" className="models-row-tag">
          {text().custom}
        </Badge> : null}
        {row.entry.active === false ? <Badge tone="warning" className="models-row-tag">
          {t('models.providerInactive')}
        </Badge> : null}
        {dot === null ? null : <span
          className={dot === 'configured' ? 'models-credential-dot models-credential-dot-configured' : 'models-credential-dot models-credential-dot-missing'}
          role="img"
          aria-label={dotLabel}
          title={dotLabel} />}
      </Flex>
      <Flex className="models-row-actions" align="center" gap="2" wrap="wrap" justify="end">
        {accountRow ? controls.actions : <Button
          variant="secondary"
          className="models-button"
          aria-label={formatTemplate(text().editProviderAria, label)}
          onClick={onEdit}>
          {text().edit}
        </Button>}
        {row.removable
          ? <Button
          variant="danger"
          className="models-button models-button-danger"
          aria-label={formatTemplate(text().deleteProviderAria, label)}
          disabled={!writable}
          onClick={onDelete}>
          {text().delete}
        </Button>
          : null}
        {open ? null : <span className="models-row-state" aria-hidden={open ? 'true' : 'false'} />}
      </Flex>
    </Flex>
    {rowError !== undefined ? <Notice tone="danger" className="models-warning">
      {t('models.providerConfigError', { error: rowError })}
    </Notice> : null}
    {controls.detail}
    </>
  );
}

/* The delete-confirmation dialog. The message changes depending on whether
   this page also owns the stored credential or only the configuration. */
function DeleteDialog(props: { open: boolean; row?: ProviderRow; onCancel(): void; onConfirm(): void }): ReactNode {
  const row = props.row
  const managed = row !== undefined && managedCredentialRef(row) !== undefined
  const message = managed ? text().confirmDeleteManage : text().confirmDeleteKeep
  return (
    <ConfirmDialog
      open={props.open}
      id="models-delete"
      title={row ? formatTemplate(text().deleteTitle, targetLabel(row)) : text().delete}
      message={message}
      confirmLabel={text().delete}
      onCancel={props.onCancel}
      onConfirm={props.onConfirm} />
  );
}
