import { React, api } from '../runtime'
import type { FC } from 'react'
import { ChevronLeft, Plug, Plus, Trash, X } from '../icons'
import { uiText } from '../localization'
import { refreshUtilitySummary, setAssistantWorkspaceView, type AssistantWorkspaceView } from '../workspaceView'

type McpTransport =
  | { type: 'http'; url: string; authentication: 'none' | 'bearer' | 'oauth' }
  | { type: 'stdio'; command: string; args: string[]; environmentNames: string[] }

interface McpConnection {
  id: string
  alias: string
  label: string
  accountLabel: string
  enabled: boolean
  forwardToExternalMcp: boolean
  transport: McpTransport
  readOnlyTools: string[]
  revision: string
}

interface McpConnectionStatus extends McpConnection {
  state: 'connected' | 'connecting' | 'disconnected' | 'disabled' | 'authentication-required' | 'error'
  credentialState: 'ok' | 'absent' | 'unreadable'
  error?: string
  toolCount?: number
}

interface McpTool {
  commandId: string
  name: string
  displayName: string
  description: string
  readOnly: boolean
}

interface McpPage {
  items: McpTool[]
  nextCursor?: string
}

type Draft = Pick<McpConnection, 'alias' | 'label' | 'accountLabel' | 'enabled' | 'forwardToExternalMcp' | 'transport' | 'readOnlyTools'>

const emptyDraft = (): Draft => ({
  alias: '',
  label: '',
  accountLabel: '',
  enabled: true,
  forwardToExternalMcp: false,
  transport: { type: 'http', url: '', authentication: 'oauth' },
  readOnlyTools: []
})

const splitLines = (value: string): string[] => value.split('\n').map((row) => row.trim()).filter(Boolean)

export const UtilityViewHeader: FC<{ active: Exclude<AssistantWorkspaceView, 'chat'>; onBack(): void; right?: React.ReactNode }> = ({ active, onBack, right }) => (
  <div className="assistant-page-head assistant-ws-head">
    <div className="assistant-ws-head-left">
      <button type="button" className="assistant-ws-back" onClick={onBack}>
        <ChevronLeft />
        <span>{uiText('assistant.utility.backToChat')}</span>
      </button>
      <span className="assistant-ws-head-sep" aria-hidden="true" />
      <span className="assistant-ws-head-title">{uiText(`assistant.utility.${active}`)}</span>
    </div>
    {right && <div className="assistant-ws-head-right">{right}</div>}
  </div>
)

