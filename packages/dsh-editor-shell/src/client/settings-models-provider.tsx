/** Provider drafts and credential submission stay local to each editing card. */
import { Fragment, useEffect, useMemo, useState, type ReactNode } from 'react'
import { Badge, Box, Button, Checkbox, Flex, IconButton, Input, Notice, Text } from '../ui/index.ts'
import type { CredentialView, DiscoveredModelView, SettingsNamespaceView, SettingsPathOpView } from '../dsh-compat.ts'
import { apiKeyFailure, catalogFill, CONNECTION_TEST_PROTOCOLS, deriveDisplayName, deriveKeyRef, deriveRoute, discoveryFailureKind, effectiveEndpointPreview, isSettingsConflict, isValidEndpointBaseURL, layoutOf, modelDrafts, nativeAuthEnvRefs, NO_KEY_PLACEHOLDER, normalizeBaseURL, parseModelIds, pathOps, protocolChoices, protocolOrder, providerIdOf, refFor, validateModels, type CatalogFacts, type ProviderRow } from './settings-models-store.ts'
import { allowsExplicitApiKey, BUILTIN_PROVIDER_PROTOCOLS, endpointsMatch, formatBaseUrlEnv, planLiveConnectionProbe, protocolBaseUrlHintKey, protocolBaseUrlPlaceholder, protocolNeedsKey, protocolSupportsLongCacheRetention } from './settings-models-protocols.ts'
import { SHELL_RPC_CHANNEL } from '../capabilities.ts'
import type { ConnectionTestValue } from '../connection-test.ts'
import { Select } from './select.tsx'
import type { SelectOption } from '../model/select.ts'
import { EyeIcon, EyeOffIcon } from './icons.tsx'
import { ActivityDots } from './ui/index.ts'

import { safeRpcCall, type SettingsSchemaService, type ShellContext } from './shared.ts'
import { t } from '../i18n/index.ts'
import { failureMessage, modelFailureLabel, protocolLabel, targetLabel, text } from './settings-models-copy.ts'
import { nativeEnvWouldReuseClearedKey, shouldDeleteCredentialOnClear, type ModelsStore as Store } from './settings-models-state.ts'
import { AUTO_LOOKUP_TIMEOUT_MS, CANDIDATE_PAGE_SIZE, ModelListEditor, lookupCatalogFacts } from './settings-models-catalog.tsx'

/* A loose draft object we hand to the editor. The store layer accepts plain
   records only, so the editor serializes its working copy through this type. */
type ProfileDraft = Record<string, unknown>

/* Read a user-section subtree as a plain draft, falling back to {} when
   missing. Deep clone is not strictly required: the editor rebuilds objects
   through `setPath` / `deletePath`, which return new objects. */
function draftAt(
  schema: SettingsSchemaService,
  namespace: SettingsNamespaceView,
  path: string[],
): ProfileDraft {
  const subtree = schema.getPath(namespace.user, path)
  if (typeof subtree !== 'object' || subtree === null || Array.isArray(subtree)) return {}
  return { ...(subtree as Record<string, unknown>) }
}

/* A single provider's editor card. Owns its own draft and key buffers so
   closing one card never discards a draft in another. */
