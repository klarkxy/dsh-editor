/**
 * MCP server management settings section (`「MCP 服务」`).
 *
 * Joins the host `mcp-manager` settings namespace with live runtime status from
 * `remote.mcpManager.watch()`, and supports adding, editing, toggling, probing,
 * restarting, and deleting MCP servers using「原稿」design primitives.
 */
import { useEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from 'react'
import type {
  McpManagedServerStatus,
  McpOAuthAttemptView,
  McpProbeResult,
} from '../dsh-compat.ts'
import {
  Badge,
  Box,
  Button,
  ConfirmDialog,
  Dialog,
  EmptyState,
  Field,
  Flex,
  Input,
  Notice,
  SegmentedControl,
  Spinner,
  Switch,
  SwitchControl,
  Text,
  TextArea,
} from '../ui/index.ts'
import { SettingsGroup } from './settings-layout.tsx'
import { ActivitySkeleton } from './ui/index.ts'
import type { ShellContext } from './shared.ts'
import { t, useLocale } from '../i18n/index.ts'
import {
  McpStore,
  draftFromServerRow,
  emptyMcpFormDraft,
  failureMessage,
  isSettingsConflictCode,
  summarizeMcpServerRow,
  validateMcpFormDraft,
  type McpFormField,
  type McpServerFormDraft,
  type McpServerRow,
  type McpSnapshot,
  type McpTransport,
} from './settings-mcp-store.ts'

export type McpStatusBadge = {
  tone: 'neutral' | 'accent' | 'success' | 'warning' | 'danger'
  label: string
  spinning?: boolean
  detail?: string
}

export function statusPresentation(
  status: McpManagedServerStatus,
  authorization?: McpOAuthAttemptView,
): McpStatusBadge {
  switch (status.state) {
    case 'connected':
      return {
        tone: 'success',
        label: status.toolCount === 1
          ? t('mcp.statusConnectedOne')
          : t('mcp.statusConnected', { count: status.toolCount }),
      }
    case 'connecting':
      return {
        tone: 'accent',
        spinning: true,
        label: status.attempt > 0
          ? t('mcp.statusConnectingAttempt', { attempt: status.attempt })
          : t('mcp.statusConnecting'),
      }
    case 'reconnecting':
      return {
        tone: 'warning',
        spinning: true,
        label: t('mcp.statusReconnecting', { attempt: status.attempt, max: status.maxAttempts }),
        detail: status.lastError,
      }
    case 'waiting-credentials':
      return {
        tone: 'warning',
        label: t('mcp.statusWaitingCredentials'),
        detail: status.lastError,
      }
    case 'waiting-authorization': {
      const errorText = status.lastError?.trim() || authorization?.lastError?.trim()
      const detail = errorText
        ? (status.reason ? `${errorText} (${status.reason})` : errorText)
        : (status.reason
            ? `${t('mcp.statusWaitingAuthorizationHint')} (${status.reason})`
            : t('mcp.statusWaitingAuthorizationHint'))
      return {
        tone: 'warning',
        label: t('mcp.statusWaitingAuthorization'),
        detail,
      }
    }
    case 'disabled':
      return {
        tone: 'neutral',
        label: t('mcp.statusDisabled'),
      }
    case 'closed': {
      const detail = status.result.cleanupError
        ?? (!status.result.closeConfirmed ? t('mcp.cleanupUnconfirmed') : undefined)
      return {
        tone: 'neutral',
        label: t('mcp.statusClosed'),
        ...(detail ? { detail } : {}),
      }
    }
    case 'failed': {
      if (status.reason === 'load') {
        return { tone: 'danger', label: t('mcp.statusFailedLoad'), detail: status.lastError }
      }
      if (status.reason === 'cleanup') {
        const detail = status.result.cleanupError
          ?? (!status.result.closeConfirmed ? t('mcp.cleanupUnconfirmed') : undefined)
        return { tone: 'danger', label: t('mcp.statusFailedCleanup'), ...(detail ? { detail } : {}) }
      }
      return {
        tone: 'danger',
        label: t('mcp.statusFailed'),
        ...(status.lastError ? { detail: status.lastError } : {}),
      }
    }
    default: {
      const unknown = status as { state?: unknown; lastError?: unknown }
      const stateName = typeof unknown?.state === 'string' && unknown.state.length > 0 ? unknown.state : undefined
      const lastError = typeof unknown?.lastError === 'string' && unknown.lastError.trim().length > 0
        ? unknown.lastError.trim()
        : undefined
      const detail = lastError ?? stateName
      return {
        tone: 'neutral',
        label: t('mcp.statusUnknown'),
        ...(detail ? { detail } : {}),
      }
    }
  }
}

function sourceBadgeLabel(row: McpServerRow): string | null {
  if (row.source === 'base') return t('mcp.sourceBase')
  if (row.source === 'plugin') return t('mcp.sourcePlugin')
  if (row.source === 'retained') return t('mcp.sourceRetained')
  return null
}

function ProbeNotice(props: {
  result: McpProbeResult
  onDismiss(): void
}): ReactNode {
  const { result } = props
  if (result.ok) {
    const serverSuffix = result.serverInfo
      ? t('mcp.probeSuccessServer', { server: `${result.serverInfo.name} ${result.serverInfo.version}`.trim() })
      : ''
    const title = `${t('mcp.probeSuccess', { ms: result.durationMs, count: result.toolNames.length })}${serverSuffix}`
    const cleanupWarn = result.cleanupError ?? (!result.closeConfirmed ? t('mcp.cleanupUnconfirmed') : undefined)
    return (
      <Notice
        tone="success"
        title={title}
        onDismiss={props.onDismiss}
        dismissLabel={t('common.close')}
        className="dsh-mcp-probe-notice">
        <Flex direction="column" gap="1">
          {result.toolNames.length > 0 ? (
            <Text size="1" className="dsh-mcp-probe-tools">
              {t('mcp.probeToolsList')}: {result.toolNames.join(', ')}
            </Text>
          ) : (
            <Text size="1" color="gray">{t('mcp.probeNoTools')}</Text>
          )}
          {result.truncated ? <Text size="1" color="gray">{t('mcp.probeToolsTruncated')}</Text> : null}
          {cleanupWarn ? <Text size="1" color="red">{t('mcp.probeCleanupWarn', { message: cleanupWarn })}</Text> : null}
        </Flex>
      </Notice>
    )
  }

  const stage = result.stage === 'connect' ? t('mcp.probeStageConnect') : t('mcp.probeStageList')
  const cleanupWarn = result.cleanupError ?? (!result.closeConfirmed ? t('mcp.cleanupUnconfirmed') : undefined)
  return (
    <Notice
      tone="danger"
      title={t('mcp.probeFailure', { stage, ms: result.durationMs, message: result.message })}
      onDismiss={props.onDismiss}
      dismissLabel={t('common.close')}
      className="dsh-mcp-probe-notice">
      {cleanupWarn ? <Text size="1">{t('mcp.probeCleanupWarn', { message: cleanupWarn })}</Text> : null}
    </Notice>
  )
}

export function McpServerRowView(props: {
  row: McpServerRow
  authorization?: McpOAuthAttemptView
  toggling: boolean
  probing: boolean
  restarting: boolean
  probeOutcome?: { ok: true; result: McpProbeResult } | { ok: false; message: string }
  onToggle(enabled: boolean): void
  onProbe(): void
  onRestart(): void
  onEdit(): void
  onDelete(): void
  onDismissProbe(): void
}): ReactNode {
  const { row } = props
  const statusInfo = statusPresentation(row.status, props.authorization)
  const detailText = statusInfo.detail ?? (props.authorization?.lastError?.trim() || undefined)
  const detailColor = statusInfo.tone === 'warning'
    ? 'amber'
    : (statusInfo.tone === 'danger' ? 'red' : 'gray')
  const summary = summarizeMcpServerRow(row)
  const sourceBadge = sourceBadgeLabel(row)
  const transportLabel = row.config
    ? (row.config.transport === 'streamable-http' ? t('mcp.transportHttp') : t('mcp.transportStdio'))
    : null
  const busy = props.toggling || props.probing || props.restarting

  return (
    <li className="dsh-mcp-row" data-testid={`dsh-mcp-row-${row.name}`}>
      <div className="dsh-mcp-row__main">
        <div className="dsh-mcp-row__info">
          <Flex className="dsh-mcp-row__head" align="center" gap="2" wrap="wrap">
            <Text size="2" weight="medium" className="dsh-mcp-row__name">{row.name}</Text>
            {transportLabel ? <Badge tone="neutral">{transportLabel}</Badge> : null}
            {sourceBadge ? <Badge tone="neutral">{sourceBadge}</Badge> : null}
            <Badge tone={statusInfo.tone} className="dsh-mcp-status-badge">
              {statusInfo.spinning ? <Spinner /> : null}
              <span>{statusInfo.label}</span>
            </Badge>
          </Flex>
          {summary ? (
            <Text as="p" size="1" color="gray" className="dsh-mcp-row__summary" title={summary}>
              {summary}
            </Text>
          ) : null}
          {detailText ? (
            <Text as="p" size="1" color={detailColor} className="dsh-mcp-row__detail">
              {detailText}
            </Text>
          ) : null}
        </div>
        <div className="dsh-mcp-row__actions">
          {row.controllable ? (
            <>
              <Button
                type="button"
                variant="secondary"
                size="sm"
                data-testid={`dsh-mcp-probe-${row.name}`}
                loading={props.probing}
                disabled={busy}
                onClick={props.onProbe}>
                {props.probing ? t('mcp.probing') : t('mcp.probe')}
              </Button>
              <Button
                type="button"
                variant="secondary"
                size="sm"
                data-testid={`dsh-mcp-restart-${row.name}`}
                loading={props.restarting}
                disabled={busy || row.status.state === 'disabled'}
                onClick={props.onRestart}>
                {props.restarting ? t('mcp.restarting') : t('mcp.restart')}
              </Button>
            </>
          ) : null}
          {row.editable ? (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              data-testid={`dsh-mcp-edit-${row.name}`}
              aria-label={t('mcp.editAria', { name: row.name })}
              disabled={busy}
              onClick={props.onEdit}>
              {t('common.edit')}
            </Button>
          ) : null}
          {row.removable ? (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              data-testid={`dsh-mcp-delete-${row.name}`}
              aria-label={t('mcp.deleteAria', { name: row.name })}
              disabled={busy}
              onClick={props.onDelete}>
              {t('common.delete')}
            </Button>
          ) : null}
          {row.editable ? (
            <SwitchControl
              checked={row.config?.enabled ?? false}
              disabled={busy}
              aria-label={t('mcp.toggleAria', { name: row.name })}
              data-testid={`dsh-mcp-toggle-${row.name}`}
              onCheckedChange={props.onToggle}
            />
          ) : null}
        </div>
      </div>
      {props.probeOutcome ? (
        props.probeOutcome.ok
          ? <ProbeNotice result={props.probeOutcome.result} onDismiss={props.onDismissProbe} />
          : (
            <Notice
              tone="danger"
              title={t('mcp.probeRequestFailed', { message: props.probeOutcome.message })}
              onDismiss={props.onDismissProbe}
              dismissLabel={t('common.close')}
              className="dsh-mcp-probe-notice"
            />
          )
      ) : null}
    </li>
  )
}

export function McpServerFormDialog(props: {
  open: boolean
  mode: 'create' | 'edit'
  initialDraft: McpServerFormDraft
  existingNames: ReadonlySet<string>
  existingRow?: McpServerRow
  saving: boolean
  serverError: string | null
  onReload?(): void
  onOpenChange(open: boolean): void
  onSubmit(name: string, entry: Record<string, unknown>): void
}): ReactNode {
  const [draft, setDraft] = useState<McpServerFormDraft>(props.initialDraft)
  const [fieldErrors, setFieldErrors] = useState<Partial<Record<McpFormField, string>>>({})
  const nameRef = useRef<HTMLInputElement | null>(null)
  const commandRef = useRef<HTMLInputElement | null>(null)
  const urlRef = useRef<HTMLInputElement | null>(null)

  useEffect(() => {
    if (!props.open) return
    setDraft(props.initialDraft)
    setFieldErrors({})
  }, [props.open, props.initialDraft])

  const update = <K extends keyof McpServerFormDraft>(key: K, value: McpServerFormDraft[K]) => {
    setDraft((current) => ({ ...current, [key]: value }))
    setFieldErrors((current) => {
      if (Object.keys(current).length === 0) return current
      const next = { ...current }
      delete next[key as McpFormField]
      if (key === 'argsText') delete next.args
      if (key === 'envText') delete next.env
      if (key === 'headersText') delete next.headers
      return next
    })
  }

  const submit = () => {
    if (props.saving) return
    const validated = validateMcpFormDraft(draft, {
      mode: props.mode,
      existingNames: props.existingNames,
      existingConfig: props.existingRow?.config,
      inBase: props.existingRow?.source === 'base',
    })
    if (!validated.ok) {
      setFieldErrors(validated.fieldErrors)
      return
    }
    setFieldErrors({})
    props.onSubmit(draft.name.trim(), validated.entry)
  }

  const initialFocus = props.mode === 'create'
    ? nameRef
    : (draft.transport === 'stdio' ? commandRef : urlRef)

  return (
    <Dialog
      open={props.open}
      onOpenChange={(next) => { if (!props.saving) props.onOpenChange(next) }}
      title={props.mode === 'create' ? t('mcp.newServer') : t('mcp.editServer')}
      size="md"
      testid="dsh-mcp-form-dialog"
      closeLabel={t('common.close')}
      initialFocusRef={initialFocus}
      footer={
        <>
          <Button
            type="button"
            variant="secondary"
            disabled={props.saving}
            onClick={() => props.onOpenChange(false)}>
            {t('common.cancel')}
          </Button>
          <Button
            type="button"
            variant="primary"
            data-testid="dsh-mcp-form-save"
            loading={props.saving}
            onClick={submit}>
            {props.saving ? t('common.saving') : t('common.save')}
          </Button>
        </>
      }>
      <div className="dsh-mcp-form">
        {props.serverError ? (
          <Notice
            tone="danger"
            action={props.onReload ? (
              <Button
                type="button"
                variant="secondary"
                size="sm"
                data-testid="dsh-mcp-form-reload"
                disabled={props.saving}
                onClick={props.onReload}>
                {t('mcp.reloadConfig')}
              </Button>
            ) : undefined}>
            {props.serverError}
          </Notice>
        ) : null}
        <Field
          label={t('mcp.fieldName')}
          description={props.mode === 'create' ? t('mcp.fieldNameHint') : t('mcp.fieldNameLocked')}
          error={fieldErrors.name}>
          <Input
            ref={nameRef}
            value={draft.name}
            disabled={props.mode === 'edit' || props.saving}
            invalid={Boolean(fieldErrors.name)}
            placeholder="filesystem"
            aria-label={t('mcp.fieldName')}
            data-testid="dsh-mcp-field-name"
            onChange={(value) => update('name', value)}
          />
        </Field>
        <div className="dsh-field">
          <span className="dsh-field__label">{t('mcp.fieldTransport')}</span>
          <SegmentedControl
            aria-label={t('mcp.fieldTransport')}
            value={draft.transport}
            disabled={props.saving}
            onValueChange={(value) => update('transport', value as McpTransport)}
            options={[
              { value: 'stdio', label: t('mcp.transportStdioFull') },
              { value: 'streamable-http', label: t('mcp.transportHttpFull') },
            ]}
          />
        </div>
        {draft.transport === 'stdio' ? (
          <>
            <Field label={t('mcp.fieldCommand')} error={fieldErrors.command}>
              <Input
                ref={commandRef}
                value={draft.command}
                disabled={props.saving}
                invalid={Boolean(fieldErrors.command)}
                placeholder={t('mcp.fieldCommandPlaceholder')}
                aria-label={t('mcp.fieldCommand')}
                data-testid="dsh-mcp-field-command"
                onChange={(value) => update('command', value)}
              />
            </Field>
            <Field label={t('mcp.fieldArgs')} description={t('mcp.fieldArgsHint')} error={fieldErrors.args}>
              <TextArea
                value={draft.argsText}
                disabled={props.saving}
                minRows={2}
                maxRows={6}
                placeholder={'-y @modelcontextprotocol/server-filesystem'}
                aria-label={t('mcp.fieldArgs')}
                data-testid="dsh-mcp-field-args"
                onChange={(value) => update('argsText', value)}
              />
            </Field>
            <Field label={t('mcp.fieldCwd')} error={fieldErrors.cwd}>
              <Input
                value={draft.cwd}
                disabled={props.saving}
                invalid={Boolean(fieldErrors.cwd)}
                placeholder={t('mcp.fieldCwdPlaceholder')}
                aria-label={t('mcp.fieldCwd')}
                data-testid="dsh-mcp-field-cwd"
                onChange={(value) => update('cwd', value)}
              />
            </Field>
            <Field label={t('mcp.fieldEnv')} description={t('mcp.fieldEnvHint')} error={fieldErrors.env}>
              <TextArea
                value={draft.envText}
                disabled={props.saving}
                minRows={2}
                maxRows={6}
                placeholder={'API_KEY=${credential:MCP_API_KEY}'}
                aria-label={t('mcp.fieldEnv')}
                data-testid="dsh-mcp-field-env"
                onChange={(value) => update('envText', value)}
              />
            </Field>
          </>
        ) : (
          <>
            <Field label={t('mcp.fieldUrl')} error={fieldErrors.url}>
              <Input
                ref={urlRef}
                value={draft.url}
                disabled={props.saving}
                invalid={Boolean(fieldErrors.url)}
                placeholder={t('mcp.fieldUrlPlaceholder')}
                aria-label={t('mcp.fieldUrl')}
                data-testid="dsh-mcp-field-url"
                onChange={(value) => update('url', value)}
              />
            </Field>
            <Field label={t('mcp.fieldHeaders')} description={t('mcp.fieldHeadersHint')} error={fieldErrors.headers}>
              <TextArea
                value={draft.headersText}
                disabled={props.saving}
                minRows={2}
                maxRows={6}
                placeholder={'Authorization: Bearer ${credential:MCP_TOKEN}'}
                aria-label={t('mcp.fieldHeaders')}
                data-testid="dsh-mcp-field-headers"
                onChange={(value) => update('headersText', value)}
              />
            </Field>
          </>
        )}
        <Switch
          checked={draft.enabled}
          disabled={props.saving}
          label={t('mcp.fieldEnabled')}
          onCheckedChange={(checked) => update('enabled', checked)}
        />
      </div>
    </Dialog>
  )
}

export function McpSettingsContent(props: {
  snapshot: McpSnapshot
  actionNote: { tone: 'success' | 'danger'; message: string } | null
  togglingName: string | null
  probingName: string | null
  restartingName: string | null
  probeOutcomes: ReadonlyMap<string, { ok: true; result: McpProbeResult } | { ok: false; message: string }>
  onRetry(): void
  onAdd(): void
  onEdit(row: McpServerRow): void
  onDelete(row: McpServerRow): void
  onToggle(row: McpServerRow, enabled: boolean): void
  onProbe(row: McpServerRow): void
  onRestart(row: McpServerRow): void
  onDismissProbe(name: string): void
  onDismissNote(): void
}): ReactNode {
  const { snapshot } = props
  const canEdit = snapshot.writable && snapshot.namespace !== undefined

  if (snapshot.status === 'idle' || snapshot.status === 'loading') {
    return (
      <section className="dsh-mcp-section" data-testid="dsh-mcp-section" aria-label={t('settings.mcp')}>
        <Text as="p" size="2" color="gray" className="dsh-mcp-intro">{t('mcp.intro')}</Text>
        <Box role="status" aria-live="polite">
          <ActivitySkeleton lines={4} className="dsh-mcp-loading" />
          <span className="sr-only">{t('common.loading')}</span>
        </Box>
      </section>
    )
  }

  if (snapshot.status === 'error' && snapshot.rows.length === 0) {
    return (
      <section className="dsh-mcp-section" data-testid="dsh-mcp-section" aria-label={t('settings.mcp')}>
        <Text as="p" size="2" color="gray" className="dsh-mcp-intro">{t('mcp.intro')}</Text>
        <Notice
          tone="danger"
          title={t('mcp.loadFailed')}
          action={<Button type="button" variant="secondary" size="sm" onClick={props.onRetry}>{t('common.retry')}</Button>}>
          {snapshot.error ?? t('common.requestFailed')}
        </Notice>
      </section>
    )
  }

  return (
    <section className="dsh-mcp-section" data-testid="dsh-mcp-section" aria-label={t('settings.mcp')}>
      <Flex className="dsh-mcp-toolbar" align="center" justify="between" gap="3" wrap="wrap">
        <Text as="p" size="2" color="gray" className="dsh-mcp-intro">{t('mcp.intro')}</Text>
        {canEdit ? (
          <Button
            type="button"
            variant="primary"
            size="sm"
            data-testid="dsh-mcp-add"
            onClick={props.onAdd}>
            {t('mcp.addServer')}
          </Button>
        ) : null}
      </Flex>

      {!snapshot.managerAvailable ? (
        <Notice tone="warning" data-testid="dsh-mcp-unavailable">{t('mcp.unavailable')}</Notice>
      ) : null}
      {snapshot.namespace !== undefined && !snapshot.writable ? (
        <Notice tone="info">{t('mcp.readOnly')}</Notice>
      ) : null}
      {snapshot.watchError ? (
        <Notice tone="warning">{t('mcp.watchError', { message: snapshot.watchError })}</Notice>
      ) : null}
      {snapshot.error ? (
        <Notice
          tone="danger"
          action={<Button type="button" variant="secondary" size="sm" onClick={props.onRetry}>{t('common.retry')}</Button>}>
          {snapshot.error}
        </Notice>
      ) : null}
      {props.actionNote ? (
        <Notice
          tone={props.actionNote.tone}
          onDismiss={props.onDismissNote}
          dismissLabel={t('common.close')}>
          {props.actionNote.message}
        </Notice>
      ) : null}

      <SettingsGroup title={t('settings.mcp')}>
        {snapshot.rows.length === 0 ? (
          <EmptyState
            className="dsh-mcp-empty"
            title={t('mcp.emptyTitle')}
            body={t('mcp.emptyBody')}
            actions={canEdit ? (
              <Button type="button" variant="secondary" size="sm" onClick={props.onAdd} data-testid="dsh-mcp-empty-add">
                {t('mcp.addServer')}
              </Button>
            ) : undefined}
          />
        ) : (
          <ul className="dsh-mcp-list" data-testid="dsh-mcp-list">
            {(() => {
              const authorizationByName = new Map(snapshot.views.map((view) => [view.name, view.authorization]))
              return snapshot.rows.map((row) => (
                <McpServerRowView
                  key={row.name}
                  row={row}
                  authorization={authorizationByName.get(row.name)}
                  toggling={props.togglingName === row.name}
                  probing={props.probingName === row.name}
                  restarting={props.restartingName === row.name}
                  probeOutcome={props.probeOutcomes.get(row.name)}
                  onToggle={(enabled) => props.onToggle(row, enabled)}
                  onProbe={() => props.onProbe(row)}
                  onRestart={() => props.onRestart(row)}
                  onEdit={() => props.onEdit(row)}
                  onDelete={() => props.onDelete(row)}
                  onDismissProbe={() => props.onDismissProbe(row.name)}
                />
              ))
            })()}
          </ul>
        )}
      </SettingsGroup>
    </section>
  )
}

export function SettingsMcpSection(props: { ctx: ShellContext }): ReactNode {
  useLocale()
  const store = useMemo(
    () => new McpStore(props.ctx.remote, props.ctx.configForms.describe(), props.ctx.settingsSchema),
    [props.ctx],
  )
  const snapshot = useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot)

  const [formState, setFormState] = useState<{
    open: boolean
    mode: 'create' | 'edit'
    initialDraft: McpServerFormDraft
    row?: McpServerRow
    expectedRevision?: number
  }>({ open: false, mode: 'create', initialDraft: emptyMcpFormDraft() })
  const [formSaving, setFormSaving] = useState(false)
  const [formError, setFormError] = useState<string | null>(null)
  const [formConflict, setFormConflict] = useState(false)
  const [deleteTarget, setDeleteTarget] = useState<McpServerRow | null>(null)
  const [deleting, setDeleting] = useState(false)
  const [togglingName, setTogglingName] = useState<string | null>(null)
  const [probingName, setProbingName] = useState<string | null>(null)
  const [restartingName, setRestartingName] = useState<string | null>(null)
  const [probeOutcomes, setProbeOutcomes] = useState<Map<string, { ok: true; result: McpProbeResult } | { ok: false; message: string }>>(() => new Map())
  const [actionNote, setActionNote] = useState<{ tone: 'success' | 'danger'; message: string } | null>(null)

  useEffect(() => {
    void store.load()
    store.startWatch()
    const disposers: unknown[] = []
    const refresh = () => store.refreshIfLoaded()
    const reset = () => store.handleConnectionReset()
    try { disposers.push(props.ctx.remote.$on('settings/document-updated', refresh)) } catch { /* ignore */ }
    const ctxAny = props.ctx as unknown as { on?: (event: string, listener: () => void) => unknown }
    if (typeof ctxAny.on === 'function') {
      try { disposers.push(ctxAny.on('connection/reset', reset)) } catch { /* ignore */ }
    }
    return () => {
      store.dispose()
      for (const handle of disposers) {
        if (typeof handle === 'function') {
          try { (handle as () => void)() } catch { /* ignore */ }
        }
      }
    }
  }, [props.ctx, store])

  const existingNames = useMemo(
    () => new Set(snapshot.rows.map((row) => row.name)),
    [snapshot.rows],
  )

  const openCreate = () => {
    setFormError(null)
    setFormConflict(false)
    setFormState({
      open: true,
      mode: 'create',
      initialDraft: emptyMcpFormDraft(),
      expectedRevision: snapshot.namespace?.revision,
    })
  }

  const openEdit = (row: McpServerRow) => {
    setFormError(null)
    setFormConflict(false)
    setFormState({
      open: true,
      mode: 'edit',
      initialDraft: draftFromServerRow(row),
      row,
      expectedRevision: snapshot.namespace?.revision,
    })
  }

  const handleReloadForm = () => {
    const latestRevision = snapshot.namespace?.revision
    if (formState.mode === 'create') {
      setFormError(null)
      setFormConflict(false)
      setFormState((current) => ({
        ...current,
        expectedRevision: latestRevision,
      }))
      return
    }
    if (!formState.row) return
    const latest = snapshot.rows.find((row) => row.name === formState.row!.name)
    if (!latest?.config) {
      setFormError(t('mcp.loadFailed'))
      return
    }
    setFormError(null)
    setFormConflict(false)
    setFormState({
      open: true,
      mode: 'edit',
      initialDraft: draftFromServerRow(latest),
      row: latest,
      expectedRevision: latestRevision,
    })
  }

  const handleSave = async (name: string, entry: Record<string, unknown>) => {
    setFormSaving(true)
    setFormError(null)
    setFormConflict(false)
    try {
      const result = await store.saveServer(name, entry, formState.expectedRevision)
      if (!result.ok) {
        const conflict = isSettingsConflictCode(result.error?.code)
        setFormConflict(conflict)
        setFormError(failureMessage(result))
        if (conflict && formState.mode === 'create') {
          setFormState((current) => ({
            ...current,
            expectedRevision: store.getSnapshot().namespace?.revision,
          }))
        }
        return
      }
      setFormState((current) => ({ ...current, open: false }))
      setActionNote({ tone: 'success', message: t('common.saved') })
    } finally {
      setFormSaving(false)
    }
  }

  const handleToggle = async (row: McpServerRow, enabled: boolean) => {
    setTogglingName(row.name)
    setActionNote(null)
    try {
      const result = await store.toggleServer(row.name, enabled)
      if (!result.ok) setActionNote({ tone: 'danger', message: failureMessage(result) })
    } finally {
      setTogglingName(null)
    }
  }

  const handleProbe = async (row: McpServerRow) => {
    setProbingName(row.name)
    setActionNote(null)
    try {
      const result = await store.probeServer(row.name)
      setProbeOutcomes((current) => {
        const next = new Map(current)
        next.set(row.name, result.ok ? { ok: true, result: result.value } : { ok: false, message: failureMessage(result) })
        return next
      })
    } finally {
      setProbingName(null)
    }
  }

  const handleRestart = async (row: McpServerRow) => {
    setRestartingName(row.name)
    setActionNote(null)
    try {
      const result = await store.restartServer(row.name)
      if (!result.ok) {
        setActionNote({ tone: 'danger', message: t('mcp.restartFailed', { name: row.name, message: failureMessage(result) }) })
      } else {
        setActionNote({ tone: 'success', message: t('mcp.restartDone', { name: row.name }) })
      }
    } finally {
      setRestartingName(null)
    }
  }

  const handleDelete = async () => {
    if (!deleteTarget) return
    const target = deleteTarget
    setDeleting(true)
    setActionNote(null)
    try {
      const result = await store.deleteServer(target.name)
      if (!result.ok) {
        setActionNote({ tone: 'danger', message: failureMessage(result) })
      } else {
        setProbeOutcomes((current) => {
          if (!current.has(target.name)) return current
          const next = new Map(current)
          next.delete(target.name)
          return next
        })
      }
      setDeleteTarget(null)
    } finally {
      setDeleting(false)
    }
  }

  return (
    <>
      <McpSettingsContent
        snapshot={snapshot}
        actionNote={actionNote}
        togglingName={togglingName}
        probingName={probingName}
        restartingName={restartingName}
        probeOutcomes={probeOutcomes}
        onRetry={() => void store.load()}
        onAdd={openCreate}
        onEdit={openEdit}
        onDelete={setDeleteTarget}
        onToggle={(row, enabled) => void handleToggle(row, enabled)}
        onProbe={(row) => void handleProbe(row)}
        onRestart={(row) => void handleRestart(row)}
        onDismissProbe={(name) => setProbeOutcomes((current) => {
          const next = new Map(current)
          next.delete(name)
          return next
        })}
        onDismissNote={() => setActionNote(null)}
      />

      <McpServerFormDialog
        open={formState.open}
        mode={formState.mode}
        initialDraft={formState.initialDraft}
        existingNames={existingNames}
        existingRow={formState.row}
        saving={formSaving}
        serverError={formError}
        onReload={formConflict ? handleReloadForm : undefined}
        onOpenChange={(open) => setFormState((current) => ({ ...current, open }))}
        onSubmit={(name, entry) => void handleSave(name, entry)}
      />

      <ConfirmDialog
        open={deleteTarget !== null}
        onOpenChange={(open) => { if (!open && !deleting) setDeleteTarget(null) }}
        title={deleteTarget ? t('mcp.deleteTitle', { name: deleteTarget.name }) : ''}
        message={t('mcp.deleteMessage')}
        confirmLabel={t('common.delete')}
        cancelLabel={t('common.cancel')}
        tone="danger"
        busy={deleting}
        onConfirm={() => void handleDelete()}
        onCancel={() => setDeleteTarget(null)}
      />
    </>
  )
}