export const McpView: FC<{ onBack?: () => void }> = ({ onBack }) => {
  const [connections, setConnections] = React.useState<McpConnectionStatus[]>([])
  const [loading, setLoading] = React.useState(true)
  const [selected, setSelected] = React.useState<McpConnection | null>(null)
  const [draft, setDraft] = React.useState<Draft | null>(null)
  const [argsText, setArgsText] = React.useState('[]')
  const [envText, setEnvText] = React.useState('')
  const [secret, setSecret] = React.useState('')
  const [envSecrets, setEnvSecrets] = React.useState<Record<string, string>>({})
  const [tools, setTools] = React.useState<McpPage | null>(null)
  const [toolQuery, setToolQuery] = React.useState('')
  const [busy, setBusy] = React.useState(false)
  const [error, setError] = React.useState('')
  const [notice, setNotice] = React.useState('')
  const [confirmRemove, setConfirmRemove] = React.useState(false)

  const mcpCall = React.useCallback(<T,>(method: Parameters<typeof api.mcp.request>[0], payload?: unknown): Promise<T> => {
    if (!api.mcp) throw new Error(uiText('assistant.utility.mcpUnavailable'))
    return api.mcp.request<T>(method, payload)
  }, [])

  const refresh = React.useCallback(async () => {
    const res = await mcpCall<{ connections: McpConnectionStatus[] }>('list')
    setConnections(res.connections)
    void refreshUtilitySummary(api)
    return res.connections
  }, [mcpCall])

  React.useEffect(() => {
    let live = true
    setLoading(true)
    setError('')
    void refresh().catch((err) => {
      if (live) setError(err instanceof Error ? err.message : String(err))
    }).finally(() => {
      if (live) setLoading(false)
    })
    return () => { live = false }
  }, [refresh])

  const openEditor = (conn: McpConnection | null): void => {
    setSelected(conn)
    setDraft(conn ? {
      alias: conn.alias,
      label: conn.label,
      accountLabel: conn.accountLabel,
      enabled: conn.enabled,
      forwardToExternalMcp: conn.forwardToExternalMcp,
      transport: conn.transport,
      readOnlyTools: conn.readOnlyTools
    } : emptyDraft())
    setArgsText(conn?.transport.type === 'stdio' ? JSON.stringify(conn.transport.args) : '[]')
    setEnvText(conn?.transport.type === 'stdio' ? conn.transport.environmentNames.join('\n') : '')
    setSecret('')
    setEnvSecrets({})
    setTools(null)
    setToolQuery('')
    setError('')
    setNotice('')
    setConfirmRemove(false)
  }

  const runAction = async (work: () => Promise<void>): Promise<void> => {
    setBusy(true)
    setError('')
    setNotice('')
    try { await work() }
    catch (err) { setError(err instanceof Error ? err.message : String(err)) }
    finally { setBusy(false) }
  }

  const saveDraft = async (): Promise<void> => {
    if (!draft) return
    const transport: McpTransport = draft.transport.type === 'stdio'
      ? { ...draft.transport, args: JSON.parse(argsText || '[]') as string[], environmentNames: splitLines(envText) }
      : draft.transport
    const res = await mcpCall<{ connection: McpConnection }>(
      selected ? 'update' : 'add',
      { ...draft, transport, ...(selected ? { connectionId: selected.id, expectedRevision: selected.revision } : {}) }
    )
    setSelected(res.connection)
    setDraft(res.connection)
    const filledEnv = Object.fromEntries(Object.entries(envSecrets).filter(([, v]) => v !== ''))
    if (secret || Object.keys(filledEnv).length) {
      await mcpCall('setSecret', {
        connectionId: res.connection.id,
        ...(secret ? { bearer: secret } : {}),
        ...(Object.keys(filledEnv).length ? { environment: filledEnv } : {})
      })
    }
    setSecret('')
    setEnvSecrets({})
    await refresh()
    setNotice(uiText('assistant.utility.saved'))
  }

  const currentStatus = connections.find((c) => c.id === selected?.id)
  const aliasValid = draft ? /^[a-z][a-z0-9_-]{0,47}$/.test(draft.alias) : false
  const canSave = Boolean(draft && draft.label.trim() && aliasValid && !busy)

  return (
    <div className="assistant-page assistant-ws-view">
      <UtilityViewHeader
        active="mcp"
        onBack={() => (onBack ? onBack() : setAssistantWorkspaceView('chat'))}
        right={
          <button type="button" className="assistant-btn" disabled={busy || loading} onClick={() => openEditor(null)}>
            <Plus />
            <span>{uiText('assistant.utility.mcpAdd')}</span>
          </button>
        }
      />

      <div className="assistant-ws-body" data-plugin-widget-layout="fill">
        <api.ui.ScrollPanel fill bodyClassName="assistant-ws-scroll">
          <div className="assistant-ws-container">
            <p className="assistant-ws-note">{uiText('assistant.utility.mcpNote')}</p>
            {error && <div className="assistant-ws-error" role="alert">{error}</div>}
            {notice && <div className="assistant-ws-notice" role="status">{notice}</div>}

            {loading ? (
              <p className="assistant-ws-muted">{uiText('assistant.utility.loading')}</p>
            ) : (
              <div className="assistant-ws-list">
                {connections.length === 0 && !draft && (
                  <div className="assistant-ws-empty">
                    <Plug />
                    <p>{uiText('assistant.utility.mcpEmpty')}</p>
                    <button type="button" className="assistant-btn" onClick={() => openEditor(null)}>
                      <Plus />
                      <span>{uiText('assistant.utility.mcpAdd')}</span>
                    </button>
                  </div>
                )}
                {connections.map((conn) => {
                  const isSelected = selected?.id === conn.id
                  const dotClass = conn.state === 'connected' ? 'is-ok' : conn.state === 'authentication-required' || conn.state === 'error' ? 'is-warn' : ''
                  return (
                    <div key={conn.id} className={`assistant-ws-row${isSelected ? ' is-active' : ''}`}>
                      <button type="button" className="assistant-ws-row-main" onClick={() => openEditor(conn)}>
                        <span className={`assistant-ws-dot ${dotClass}`} />
                        <span className="assistant-ws-row-text">
                          <span className="assistant-ws-row-title">{conn.label}</span>
                          <span className="assistant-ws-row-sub">
                            {conn.accountLabel || conn.alias} · {conn.transport.type.toUpperCase()} · {conn.state}
                            {typeof conn.toolCount === 'number' ? ` · ${conn.toolCount} tools` : ''}
                          </span>
                        </span>
                      </button>
                      <div className="assistant-ws-row-actions">
                        {conn.state === 'connected' ? (
                          <button
                            type="button"
                            className="assistant-btn assistant-btn-ghost"
                            disabled={busy}
                            onClick={() => void runAction(async () => { await mcpCall('disconnect', { connectionId: conn.id }); if (selected?.id === conn.id) setTools(null); await refresh() })}
                          >
                            {uiText('assistant.utility.disconnect')}
                          </button>
                        ) : (
                          <button
                            type="button"
                            className="assistant-btn assistant-btn-ghost"
                            disabled={busy || !conn.enabled}
                            onClick={() => void runAction(async () => {
                              const method = conn.transport.type === 'http' && conn.transport.authentication === 'oauth' ? 'authenticate' : 'connect'
                              await mcpCall(method, { connectionId: conn.id })
                              await refresh()
                            })}
                          >
                            {uiText('assistant.utility.connect')}
                          </button>
                        )}
                      </div>
                    </div>
                  )
                })}
              </div>
            )}

            {draft && (
              <div className="assistant-ws-card">
                <div className="assistant-ws-card-head">
                  <h3>{selected ? draft.label : uiText('assistant.utility.mcpAdd')}</h3>
                  <button type="button" className="assistant-iconbtn" aria-label={uiText('auto.77dfd2135f4d')} onClick={() => { setDraft(null); setSelected(null) }}>
                    <X />
                  </button>
                </div>

                <div className="assistant-ws-form">
                  <label className="assistant-ws-field">
                    <span>{uiText('assistant.utility.mcpName')}</span>
                    <input value={draft.label} disabled={busy} placeholder="GitHub" onChange={(e) => setDraft({ ...draft, label: e.target.value })} />
                  </label>
                  <label className="assistant-ws-field">
                    <span>{uiText('assistant.utility.mcpAlias')}</span>
                    <input value={draft.alias} disabled={busy} placeholder="github" onChange={(e) => setDraft({ ...draft, alias: e.target.value.toLowerCase() })} />
                  </label>
                  <label className="assistant-ws-field">
                    <span>{uiText('assistant.utility.mcpAccount')}</span>
                    <input value={draft.accountLabel} disabled={busy} placeholder="work" onChange={(e) => setDraft({ ...draft, accountLabel: e.target.value })} />
                  </label>

                  <div className="assistant-ws-field-row">
                    <label className="assistant-ws-check">
                      <input type="checkbox" checked={draft.enabled} disabled={busy} onChange={(e) => setDraft({ ...draft, enabled: e.target.checked })} />
                      <span>{uiText('assistant.utility.enabled')}</span>
                    </label>
                    <label className="assistant-ws-check">
                      <input type="checkbox" checked={draft.forwardToExternalMcp} disabled={busy} onChange={(e) => setDraft({ ...draft, forwardToExternalMcp: e.target.checked })} />
                      <span>{uiText('assistant.utility.mcpForward')}</span>
                    </label>
                  </div>

                  <div className="assistant-ws-field">
                    <span>{uiText('assistant.utility.mcpTransport')}</span>
                    <div className="assistant-ws-seg">
                      <button type="button" className={draft.transport.type === 'http' ? 'active' : ''} onClick={() => setDraft({ ...draft, transport: { type: 'http', url: '', authentication: 'oauth' } })}>HTTP</button>
                      <button type="button" className={draft.transport.type === 'stdio' ? 'active' : ''} onClick={() => setDraft({ ...draft, transport: { type: 'stdio', command: '', args: [], environmentNames: [] } })}>Stdio</button>
                    </div>
                  </div>

                  {draft.transport.type === 'http' ? (
                    <>
                      <label className="assistant-ws-field">
                        <span>URL</span>
                        <input value={draft.transport.url} disabled={busy} placeholder="https://mcp.example.com" onChange={(e) => setDraft({ ...draft, transport: { ...(draft.transport as Extract<McpTransport, { type: 'http' }>), url: e.target.value } })} />
                      </label>
                      <div className="assistant-ws-field">
                        <span>{uiText('assistant.utility.mcpAuth')}</span>
                        <div className="assistant-ws-seg">
                          {(['oauth', 'bearer', 'none'] as const).map((auth) => (
                            <button
                              key={auth}
                              type="button"
                              disabled={busy}
                              className={draft.transport.type === 'http' && draft.transport.authentication === auth ? 'active' : ''}
                              onClick={() => setDraft({ ...draft, transport: { ...(draft.transport as Extract<McpTransport, { type: 'http' }>), authentication: auth } })}
                            >
                              {auth === 'oauth' ? 'OAuth' : auth === 'bearer' ? 'Bearer' : 'None'}
                            </button>
                          ))}
                        </div>
                      </div>
                      {draft.transport.authentication === 'bearer' && (
                        <label className="assistant-ws-field">
                          <span>Bearer token</span>
                          <input type="password" value={secret} disabled={busy} placeholder="••••••••" onChange={(e) => setSecret(e.target.value)} />
                        </label>
                      )}
                    </>
                  ) : (
                    <>
                      <label className="assistant-ws-field">
                        <span>Command</span>
                        <input value={draft.transport.command} disabled={busy} placeholder="npx" onChange={(e) => setDraft({ ...draft, transport: { ...(draft.transport as Extract<McpTransport, { type: 'stdio' }>), command: e.target.value } })} />
                      </label>
                      <label className="assistant-ws-field">
                        <span>Arguments (JSON array)</span>
                        <textarea rows={2} value={argsText} disabled={busy} onChange={(e) => setArgsText(e.target.value)} />
                      </label>
                      <label className="assistant-ws-field">
                        <span>Environment variable names (one per line)</span>
                        <textarea rows={2} value={envText} disabled={busy} onChange={(e) => setEnvText(e.target.value)} />
                      </label>
                      {[...new Set(splitLines(envText))].map((name) => (
                        <label key={name} className="assistant-ws-field">
                          <span>{name}</span>
                          <input type="password" value={envSecrets[name] ?? ''} disabled={busy} onChange={(e) => setEnvSecrets({ ...envSecrets, [name]: e.target.value })} />
                        </label>
                      ))}
                    </>
                  )}

                  <label className="assistant-ws-field">
                    <span>{uiText('assistant.utility.mcpReadOnly')}</span>
                    <textarea rows={2} value={draft.readOnlyTools.join('\n')} disabled={busy} placeholder="list_issues" onChange={(e) => setDraft({ ...draft, readOnlyTools: splitLines(e.target.value) })} />
                  </label>

                  <div className="assistant-ws-card-actions">
                    <button type="button" className="assistant-btn" disabled={!canSave} onClick={() => void runAction(saveDraft)}>
                      {uiText('auto.efc007a393f6')}
                    </button>
                    {selected && (
                      <>
                        <button type="button" className="assistant-btn assistant-btn-ghost" disabled={busy || !currentStatus?.enabled} onClick={() => void runAction(async () => { await mcpCall('test', { connectionId: selected.id }); await refresh(); setNotice(uiText('assistant.utility.mcpTestOk')) })}>
                          {uiText('assistant.utility.test')}
                        </button>
                        <button type="button" className="assistant-btn assistant-btn-ghost" disabled={busy || !currentStatus?.enabled} onClick={() => void runAction(async () => { setTools(await mcpCall<McpPage>('tools', { connectionId: selected.id })); await refresh() })}>
                          {uiText('assistant.utility.mcpDiscover')}
                        </button>
                        <span className="assistant-ws-spacer" />
                        {confirmRemove ? (
                          <>
                            <button type="button" className="assistant-btn assistant-btn-danger" disabled={busy} onClick={() => void runAction(async () => { await mcpCall('remove', { connectionId: selected.id }); setSelected(null); setDraft(null); await refresh() })}>
                              <Trash />
                              <span>{uiText('assistant.utility.confirmRemove')}</span>
                            </button>
                            <button type="button" className="assistant-btn assistant-btn-ghost" onClick={() => setConfirmRemove(false)}>{uiText('auto.77dfd2135f4d')}</button>
                          </>
                        ) : (
                          <button type="button" className="assistant-btn assistant-btn-ghost assistant-btn-danger" disabled={busy} onClick={() => setConfirmRemove(true)}>
                            <Trash />
                            <span>{uiText('auto.e963907dac5c')}</span>
                          </button>
                        )}
                      </>
                    )}
                  </div>
                </div>

                {tools && (
                  <div className="assistant-ws-tools">
                    <div className="assistant-ws-tools-head">
                      <span>{uiText('assistant.utility.mcpTools')} ({tools.items.length})</span>
                      <input className="assistant-ws-tools-filter" value={toolQuery} placeholder={uiText('assistant.sidebar.search')} onChange={(e) => setToolQuery(e.target.value)} />
                    </div>
                    <div className="assistant-ws-tools-list">
                      {tools.items
                        .filter((tool) => `${tool.name} ${tool.description}`.toLowerCase().includes(toolQuery.toLowerCase()))
                        .map((tool) => (
                          <div key={tool.commandId} className="assistant-ws-tool-row">
                            <div>
                              <code>{tool.name}</code>
                              {tool.readOnly && <span className="assistant-ws-pill">read-only</span>}
                              {tool.description && <p>{tool.description}</p>}
                            </div>
                          </div>
                        ))}
                    </div>
                  </div>
                )}
              </div>
            )}
          </div>
        </api.ui.ScrollPanel>
      </div>
    </div>
  )
}