export function ProviderEditor(props: {
  ctx: ShellContext
  store: Store
  namespace: SettingsNamespaceView
  row: ProviderRow
  hideTitle: boolean
  setup: boolean
  readOnly: boolean
  unavailable?: boolean
  onClose(changed: boolean): void
}): ReactNode {
  const { ctx, store, namespace: currentNamespace, row: currentRow, hideTitle, readOnly, onClose } = props
  const [namespace] = useState(currentNamespace)
  const [row] = useState(currentRow)
  const schema = ctx.settingsSchema
  const [draft, setDraft] = useState<ProfileDraft>(() => draftAt(schema, namespace, row.entry.settingsPath))
  const [committedOriginal, setCommittedOriginal] = useState<ProfileDraft | undefined>(() => {
    const value = schema.getPath(namespace.user, row.entry.settingsPath)
    return typeof value === 'object' && value !== null && !Array.isArray(value)
      ? { ...(value as Record<string, unknown>) }
      : undefined
  })
  const [expectedRevision, setExpectedRevision] = useState<number>(namespace.revision)
  const revisionChanged = props.unavailable === true || currentNamespace.revision !== expectedRevision
    || currentRow.entry.settingsNs !== row.entry.settingsNs
    || JSON.stringify(currentRow.entry.settingsPath) !== JSON.stringify(row.entry.settingsPath)
  const [keyDraft, setKeyDraft] = useState('')
  const [showKey, setShowKey] = useState(false)
  const [keyRemoval, setKeyRemoval] = useState<{ ref: string; removed?: boolean } | undefined>(undefined)
  const [keyState, setKeyState] = useState<CredentialView | undefined>(() => row.credential)
  const [nativeCreds, setNativeCreds] = useState<Record<string, CredentialView>>(() => row.credentialChecks ?? {})
  const [busy, setBusy] = useState(false)
  /* models.dev 补全还在进行时禁掉保存:点快了会漏掉查询结果。 */
  const [catalogBusy, setCatalogBusy] = useState(false)
  const [probing, setProbing] = useState(false)
  const [probeOutcome, setProbeOutcome] = useState<{ ok: boolean; message: string } | undefined>(undefined)
  const [selectedTestModelDraft, setSelectedTestModelDraft] = useState('')
  const [failure, setFailure] = useState<string | undefined>(undefined)
  const latestSnapshot = store.getSnapshot()
  const sourceVerified = latestSnapshot.status === 'ready' && !latestSnapshot.refreshing && latestSnapshot.error === null

  const providerId = providerIdOf(row.entry)
  const nativeEnvRefs = useMemo(() => nativeAuthEnvRefs(row.entry), [row])
  const oauthOnly = row.entry.nativeAuth?.oauth === true && nativeEnvRefs.length === 0
  const allowExplicitKey = allowsExplicitApiKey(row.entry, {
    credentialConfigured: row.credential?.configured === true,
    apiKeyEnv: row.apiKeyEnv,
  })
  const keyRef = useMemo(
    () => refFor(namespace, row.entry.settingsPath, providerId, schema),
    [namespace, row, providerId, schema],
  )

  useEffect(() => {
    let stale = false
    const queryRefs = [...new Set([keyRef, ...nativeEnvRefs])]
    void ctx.remote.credentials.describe(queryRefs).then((response) => {
      if (stale) return
      const result = response
      if (result.ok) {
        setKeyState(result.value[keyRef])
        setNativeCreds(result.value)
      }
    })
    return () => {
      stale = true
    }
  }, [ctx, keyRef, nativeEnvRefs])

  const family = layoutOf(namespace.ns)
  const isPiAi = family === 'pi-ai'
  const isDeclared = row.entry.declared === true
  const protocols = useMemo(() => (isPiAi ? protocolChoices(namespace, schema) : []), [isPiAi, namespace, schema])
  const rootSchema = useMemo(() => schema.rehydrate(namespace.schema), [namespace, schema])
  const node = useMemo(
    () => schema.nodeAtPath(rootSchema, row.entry.settingsPath),
    [rootSchema, row, schema],
  )
  const fallback = useMemo(
    () => schema.getPath(namespace.value, row.entry.settingsPath),
    [namespace, row, schema],
  )
  const fallbackRecord = typeof fallback === 'object' && fallback !== null && !Array.isArray(fallback)
    ? (fallback as Record<string, unknown>)
    : undefined

  const setField = (key: string, raw: string): void => {
    const next = raw.trim().length === 0 ? undefined : raw
    setDraft((current) => (next === undefined ? schema.deletePath(current, [key]) : schema.setPath(current, [key], next)) as ProfileDraft)
  }
  const stringAt = (source: Record<string, unknown> | undefined, key: string): string | undefined => {
    if (source === undefined) return undefined
    const value = source[key]
    return typeof value === 'string' && value.trim().length > 0 ? value : undefined
  }
  const setModels = (next: Record<string, unknown>[]): void => {
    setDraft((current) => schema.setPath(current, ['models'], next) as ProfileDraft)
  }

  const effectiveApi = isPiAi
    ? (stringAt(draft, 'api') ?? stringAt(fallbackRecord, 'api') ?? BUILTIN_PROVIDER_PROTOCOLS[providerId])
    : undefined
  const rawBaseUrl = typeof draft['baseURL'] === 'string' ? draft['baseURL'] : ''
  const originalDraftBaseUrl = stringAt(committedOriginal, 'baseURL') ?? ''
  const savedFallbackBaseUrl = stringAt(fallbackRecord, 'baseURL') ?? row.entry.defaultBaseURL ?? ''
  const baseUrlUntouched = rawBaseUrl.trim().length > 0
    ? (originalDraftBaseUrl !== '' && rawBaseUrl.trim() === originalDraftBaseUrl.trim() && !rawBaseUrl.trim().endsWith('#'))
    : savedFallbackBaseUrl !== ''
  const baseUrlInvalid = rawBaseUrl.trim().length > 0 && !isValidEndpointBaseURL(rawBaseUrl, effectiveApi, { preserveBaseURL: baseUrlUntouched })
  const normalizedDraftBaseUrl = rawBaseUrl.trim().length > 0 && !baseUrlInvalid
    ? (baseUrlUntouched ? rawBaseUrl.trim() : normalizeBaseURL(rawBaseUrl, effectiveApi))
    : undefined
  const effectiveBaseUrl = normalizedDraftBaseUrl ?? stringAt(fallbackRecord, 'baseURL') ?? row.entry.defaultBaseURL
  const previewInputBaseUrl = rawBaseUrl.trim().length > 0 ? rawBaseUrl : (effectiveBaseUrl ?? '')
  const endpointPreview = isPiAi && !baseUrlInvalid
    ? effectiveEndpointPreview(previewInputBaseUrl, effectiveApi, undefined, { preserveBaseURL: baseUrlUntouched })
    : ''

  const modelsValue = schema.getPath(draft, ['models'])
  const models = modelDrafts(modelsValue)
  const fallbackModels = modelDrafts(fallbackRecord?.['models'])
  const availableTestModelIds = [...new Set(
    (models.length > 0 ? models : fallbackModels)
      .map((model) => (typeof model['id'] === 'string' ? model['id'].trim() : ''))
      .filter((id) => id.length > 0),
  )]
  const selectedTestModel = availableTestModelIds.includes(selectedTestModelDraft)
    ? selectedTestModelDraft
    : (availableTestModelIds[0] ?? '')
  const supportsRealConnectionTest = isPiAi
    && effectiveApi !== undefined
    && CONNECTION_TEST_PROTOCOLS.has(effectiveApi)
    && selectedTestModel !== ''
  const modelFailure = validateModels(modelsValue, effectiveApi)
  const modelFailureText = modelFailure === undefined ? null : text().modelFailure(modelFailure.index, modelFailureLabel(modelFailure.key))
  const keyFailure = apiKeyFailure(keyDraft)
  const keyValue = keyDraft.trim()
  const isSetup = props.setup
  const showKeyFailure = keyFailure !== undefined ? keyFailure : undefined
  const activeKeyState = keyRemoval?.removed === true ? { configured: false, writable: true } : keyState
  const detectedNativeEnv = nativeEnvRefs.find((ref) => nativeCreds[ref]?.configured === true)
  const primaryNativeEnv = nativeEnvRefs[0]
  const envAuthFallback = nativeEnvRefs.length > 0
  const keyRequiredAfterClear = protocolNeedsKey(effectiveApi, effectiveBaseUrl) && !envAuthFallback
  const canClearKey = allowExplicitKey
    && activeKeyState?.configured === true
    && activeKeyState.writable !== false
    && keyRemoval === undefined
    && !readOnly
    && !busy
    && !keyRequiredAfterClear
  const keyLocked = activeKeyState?.writable === false
  const keyPlaceholder = keyLocked
    ? text().apiKeyPlaceholderLocked
    : activeKeyState?.configured === true && keyRemoval === undefined
      ? text().apiKeyPlaceholderStored
      : primaryNativeEnv !== undefined
        ? t('models.keyPlaceholderEnv', { env: primaryNativeEnv })
        : text().apiKeyPlaceholder

  const baseUrlEnvText = formatBaseUrlEnv(row.entry.baseURLEnv)
  const draftCacheRetention = stringAt(draft, 'cacheRetention')
  const showLongCacheOption = protocolSupportsLongCacheRetention(effectiveApi) || draftCacheRetention === 'long'

  const testConnection = async (): Promise<void> => {
    if (readOnly || busy || probing) return
    if (baseUrlInvalid) {
      setProbeOutcome({ ok: false, message: t('models.testConnectionNeedsBaseUrl') })
      return
    }
    if (supportsRealConnectionTest && typeof ctx.connection?.rpc?.call === 'function') {
      if (previewInputBaseUrl.trim() === '') {
        setProbeOutcome({ ok: false, message: t('models.testConnectionNeedsBaseUrl') })
        return
      }
      const hasSavedKey = activeKeyState?.configured === true && keyRemoval === undefined
      const needsKey = keyValue === ''
        && !hasSavedKey
        && detectedNativeEnv === undefined
        && (!isDeclared || protocolNeedsKey(effectiveApi, previewInputBaseUrl))
      if (needsKey) {
        setProbeOutcome({ ok: false, message: t('models.testConnectionNeedsKey') })
        return
      }
      setProbing(true)
      setProbeOutcome(undefined)
      try {
        const response = await safeRpcCall<ConnectionTestValue>(() =>
          ctx.connection.rpc.call(SHELL_RPC_CHANNEL, 'models.test.connection', {
            provider: providerId,
            model: selectedTestModel,
            api: effectiveApi,
            baseURL: previewInputBaseUrl,
            ...(baseUrlUntouched ? { preserveBaseURL: true } : {}),
            ...(keyValue.length > 0 ? { apiKey: keyValue } : {}),
            ...(keyValue.length === 0 && hasSavedKey ? { credentialRef: keyRef } : {}),
          }))
        if (!response.ok) {
          setProbeOutcome({ ok: false, message: failureMessage(response) })
          return
        }
        if (!response.value.ok) {
          setProbeOutcome({ ok: false, message: response.value.error ?? t('common.requestFailed') })
          return
        }
        setProbeOutcome({
          ok: true,
          message: response.value.mode === 'stream'
            ? t('models.testConnectionStreamOk', { ms: response.value.latencyMs })
            : t('models.testConnectionJsonOk', { ms: response.value.latencyMs }),
        })
      } catch (error) {
        setProbeOutcome({ ok: false, message: error instanceof Error ? error.message : String(error) })
      } finally {
        setProbing(false)
      }
      return
    }
    const originalUrl = stringAt(fallbackRecord, 'baseURL') ?? row.entry.defaultBaseURL
    const plan = planLiveConnectionProbe({
      declared: isDeclared,
      providerId,
      baseURL: effectiveBaseUrl,
      api: effectiveApi,
      typedKey: keyValue,
      savedKeyConfigured: activeKeyState?.configured === true,
      clearingKey: keyRemoval !== undefined,
      urlUnchanged: endpointsMatch(effectiveBaseUrl, originalUrl, effectiveApi),
    })
    if (!plan.ok) {
      setProbeOutcome({
        ok: false,
        message: plan.reason === 'needs-key' ? t('models.testConnectionNeedsKey') : t('models.testConnectionNeedsBaseUrl'),
      })
      return
    }
    setProbing(true)
    setProbeOutcome(undefined)
    try {
      const response = await ctx.remote.llm.discoverModels(namespace.ns, plan.request)
      if (!response.ok) {
        setProbeOutcome({ ok: false, message: failureMessage(response) })
        return
      }
      setProbeOutcome({ ok: true, message: t('models.testConnectionOk', { count: response.value.length }) })
    } catch (error) {
      setProbeOutcome({ ok: false, message: error instanceof Error ? error.message : String(error) })
    } finally {
      setProbing(false)
    }
  }

  const submit = async (): Promise<void> => {
    if (readOnly || catalogBusy) return
    const currentSnapshot = store.getSnapshot()
    if (currentSnapshot.status !== 'ready' || currentSnapshot.refreshing || currentSnapshot.error !== null) return
    if (revisionChanged) { setFailure(text().conflict); return }
    if (keyFailure !== undefined || baseUrlInvalid) return
    if (modelFailure !== undefined) return
    if (node === undefined) return
    if (keyRemoval !== undefined && keyValue.length === 0 && keyRequiredAfterClear) {
      setFailure(t('models.keyRequired'))
      return
    }
    if (
      keyRemoval !== undefined
      && keyValue.length === 0
      && nativeEnvWouldReuseClearedKey(
        { ...row, apiKeyEnv: keyRemoval.ref, credential: activeKeyState },
        store.getSnapshot().rows,
        keyRemoval.ref,
      )
    ) {
      setFailure(t('models.keyClearSharedNative'))
      return
    }
    setBusy(true)
    setFailure(undefined)
    try {
      let next: ProfileDraft = { ...draft }
      if (normalizedDraftBaseUrl !== undefined) {
        next = schema.setPath(next, ['baseURL'], normalizedDraftBaseUrl) as ProfileDraft
      }
      if (keyRemoval !== undefined && keyValue.length === 0) {
        if (stringAt(next, 'apiKeyEnv') === keyRemoval.ref) {
          next = schema.deletePath(next, ['apiKeyEnv']) as ProfileDraft
        }
      } else if (
        isPiAi
        && stringAt(next, 'apiKeyEnv') === undefined
        && stringAt(fallbackRecord, 'apiKeyEnv') === undefined
        && keyValue.length > 0
      ) {
        next = schema.setPath(next, ['apiKeyEnv'], keyRef) as ProfileDraft
      }
      if (row.entry.settingsPath.length === 0 && node !== undefined) {
        const sectionError = schema.validate(node, next)
        if (sectionError !== undefined) {
          setFailure(sectionError)
          return
        }
      }
      if (keyRemoval !== undefined && keyRemoval.removed !== true && keyValue.length === 0) {
        const deleteVault = shouldDeleteCredentialOnClear(
          { ...row, apiKeyEnv: keyRemoval.ref, credential: activeKeyState },
          store.getSnapshot().rows,
        )
        if (deleteVault) {
          const unsetResult = await ctx.remote.credentials.unset(keyRemoval.ref)
          if (!unsetResult.ok) {
            setFailure(failureMessage(unsetResult))
            return
          }
        }
        setKeyRemoval({ ...keyRemoval, removed: true })
        setKeyState({ configured: false, writable: true })
      }
      const materializesNativeProfile = isPiAi
        && fallback === undefined
        && committedOriginal === undefined
        && Object.keys(next).length === 0
        && keyRemoval === undefined
      let ops: SettingsPathOpView[]
      if (materializesNativeProfile) {
        ops = [{ op: 'set', path: [...row.entry.settingsPath], value: {} }]
      } else {
        ops = pathOps(row.entry.settingsPath, committedOriginal, next)
      }
      if (ops.length > 0) {
        const response = await ctx.remote.settings.mutate(namespace.ns, ops, expectedRevision)
        const result = response
        if (!result.ok) {
          if (isSettingsConflict(result.error?.code)) setFailure(text().conflict)
          else setFailure(failureMessage(result))
          return
        }
        store.acceptNamespaceView(result.value)
        const nextCommitted = schema.getPath(result.value.user, row.entry.settingsPath)
        setCommittedOriginal(
          typeof nextCommitted === 'object' && nextCommitted !== null && !Array.isArray(nextCommitted)
            ? { ...(nextCommitted as Record<string, unknown>) }
            : undefined,
        )
        setExpectedRevision(result.value.revision)
        setDraft(next)
      }
      if (keyValue.length > 0) {
        const response = await ctx.remote.credentials.set(keyRef, keyValue)
        const result = response
        if (!result.ok) {
          setFailure(failureMessage(result))
          return
        }
      }
      setKeyDraft('')
      setKeyRemoval(undefined)
      onClose(true)
    } catch (error) {
      setFailure(error instanceof Error ? error.message : String(error))
    } finally {
      setBusy(false)
    }
  }

  if (node === undefined) {
    return (
      <Box className="models-editor">
        <Text size="1" color="red" className="models-warning">
          {t('models.pathUnresolvable', { ns: namespace.ns })}
        </Text>
      </Box>
    );
  }

  return (
    <Box className="models-editor">
      {hideTitle ? null : <Flex className="models-editor-header" align="baseline" gap="2">
        <Text size="2" weight="medium" className="models-editor-title">
          {targetLabel(row)}
        </Text>
      </Flex>}
      {oauthOnly && !allowExplicitKey
        ? <Text size="1" color="gray" className="models-hint">{t('models.keyOauthOnlyHint')}</Text>
        : <Flex direction="column" gap="2" className="models-field" minWidth="0">
        {oauthOnly ? <Text size="1" color="gray" className="models-hint">{t('models.keyOauthOverrideHint')}</Text> : null}
        <div className="models-field-head">
          <Text size="2" weight="medium" className="models-field-label">
            {text().apiKey}
          </Text>
          {canClearKey ? <Button
            variant="ghost"
            size="sm"
            className="models-button"
            onClick={() => {
              if (nativeEnvWouldReuseClearedKey(row, store.getSnapshot().rows, keyRef)) {
                setFailure(t('models.keyClearSharedNative'))
                return
              }
              setFailure(undefined)
              setKeyDraft('')
              setKeyRemoval({ ref: keyRef })
            }}>
            {t('models.keyClear')}
          </Button> : null}
        </div>
        <Input
          type={showKey && keyDraft.length > 0 ? 'text' : 'password'}
          autoComplete="new-password"
          className="models-input"
          value={keyDraft}
          placeholder={keyPlaceholder}
          aria-label={text().apiKey}
          aria-invalid={showKeyFailure !== undefined}
          disabled={readOnly || busy || keyLocked}
          trailing={keyDraft.length > 0 && !readOnly && !busy && !keyLocked
            ? <IconButton
              size="sm"
              label={showKey ? t('models.keyHide') : t('models.keyReveal')}
              aria-pressed={showKey}
              onClick={() => setShowKey((current) => !current)}>
              {showKey ? <EyeOffIcon size={14} /> : <EyeIcon size={14} />}
            </IconButton>
            : undefined}
          onChange={(value) => {
            setKeyDraft(value)
            if (value.trim().length > 0) setKeyRemoval(undefined)
          }} />
        {showKeyFailure === undefined
          ? keyRemoval !== undefined
            ? <Text size="1" color="gray" className="models-hint">{t('models.keyClearPending')}</Text>
            : activeKeyState?.configured === true && activeKeyState.masked !== undefined
              ? <Text size="1" color="gray" className="models-hint">{t('models.keySavedHint', { masked: activeKeyState.masked })}</Text>
              : detectedNativeEnv !== undefined
                ? <Text size="1" color="gray" className="models-hint">{t('models.keyEnvDetected', { env: detectedNativeEnv })}</Text>
                : primaryNativeEnv !== undefined
                  ? <Text size="1" color="gray" className="models-hint">{t('models.keyEnvMissing', { env: primaryNativeEnv })}</Text>
                  : null
          : <Notice tone="danger" className="models-warning">
          <>
            {showKeyFailure === 'keyBlank' ? text().keyBlank : text().keyIllegal}
          </>
        </Notice>}
      </Flex>}
      <details className="models-customized" open={isDeclared}>
        <summary className="models-customized-summary">
          {text().customized}
        </summary>
        <div className="models-customized-body">
          {isDeclared ? <Flex direction="column" gap="2" className="models-field" minWidth="0">
            <Text size="2" weight="medium" className="models-field-label">
              {text().displayName}
            </Text>
            <Input
              type="text"
              className="models-input"
              value={stringAt(draft, 'displayName') ?? ''}
              placeholder={stringAt(fallbackRecord, 'displayName') ?? providerId}
              aria-label={text().displayName}
              disabled={readOnly || busy}
              onChange={(value) => setField('displayName', value)} />
          </Flex> : null}
          <Flex direction="column" gap="2" className="models-field" minWidth="0">
            <Text size="2" weight="medium" className="models-field-label">
              {text().baseUrl}
            </Text>
            <Input
              type="text"
              className="models-input"
              value={rawBaseUrl}
              placeholder={
                row.entry.defaultBaseURL
                ?? (family === 'deepseek' ? text().baseUrlDeepseekPlaceholder : protocolBaseUrlPlaceholder(effectiveApi))
              }
              aria-label={text().baseUrl}
              aria-invalid={baseUrlInvalid}
              disabled={readOnly || busy}
              onChange={(value) => setField('baseURL', value)} />
            {baseUrlInvalid
              ? <Notice tone="danger" className="models-warning">{text().baseUrlInvalid}</Notice>
              : <Fragment>
                <Text size="1" color="gray" className="models-hint">
                  {baseUrlEnvText !== undefined
                    ? t('models.baseUrlEnvHint', { env: baseUrlEnvText })
                    : isPiAi
                      ? t(protocolBaseUrlHintKey(effectiveApi))
                      : text().baseUrlPlaceholder}
                </Text>
                {endpointPreview ? <Text size="1" color="gray" className="models-hint">
                  {t('models.effectiveEndpointPreview', { endpoint: endpointPreview })}
                </Text> : null}
              </Fragment>}
          </Flex>
          {isPiAi && isDeclared ? <Flex direction="column" gap="2" className="models-field" minWidth="0">
            <Text size="2" weight="medium" className="models-field-label">
              {text().protocol}
            </Text>
            <Select
              value={stringAt(draft, 'api') ?? ''}
              options={[
                ...(stringAt(draft, 'api') === undefined ? [{ value: '', label: text().protocolUnset }] : []),
                ...protocolOrder(protocols).map<SelectOption>((value) => ({ value, label: protocolLabel(value) })),
              ]}
              onChange={(value) => setField('api', value)}
              disabled={readOnly || busy}
              aria-label={text().protocol}
              placeholder={text().protocolUnset} />
          </Flex> : null}
          {isPiAi ? <Flex direction="column" gap="2" className="models-field" minWidth="0">
            <Text size="2" weight="medium" className="models-field-label">
              {t('models.cacheRetention')}
            </Text>
            <Select
              value={draftCacheRetention ?? ''}
              options={[
                { value: '', label: t('models.cacheRetentionDefault') },
                { value: 'none', label: t('models.cacheRetentionNone') },
                { value: 'short', label: t('models.cacheRetentionShort') },
                ...(showLongCacheOption ? [{ value: 'long', label: t('models.cacheRetentionLong') }] : []),
              ]}
              onChange={(value) => setField('cacheRetention', value)}
              disabled={readOnly || busy}
              aria-label={t('models.cacheRetention')} />
          </Flex> : null}
          {isPiAi ? <Flex align="center" gap="2" wrap="wrap">
            {supportsRealConnectionTest ? <Select
              value={selectedTestModel}
              options={availableTestModelIds.map<SelectOption>((id) => ({ value: id, label: id }))}
              onChange={setSelectedTestModelDraft}
              disabled={readOnly || busy || probing}
              aria-label={t('models.testConnectionModel')} /> : null}
            <Button
              variant="secondary"
              size="sm"
              className="models-button"
              data-testid="dsh-models-test-connection"
              disabled={readOnly || busy || probing}
              onClick={() => void testConnection()}>
              {probing ? <Fragment>
                <ActivityDots />
                {t('models.testingConnection')}
              </Fragment> : t('models.testConnection')}
            </Button>
          </Flex> : null}
          {probeOutcome !== undefined ? <Notice tone={probeOutcome.ok ? 'success' : 'danger'} className="models-warning">
            {probeOutcome.message}
          </Notice> : null}
          <ModelListEditor
            ctx={ctx}
            models={models}
            settingsNs={namespace.ns}
            provider={providerId}
            baseURL={effectiveBaseUrl}
            api={effectiveApi}
            apiKey={keyValue.length > 0 ? keyValue : undefined}
            family={family === 'unknown' ? 'other' : family}
            catalogBacked={isPiAi && !isDeclared}
            onRestoreDefaults={isPiAi && !isDeclared && models.length > 0
              ? () => setDraft((current) => schema.deletePath(current, ['models']) as ProfileDraft)
              : undefined}
            disabled={readOnly || busy}
            onBusyChange={setCatalogBusy}
            onChange={setModels}
            t={text()} />
        </div>
      </details>
      {failure !== undefined || revisionChanged ? <Notice tone="danger" className="models-warning">
        <>
          {failure ?? text().conflict}
        </>
      </Notice> : null}
      {modelFailureText !== null ? <Notice tone="danger" className="models-warning">
        <>
          {modelFailureText}
        </>
      </Notice> : null}
      <Flex className="models-editor-actions" gap="2" justify="end">
        <Button
          variant="secondary"
          className="models-button"
          disabled={busy}
          onClick={() => onClose(false)}>
          {text().cancel}
        </Button>
        <Button
          variant="primary"
          className="models-button models-button-primary"
          disabled={readOnly || busy || catalogBusy || !sourceVerified || keyFailure !== undefined || modelFailure !== undefined || baseUrlInvalid || (keyRemoval !== undefined && keyValue.length === 0 && keyRequiredAfterClear)}
          onClick={() => void submit()}>
          {busy ? <Fragment>
            <ActivityDots />
            {text().saving}
          </Fragment> : t('common.save')}
        </Button>
      </Flex>
    </Box>
  );
}

