import { React, api } from '../runtime'
import type { FC } from 'react'
import { uiText } from '../localization'
import type { AssistantUsageSummary } from '../backend/usageBudgets'
import { refreshUtilitySummary, setAssistantWorkspaceView } from '../workspaceView'
import { UtilityViewHeader } from './McpView'

type Grain = 'daily' | 'weekly' | 'monthly'

const formatTokens = (n: number): string =>
  n >= 1_000_000 ? `${(n / 1_000_000).toFixed(1)}M` : n >= 1_000 ? `${(n / 1_000).toFixed(1)}K` : String(n)

const formatMoney = (n: number): string => `$${n.toFixed(n > 0 && n < 1 ? 4 : 2)}`

export const UsageView: FC<{ onOpenChat?: (id: string) => void; onBack?: () => void }> = ({ onOpenChat, onBack }) => {
  const [summary, setSummary] = React.useState<AssistantUsageSummary | null>(null)
  const [grain, setGrain] = React.useState<Grain>('daily')
  const [error, setError] = React.useState('')
  const [confirmReset, setConfirmReset] = React.useState(false)
  const [busy, setBusy] = React.useState(false)
  const [balances, setBalances] = React.useState<Array<{ label: string; value: string }>>([])
  const [loadingBalances, setLoadingBalances] = React.useState(false)

  const load = React.useCallback(async () => {
    try {
      const data = await api.backend.call<AssistantUsageSummary>('usage.summary')
      setSummary(data)
      setError('')
      void refreshUtilitySummary(api)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    }
  }, [])

  React.useEffect(() => {
    void load()
  }, [load])

  const resetCounters = async (): Promise<void> => {
    setBusy(true)
    try {
      const next = await api.backend.call<AssistantUsageSummary>('usage.reset')
      setSummary(next)
      setConfirmReset(false)
      void refreshUtilitySummary(api)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
    }
  }

  const checkProviderBalances = async (): Promise<void> => {
    if (!api.ai.balance) return
    setLoadingBalances(true)
    try {
      const connections = await api.ai.connections()
      const found: Array<{ label: string; value: string }> = []
      for (const conn of connections) {
        if (!conn.configured) continue
        if (conn.providerCapabilities.includes('balance')) {
          const res = await api.ai.balance({ provider: conn.provider, connectionId: conn.id }).catch(() => null)
          if (res?.balance) {
            const sym = res.balance.currency === 'USD' ? '$' : res.balance.currency === 'CNY' ? '¥' : ''
            found.push({ label: conn.label || conn.providerName, value: `${sym}${res.balance.available.toFixed(2)}${sym ? '' : ` ${res.balance.currency}`}` })
          }
        }
      }
      setBalances(found)
    } finally {
      setLoadingBalances(false)
    }
  }

  const series = summary ? summary.trend[grain] : []
  const maxVal = Math.max(1, ...series.map((b) => b.inputTokens + b.outputTokens))

  return (
    <div className="assistant-page assistant-ws-view">
      <UtilityViewHeader
        active="usage"
        onBack={() => (onBack ? onBack() : setAssistantWorkspaceView('chat'))}
        right={
          <div className="assistant-ws-seg">
            {(['daily', 'weekly', 'monthly'] as Grain[]).map((g) => (
              <button key={g} type="button" className={grain === g ? 'active' : ''} onClick={() => setGrain(g)}>
                {uiText(`assistant.utility.grain.${g}`)}
              </button>
            ))}
          </div>
        }
      />

      <div className="assistant-ws-body" data-plugin-widget-layout="fill">
        <api.ui.ScrollPanel fill bodyClassName="assistant-ws-scroll">
          <div className="assistant-ws-container">
            <p className="assistant-ws-note">{uiText('assistant.utility.usageDisclaimer')}</p>
            {error && <div className="assistant-ws-error" role="alert">{error}</div>}
            {!summary && !error && <p className="assistant-ws-muted">{uiText('assistant.utility.loading')}</p>}

            {summary && (
              <>
                <div className="assistant-ws-stats">
                  <div className="assistant-ws-stat">
                    <span className="assistant-ws-stat-label">{uiText('assistant.utility.monthEstimate')}</span>
                    <strong className="assistant-ws-stat-val">{formatMoney(summary.month.estimatedCostUsd)}</strong>
                    <span className="assistant-ws-stat-sub">
                      {uiText('assistant.utility.allTime')}: {formatMoney(summary.allTime.estimatedCostUsd)}
                    </span>
                  </div>
                  <div className="assistant-ws-stat">
                    <span className="assistant-ws-stat-label">{uiText('assistant.utility.monthTokens')}</span>
                    <strong className="assistant-ws-stat-val">
                      {formatTokens(summary.month.inputTokens + summary.month.outputTokens)}
                    </strong>
                    <span className="assistant-ws-stat-sub">
                      {formatTokens(summary.month.inputTokens)} in · {formatTokens(summary.month.outputTokens)} out
                    </span>
                  </div>
                  <div className="assistant-ws-stat">
                    <span className="assistant-ws-stat-label">{uiText('assistant.utility.modelCalls')}</span>
                    <strong className="assistant-ws-stat-val">{summary.month.calls}</strong>
                    <span className="assistant-ws-stat-sub">
                      {uiText('assistant.utility.allTime')}: {summary.allTime.calls}
                    </span>
                  </div>
                </div>

                <div className="assistant-ws-card">
                  <div className="assistant-ws-card-head">
                    <h3>{uiText('assistant.utility.tokenTrend')}</h3>
                  </div>
                  {series.length === 0 ? (
                    <p className="assistant-ws-muted">{uiText('assistant.utility.noUsageYet')}</p>
                  ) : (
                    <div className="assistant-ws-bars" role="img" aria-label={uiText('assistant.utility.tokenTrend')}>
                      {series.map((bucket) => {
                        const total = bucket.inputTokens + bucket.outputTokens
                        const height = Math.max(6, Math.round((total / maxVal) * 100))
                        return (
                          <div key={bucket.period} className="assistant-ws-bar-col" title={`${bucket.period}: ${formatTokens(total)} tok · ${formatMoney(bucket.estimatedCostUsd)}`}>
                            <div className="assistant-ws-bar-track">
                              <div className="assistant-ws-bar-fill" style={{ height: `${height}%` }} />
                            </div>
                            <span className="assistant-ws-bar-label">{bucket.period.slice(-5)}</span>
                          </div>
                        )
                      })}
                    </div>
                  )}
                </div>

                {summary.byModel.length > 0 && (
                  <div className="assistant-ws-card">
                    <div className="assistant-ws-card-head">
                      <h3>{uiText('assistant.utility.byModel')}</h3>
                    </div>
                    <div className="assistant-ws-table">
                      {summary.byModel.map((m) => (
                        <div key={`${m.provider}:${m.model}`} className="assistant-ws-table-row">
                          <div>
                            <span className="assistant-ws-row-title">{m.model}</span>
                            <span className="assistant-ws-row-sub">{m.provider} · {m.calls} calls{m.unpriced ? ` · ${uiText('assistant.utility.unpriced')}` : ''}{m.tokensEstimated ? ` · ${uiText('assistant.utility.tokensEstimated')}` : ''}</span>
                          </div>
                          <span className="assistant-ws-mono">
                            {formatTokens(m.inputTokens + m.outputTokens)} · {formatMoney(m.estimatedCostUsd)}
                          </span>
                        </div>
                      ))}
                    </div>
                  </div>
                )}

                {summary.byConversation.length > 0 && (
                  <div className="assistant-ws-card">
                    <div className="assistant-ws-card-head">
                      <h3>{uiText('assistant.utility.byConversation')}</h3>
                    </div>
                    <div className="assistant-ws-table">
                      {summary.byConversation.map((row) => (
                        <button
                          key={row.conversationId}
                          type="button"
                          className="assistant-ws-table-row is-clickable"
                          onClick={() => onOpenChat?.(row.conversationId)}
                        >
                          <div>
                            <span className="assistant-ws-row-title">{row.title}</span>
                            <span className="assistant-ws-row-sub">{row.calls} calls</span>
                          </div>
                          <span className="assistant-ws-mono">
                            {formatTokens(row.inputTokens + row.outputTokens)} · {formatMoney(row.estimatedCostUsd)}
                          </span>
                        </button>
                      ))}
                    </div>
                  </div>
                )}

                <div className="assistant-ws-footer-bar">
                  {api.ai.balance && (
                    <button type="button" className="assistant-btn assistant-btn-ghost" disabled={loadingBalances} onClick={() => void checkProviderBalances()}>
                      {loadingBalances ? uiText('assistant.utility.loading') : uiText('assistant.utility.checkBalances')}
                    </button>
                  )}
                  <span className="assistant-ws-spacer" />
                  {confirmReset ? (
                    <>
                      <button type="button" className="assistant-btn assistant-btn-danger" disabled={busy} onClick={() => void resetCounters()}>
                        {uiText('assistant.utility.confirmReset')}
                      </button>
                      <button type="button" className="assistant-btn assistant-btn-ghost" onClick={() => setConfirmReset(false)}>
                        {uiText('auto.77dfd2135f4d')}
                      </button>
                    </>
                  ) : (
                    <button type="button" className="assistant-btn assistant-btn-ghost" onClick={() => setConfirmReset(true)}>
                      {uiText('assistant.utility.resetUsage')}
                    </button>
                  )}
                </div>

                {balances.length > 0 && (
                  <div className="assistant-ws-card">
                    <div className="assistant-ws-card-head">
                      <h3>{uiText('assistant.utility.providerBalances')}</h3>
                    </div>
                    <div className="assistant-ws-table">
                      {balances.map((b) => (
                        <div key={b.label} className="assistant-ws-table-row">
                          <span className="assistant-ws-row-title">{b.label}</span>
                          <span className="assistant-ws-mono">{b.value}</span>
                        </div>
                      ))}
                    </div>
                  </div>
                )}
              </>
            )}
          </div>
        </api.ui.ScrollPanel>
      </div>
    </div>
  )
}