/* 添加接口卡。面向不懂配置的作者:只问 API 地址、密钥、协议,连接后由
   端点与 models.dev 给出模型及参数,不需要手填模型 id 或容量。连接失败
   或端点不返回列表时提供手填模型名称的兜底。 */
export function CustomProviderCard(props: {
  ctx: ShellContext
  store: Store
  protocols: string[]
  taken: string[]
  readOnly: boolean
  onClose(changed: boolean, note?: string): void
}): ReactNode {
  const { ctx, store, protocols, taken, readOnly, onClose } = props
  const piAiNamespace = ctx.configForms.describe().getSnapshot().view?.namespaces.find((view) => view.ns === 'llm-pi-ai')
  const revision = piAiNamespace?.revision ?? 0
  const ordered = protocolOrder(protocols)
  const [baseURL, setBaseURL] = useState('')
  const [keyDraft, setKeyDraft] = useState('')
  const [showKey, setShowKey] = useState(false)
  const [protocol, setProtocol] = useState<string>(ordered[0] ?? '')
  const [displayName, setDisplayName] = useState('')
  const [candidates, setCandidates] = useState<DiscoveredModelView[] | undefined>(undefined)
  const [picked, setPicked] = useState<Set<string>>(() => new Set())
  const [filter, setFilter] = useState('')
  const [visibleCandidates, setVisibleCandidates] = useState(CANDIDATE_PAGE_SIZE)
  /* 连接失败或端点返回空列表后给出手动兜底输入。 */
  const [manual, setManual] = useState(false)
  const [manualIds, setManualIds] = useState('')
  const [manualFocus] = useState(() => ({ pending: false }))
  const [connecting, setConnecting] = useState(false)
  const [saving, setSaving] = useState(false)
  const [failure, setFailure] = useState<string | undefined>(undefined)
  /* 首次保存前钉住路由:成功后重试必须沿用同一路由,而不是按已变新的
     taken 重新派生。credentialStored/profileStored 让重试从失败的步骤续跑。 */
  const [pinnedRoute, setPinnedRoute] = useState<string | undefined>(undefined)
  const [credentialStored, setCredentialStored] = useState(false)
  const [profileStored, setProfileStored] = useState(false)

  const keyFailure = apiKeyFailure(keyDraft)
  const keyValue = keyDraft.trim()
  const baseUrlValid = isValidEndpointBaseURL(baseURL, protocol)
  const keyRequired = protocolNeedsKey(protocol, baseURL)
  const keyMissing = keyRequired && keyValue === ''
  const connectionValid = baseUrlValid && keyFailure === undefined && !keyMissing && (ordered.length === 0 || protocol.trim() !== '')
  const busy = connecting || saving
  /* 本机/局域网地址没有可读的站名;显示名退到带端口的本地化文案。 */
  const defaultName = (normalized: string): string => {
    const name = deriveDisplayName(normalized)
    if (name !== undefined) return name
    let port = ''
    try { port = new URL(normalized).port } catch { /* 解析不出就按无端口 */ }
    return port === '' ? text().localServiceNoPort : text().localService(port)
  }
  const filtered = candidates === undefined ? [] : candidates.filter((candidate) => {
    const needle = filter.trim().toLowerCase()
    if (needle === '') return true
    const name = typeof candidate.name === 'string' ? candidate.name : ''
    return candidate.id.toLowerCase().includes(needle) || name.toLowerCase().includes(needle)
  })
  const manualList = parseModelIds(manualIds)
  const extraManualIds = manual ? manualList.filter((id) => candidates === undefined || !picked.has(id)) : []
  const pickedCount = (candidates === undefined ? 0 : picked.size) + extraManualIds.length

  /* 改连接三件套就作废已取回的清单:候选属于旧的地址/密钥/协议组合。 */
  const dropCandidates = (): void => {
    if (candidates === undefined) return
    setCandidates(undefined)
    setPicked(new Set())
    setFilter('')
    setVisibleCandidates(CANDIDATE_PAGE_SIZE)
    setManual(false)
  }
  const editConnection = (setter: (value: string) => void) => (value: string): void => {
    setter(value)
    dropCandidates()
    setFailure(undefined)
    setPinnedRoute(undefined)
    setCredentialStored(false)
    setProfileStored(false)
  }

  const showFailure = (message: string, code?: string): void => {
    switch (discoveryFailureKind(message, code)) {
      case 'key': setFailure(text().connectKey); break
      case 'address': setFailure(text().connectAddress); break
      case 'network': setFailure(text().connectNetwork); break
      case 'unsupported': setFailure(text().fetchUnsupported); break
      default: setFailure(text().connectFailed(message))
    }
    setManual(true)
  }

  const readLatestState = async (refreshRemote: boolean): Promise<{
    revision: number
    liveTaken: string[]
    allTaken: string[]
    explicitUsedRefs: Set<string>
  }> => {
    const liveSet = new Set<string>()
    const explicitUsedRefs = new Set<string>()
    const collectProvidersMap = (nsView: SettingsNamespaceView | undefined) => {
      for (const layer of [nsView?.user, nsView?.value]) {
        if (!layer || typeof layer !== 'object' || Array.isArray(layer)) continue
        const providers = (layer as Record<string, unknown>)['providers']
        if (!providers || typeof providers !== 'object' || Array.isArray(providers)) continue
        for (const [id, entry] of Object.entries(providers as Record<string, unknown>)) {
          liveSet.add(id)
          if (entry && typeof entry === 'object' && !Array.isArray(entry)) {
            const env = (entry as Record<string, unknown>)['apiKeyEnv']
            explicitUsedRefs.add(typeof env === 'string' && env.length > 0 ? env : deriveKeyRef(id))
          }
        }
      }
    }
    const snap = typeof store.getSnapshot === 'function' ? store.getSnapshot() : undefined
    if (snap) {
      for (const row of snap.rows) {
        const id = providerIdOf(row.entry)
        liveSet.add(id)
        explicitUsedRefs.add(row.apiKeyEnv ?? deriveKeyRef(id))
      }
      collectProvidersMap(snap.namespaces.get('llm-pi-ai'))
    }
    const describeNs = ctx.configForms.describe().getSnapshot().view?.namespaces.find((view) => view.ns === 'llm-pi-ai')
    collectProvidersMap(describeNs)
    if (refreshRemote && typeof ctx.remote.llm?.listConfigurableProviders === 'function') {
      try {
        const listed = await ctx.remote.llm.listConfigurableProviders()
        if (listed.ok) {
          for (const entry of listed.value) {
            const id = providerIdOf(entry)
            liveSet.add(id)
          }
        }
      } catch { /* 刷新失败仍沿用本地已知快照 */ }
    }
    const allTaken = [...new Set([...taken, ...liveSet])]
    return {
      revision: describeNs?.revision ?? revision,
      liveTaken: [...liveSet],
      allTaken,
      explicitUsedRefs,
    }
  }

  const connect = async (): Promise<void> => {
    if (readOnly || busy || !connectionValid) return
    const keepVerbatim = baseURL.trim().endsWith('#')
    const normalized = normalizeBaseURL(baseURL, protocol)
    setBaseURL(keepVerbatim ? `${normalized}#` : normalized)
    setConnecting(true)
    setFailure(undefined)
    try {
      const response = await ctx.remote.llm.discoverModels('llm-pi-ai', {
        baseURL: normalized,
        api: protocol,
        ...(keyValue.length > 0 ? { apiKey: keyValue } : {}),
      })
      const result = response
      if (!result.ok) {
        showFailure(result.error?.message ?? '', result.error?.code)
        return
      }
      if (!Array.isArray(result.value) || result.value.length === 0) {
        setFailure(text().connectAddress)
        setManual(true)
        return
      }
      setCandidates(result.value)
      setPicked(result.value.length <= 20 ? new Set(result.value.map((candidate) => candidate.id)) : new Set())
      setVisibleCandidates(CANDIDATE_PAGE_SIZE)
      setManual(false)
      setDisplayName((current) => (current.trim() === '' ? defaultName(normalized) : current))
    } catch (error) {
      const code = typeof (error as { code?: unknown }).code === 'string' ? (error as { code: string }).code : undefined
      showFailure(error instanceof Error ? error.message : String(error), code)
    } finally {
      setConnecting(false)
    }
  }

  const save = async (): Promise<void> => {
    if (readOnly || busy || !connectionValid || pickedCount === 0) return
    const normalized = normalizeBaseURL(baseURL, protocol)
    setSaving(true)
    setFailure(undefined)
    try {
      const discoveredModels = candidates === undefined
        ? []
        : candidates.filter((candidate) => picked.has(candidate.id)).map((candidate) => {
            const model: Record<string, unknown> = { id: candidate.id }
            if (typeof candidate.name === 'string' && candidate.name !== candidate.id) model['name'] = candidate.name
            if (typeof candidate.contextWindow === 'number') model['contextWindow'] = candidate.contextWindow
            if (typeof candidate.maxTokens === 'number') model['maxTokens'] = candidate.maxTokens
            const input = candidate['inputModalities']
            if (Array.isArray(input)) {
              const kinds = input.filter((kind): kind is 'text' | 'image' => kind === 'text' || kind === 'image')
              if (kinds.length > 0) model['input'] = kinds
            }
            if (candidate['reasoningEfforts'] !== undefined) {
              model['reasoningEfforts'] = candidate['reasoningEfforts']
            }
            return model
          })
      const seenIds = new Set(discoveredModels.map((model) => model['id'] as string))
      const manualAdditions = manual
        ? manualList.filter((id) => !seenIds.has(id)).map((id) => ({ id }))
        : []
      let models: Record<string, unknown>[] = [...discoveredModels, ...manualAdditions]
      const ids = models.map((model) => model['id'] as string)
      const catalogRoute = pinnedRoute ?? deriveRoute(normalized, taken)
      /* models.dev 补空字段;限定前端等待上限,超时或失败时仍应用文档家族推理档位兜底,不阻塞保存。 */
      let lookedUp: Record<string, CatalogFacts> = {}
      try {
        const answer = await lookupCatalogFacts(ctx, catalogRoute, ids, { timeoutMs: AUTO_LOOKUP_TIMEOUT_MS })
        lookedUp = answer.facts
      } catch { /* 补全失败不挡保存 */ }
      models = models.map((model) => {
        const facts = lookedUp[model['id'] as string] ?? {}
        const { patch } = catalogFill(model, 'pi-ai', protocol, facts)
        return Object.keys(patch).length > 0 ? { ...model, ...patch } : model
      })

      /* 读取最新已占路由放在 catalog 查询之后,避免长达 15s 的查询窗口内发生并发写入或覆盖保留密钥。 */
      const latest = await readLatestState(!credentialStored)
      let route = pinnedRoute !== undefined && (!latest.liveTaken.includes(pinnedRoute) || credentialStored)
        ? pinnedRoute
        : deriveRoute(normalized, latest.allTaken)
      if (pinnedRoute === undefined || (!credentialStored && latest.liveTaken.includes(pinnedRoute))) {
        const blocked = new Set(latest.allTaken)
        for (;;) {
          const candidateRef = deriveKeyRef(route)
          let refInVault = false
          if (!latest.explicitUsedRefs.has(candidateRef) && typeof ctx.remote.credentials.describe === 'function') {
            try {
              const described = await ctx.remote.credentials.describe([candidateRef])
              if (described.ok && described.value[candidateRef]?.configured === true) refInVault = true
            } catch { /* 忽略预检失败 */ }
          }
          if (!latest.explicitUsedRefs.has(candidateRef) && !refInVault) break
          blocked.add(route)
          const next = deriveRoute(normalized, [...blocked])
          if (next === route) break
          route = next
        }
      }
      if (route !== pinnedRoute) setPinnedRoute(route)
      const name = displayName.trim() || defaultName(normalized) || route
      const keyRef = deriveKeyRef(route)
      let keyExistedBefore = false
      let wroteCredentialNow = false
      /* 密钥先写:settings.mutate 触发 settings/document-updated,模型目录随
         之刷新;密钥必须在此之前落库,否则目录把这条路由看成缺凭据。 */
      if (!credentialStored) {
        if (typeof ctx.remote.credentials.describe === 'function') {
          try {
            const described = await ctx.remote.credentials.describe([keyRef])
            if (described.ok && described.value[keyRef]?.configured === true) {
              keyExistedBefore = true
            }
          } catch { /* 忽略预检失败 */ }
        }
        const credential = await ctx.remote.credentials.set(keyRef, keyValue.length > 0 ? keyValue : NO_KEY_PLACEHOLDER)
        if (!credential.ok) {
          setFailure(failureMessage(credential))
          return
        }
        wroteCredentialNow = true
        setCredentialStored(true)
      }
      if (!profileStored) {
        const profile: Record<string, unknown> = {
          api: protocol,
          baseURL: normalized,
          models,
          ...(protocolSupportsLongCacheRetention(protocol) ? { cacheRetention: 'long' } : {}),
          displayName: name,
          apiKeyEnv: keyRef,
        }
        const response = await ctx.remote.settings.mutate(
          'llm-pi-ai',
          [{ op: 'set', path: ['providers', route], value: profile }],
          latest.revision,
        )
        const result = response
        if (!result.ok) {
          if (isSettingsConflict(result.error?.code)) {
            if (typeof store.load === 'function') {
              await store.load().catch(() => undefined)
            }
            const after = await readLatestState(true)
            if (after.allTaken.includes(route)) {
              if (wroteCredentialNow && !keyExistedBefore && !after.explicitUsedRefs.has(keyRef) && typeof ctx.remote.credentials.unset === 'function') {
                await ctx.remote.credentials.unset(keyRef).catch(() => undefined)
              }
              setPinnedRoute(undefined)
              setCredentialStored(false)
            }
            setFailure(text().conflict)
          } else {
            setFailure(failureMessage(result))
          }
          return
        }
        store.acceptNamespaceView(result.value)
        setProfileStored(true)
      }
      onClose(true, text().addedNote(name, ids.length))
    } catch (error) {
      setFailure(error instanceof Error ? error.message : String(error))
    } finally {
      setSaving(false)
    }
  }

  const togglePick = (id: string): void => {
    setPicked((current) => {
      const next = new Set(current)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }
  const filteredPicked = filtered.length > 0 && filtered.every((candidate) => picked.has(candidate.id))
  const toggleFiltered = (): void => {
    setPicked((current) => {
      const next = new Set(current)
      if (filteredPicked) for (const candidate of filtered) next.delete(candidate.id)
      else for (const candidate of filtered) next.add(candidate.id)
      return next
    })
  }
  const many = candidates !== undefined && candidates.length > 20
  const manualInputBlock = (
    <Flex direction="column" gap="2" className="models-field" minWidth="0">
      <Text size="2" weight="medium" className="models-field-label">
        {text().manualModels}
      </Text>
      <Input
        ref={(node) => {
          if (node && manualFocus.pending) {
            manualFocus.pending = false
            node.focus()
          }
        }}
        type="text"
        className="models-input"
        value={manualIds}
        aria-label={text().manualModels}
        disabled={readOnly || busy}
        onChange={setManualIds} />
      <Text size="1" color="gray" className="models-hint">
        {text().manualModelsHint}
      </Text>
    </Flex>
  )

  return (
    <Box className="models-editor" data-testid="dsh-models-add-endpoint">
      <Flex className="models-editor-header" align="baseline" gap="2">
        <Text size="2" weight="medium" className="models-editor-title">
          {text().addEndpoint}
        </Text>
      </Flex>
      <Flex direction="column" gap="2" className="models-field" minWidth="0">
        <Text size="2" weight="medium" className="models-field-label">
          {text().baseUrl}
        </Text>
        <Input
          type="text"
          className="models-input"
          value={baseURL}
          placeholder={protocolBaseUrlPlaceholder(protocol)}
          aria-label={text().baseUrl}
          disabled={readOnly || busy}
          onChange={editConnection(setBaseURL)} />
        <Text size="1" color="gray" className="models-hint">
          {t(protocolBaseUrlHintKey(protocol))}
        </Text>
        {effectiveEndpointPreview(baseURL, protocol) ? <Text size="1" color="gray" className="models-hint">
          {t('models.effectiveEndpointPreview', { endpoint: effectiveEndpointPreview(baseURL, protocol) })}
        </Text> : null}
      </Flex>
      <Flex direction="column" gap="2" className="models-field" minWidth="0">
        <Text size="2" weight="medium" className="models-field-label">
          {text().apiKey}
        </Text>
        <Input
          type={showKey && keyDraft.length > 0 ? 'text' : 'password'}
          autoComplete="new-password"
          className="models-input"
          value={keyDraft}
          placeholder={text().apiKeyPlaceholder}
          aria-label={text().apiKey}
          aria-invalid={keyFailure !== undefined}
          disabled={readOnly || busy}
          trailing={keyDraft.length > 0 && !readOnly && !busy
            ? <IconButton
              size="sm"
              label={showKey ? t('models.keyHide') : t('models.keyReveal')}
              aria-pressed={showKey}
              onClick={() => setShowKey((current) => !current)}>
              {showKey ? <EyeOffIcon size={14} /> : <EyeIcon size={14} />}
            </IconButton>
            : undefined}
          onChange={editConnection(setKeyDraft)} />
        {keyFailure === undefined
          ? <Text size="1" color="gray" className="models-hint">
            {keyRequired ? t('models.keyRequired') : text().keyHint}
          </Text>
          : <Notice tone="danger" className="models-warning">
          <>
            {keyFailure === 'keyBlank' ? text().keyBlank : text().keyIllegal}
          </>
        </Notice>}
      </Flex>
      <Flex direction="column" gap="2" className="models-field" minWidth="0">
        <Text size="2" weight="medium" className="models-field-label">
          {text().protocol}
        </Text>
        <Select
          value={protocol}
          options={ordered.map<SelectOption>((value) => ({ value, label: protocolLabel(value) }))}
          onChange={editConnection(setProtocol)}
          disabled={readOnly || busy}
          aria-label={text().protocol} />
      </Flex>
      {failure !== undefined ? <Notice tone="danger" className="models-warning">
        <>
          {failure}
        </>
      </Notice> : null}
      {manual && candidates === undefined ? manualInputBlock : null}
      {candidates === undefined ? null : <Fragment>
        <Text size="2" weight="medium" className="models-field-label">
          {text().foundModels(candidates.length)}
        </Text>
        {many ? <Text size="1" color="gray" className="models-hint">
          {text().manyModelsHint}
        </Text> : null}
        {candidates.length > 12 ? <Flex align="center" gap="2" className="models-pick-tools">
          <Input
            type="text"
            className="models-input"
            value={filter}
            aria-label={text().filterModels}
            disabled={readOnly || busy}
            onChange={(value) => { setFilter(value); setVisibleCandidates(CANDIDATE_PAGE_SIZE) }} />
          <Button
            variant="secondary"
            size="sm"
            className="models-button"
            disabled={readOnly || busy}
            onClick={toggleFiltered}>
            {filteredPicked ? text().candidateDeselectAll : text().candidateSelectAll}
          </Button>
        </Flex> : null}
        <Flex asChild direction="column" gap="1" m="0" p="0">
          <ul className="models-candidate-list models-pick-list">
          {filtered.slice(0, visibleCandidates).map((candidate) => <li key={candidate.id} className="models-candidate">
            <Flex className="models-candidate-label" align="center" gap="2">
              <Checkbox
                id={`model-pick-${candidate.id}`}
                checked={picked.has(candidate.id)}
                disabled={readOnly || busy}
                onCheckedChange={() => togglePick(candidate.id)} />
              <Text as="label" htmlFor={`model-pick-${candidate.id}`} size="2" weight="medium" className="models-candidate-id">
                {candidate.id}
              </Text>
              {typeof candidate.name === 'string' && candidate.name !== candidate.id ? <Badge tone="neutral" className="models-candidate-name">
                {candidate.name}
              </Badge> : null}
            </Flex>
          </li>)}
          </ul>
        </Flex>
        {filtered.length > visibleCandidates ? <Button
          variant="ghost"
          size="sm"
          className="models-button"
          disabled={readOnly || busy}
          onClick={() => setVisibleCandidates((count) => count + CANDIDATE_PAGE_SIZE)}>
          {text().showMoreCandidates(visibleCandidates, filtered.length)}
        </Button> : null}
        {manual ? manualInputBlock : <Button
          variant="ghost"
          size="sm"
          className="models-button models-manual-toggle"
          disabled={readOnly || busy}
          onClick={() => {
            manualFocus.pending = true
            setManual(true)
          }}>
          {text().manualMore}
        </Button>}
      </Fragment>}
      {candidates !== undefined || manual ? <Flex direction="column" gap="2" className="models-field" minWidth="0">
        <Text size="2" weight="medium" className="models-field-label">
          {text().displayName}
        </Text>
        <Input
          type="text"
          className="models-input"
          value={displayName}
          placeholder={baseURL.trim() === '' ? text().displayName : defaultName(normalizeBaseURL(baseURL, protocol))}
          aria-label={text().displayName}
          disabled={readOnly || busy}
          onChange={setDisplayName} />
      </Flex> : null}
      <Flex className="models-editor-actions" gap="2" justify="end">
        <Button
          variant="secondary"
          className="models-button"
          disabled={busy}
          onClick={() => onClose(false)}>
          {text().cancel}
        </Button>
        {candidates !== undefined ? <Button
          variant="primary"
          className="models-button models-button-primary"
          disabled={readOnly || busy || !connectionValid || pickedCount === 0}
          onClick={() => void save()}>
          {saving ? <Fragment>
            <ActivityDots />
            {text().saving}
          </Fragment> : t('common.save')}
        </Button> : <Fragment>
          {/* 手动兜底仍留在连接步:连接是次要的重试入口,保存是主操作。 */}
          {manual ? <Button
            variant="secondary"
            className="models-button"
            disabled={readOnly || busy || !connectionValid}
            onClick={() => void connect()}>
            {connecting ? <Fragment>
              <ActivityDots />
              {text().connecting}
            </Fragment> : text().connect}
          </Button> : null}
          {manual ? <Button
            variant="primary"
            className="models-button models-button-primary"
            disabled={readOnly || busy || !connectionValid || pickedCount === 0}
            onClick={() => void save()}>
            {saving ? <Fragment>
              <ActivityDots />
              {text().saving}
            </Fragment> : t('common.save')}
          </Button> : <Button
            variant="primary"
            className="models-button models-button-primary"
            disabled={readOnly || busy || !connectionValid}
            onClick={() => void connect()}>
            {connecting ? <Fragment>
              <ActivityDots />
              {text().connecting}
            </Fragment> : text().connect}
          </Button>}
        </Fragment>}
      </Flex>
    </Box>
  );
}
