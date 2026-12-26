import { React, api } from '../runtime'
import type { FC } from 'react'
import { uiText } from '../localization'
import type { AssistantUsageSummary } from '../backend/usageBudgets'
import { refreshUtilitySummary, setAssistantWorkspaceView } from '../workspaceView'
import { UtilityViewHeader } from './McpView'

const formatTokens = (n: number): string =>
  n >= 1_000_000 ? `${(n / 1_000_000).toFixed(1)}M` : n >= 1_000 ? `${(n / 1_000).toFixed(1)}K` : String(n)

export const BudgetView: FC<{ onBack?: () => void }> = ({ onBack }) => {
  const [summary, setSummary] = React.useState<AssistantUsageSummary | null>(null)
  const [costCap, setCostCap] = React.useState('')
  const [tokenCap, setTokenCap] = React.useState('')
  const [behavior, setBehavior] = React.useState<'warn' | 'pause'>('warn')
  const [busy, setBusy] = React.useState(false)
  const [saved, setSaved] = React.useState(false)
  const [error, setError] = React.useState('')

  React.useEffect(() => {
    let live = true
    void api.backend.call<AssistantUsageSummary>('usage.summary').then((data) => {
      if (!live) return
      setSummary(data)
      setCostCap(data.budget.monthlyCostUsd ? String(data.budget.monthlyCostUsd) : '')
      setTokenCap(data.budget.monthlyTokens ? String(data.budget.monthlyTokens) : '')
      setBehavior(data.budget.behavior)
    }).catch((err) => {
      if (live) setError(err instanceof Error ? err.message : String(err))
    })
    return () => { live = false }
  }, [])

  const save = async (): Promise<void> => {
    setBusy(true)
    setError('')
    setSaved(false)
    try {
      const parsedCost = costCap.trim() ? Number(costCap.trim()) : null
      const parsedTokens = tokenCap.trim() ? Math.round(Number(tokenCap.trim())) : null
      if (parsedCost !== null && (!Number.isFinite(parsedCost) || parsedCost <= 0)) throw new Error('Enter a positive USD amount or leave blank.')
      if (parsedTokens !== null && (!Number.isFinite(parsedTokens) || parsedTokens <= 0)) throw new Error('Enter a positive token count or leave blank.')
      const next = await api.backend.call<AssistantUsageSummary>('budget.set', {
        monthlyCostUsd: parsedCost,
        monthlyTokens: parsedTokens,
        behavior
      })
      setSummary(next)
      setSaved(true)
      void refreshUtilitySummary(api)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
    }
  }

  const monthTokens = summary ? summary.month.inputTokens + summary.month.outputTokens : 0
  const percent = summary?.status.percentUsed

  return (
    <div className="assistant-page assistant-ws-view">
      <UtilityViewHeader
        active="budget"
        onBack={() => (onBack ? onBack() : setAssistantWorkspaceView('chat'))}
      />

      <div className="assistant-ws-body" data-plugin-widget-layout="fill">
        <api.ui.ScrollPanel fill bodyClassName="assistant-ws-scroll">
          <div className="assistant-ws-container">
            <p className="assistant-ws-note">{uiText('assistant.utility.budgetNote')}</p>
            {error && <div className="assistant-ws-error" role="alert">{error}</div>}
            {!summary && !error && <p className="assistant-ws-muted">{uiText('assistant.utility.loading')}</p>}

            {summary && (
              <>
                <div className="assistant-ws-card">
                  <div className="assistant-ws-card-head">
                    <h3>{uiText('assistant.utility.monthProgress')}</h3>
                    <span className="assistant-ws-mono">
                      ${summary.month.estimatedCostUsd.toFixed(2)} · {formatTokens(monthTokens)} tok
                      {percent !== undefined ? ` (${percent}%)` : ''}
                    </span>
                  </div>
                  <div className="assistant-ws-progress-track">
                    <div
                      className={`assistant-ws-progress-fill${summary.status.exceeded ? ' is-exceeded' : ''}`}
                      style={{ width: `${Math.min(100, percent ?? 0)}%` }}
                    />
                  </div>
                  {summary.status.reason && <p className="assistant-ws-warn-text">{summary.status.reason}</p>}
                </div>

                <div className="assistant-ws-card">
                  <div className="assistant-ws-form">
                    <label className="assistant-ws-field">
                      <span>{uiText('assistant.utility.monthlyCostCap')}</span>
                      <input
                        type="number"
                        min="0"
                        step="0.5"
                        value={costCap}
                        disabled={busy}
                        placeholder={uiText('assistant.utility.unlimited')}
                        onChange={(e) => { setCostCap(e.target.value); setSaved(false) }}
                      />
                    </label>

                    <label className="assistant-ws-field">
                      <span>{uiText('assistant.utility.monthlyTokenCap')}</span>
                      <input
                        type="number"
                        min="0"
                        step="10000"
                        value={tokenCap}
                        disabled={busy}
                        placeholder={uiText('assistant.utility.unlimited')}
                        onChange={(e) => { setTokenCap(e.target.value); setSaved(false) }}
                      />
                    </label>

                    <div className="assistant-ws-field">
                      <span>{uiText('assistant.utility.capBehavior')}</span>
                      <div className="assistant-ws-seg">
                        <button type="button" className={behavior === 'warn' ? 'active' : ''} onClick={() => { setBehavior('warn'); setSaved(false) }}>
                          {uiText('assistant.utility.behaviorWarn')}
                        </button>
                        <button type="button" className={behavior === 'pause' ? 'active' : ''} onClick={() => { setBehavior('pause'); setSaved(false) }}>
                          {uiText('assistant.utility.behaviorPause')}
                        </button>
                      </div>
                    </div>

                    <div className="assistant-ws-card-actions">
                      <button type="button" className="assistant-btn" disabled={busy} onClick={() => void save()}>
                        {uiText('auto.efc007a393f6')}
                      </button>
                      {saved && <span className="assistant-ws-notice-inline" role="status">{uiText('assistant.utility.saved')}</span>}
                    </div>
                  </div>
                </div>
              </>
            )}
          </div>
        </api.ui.ScrollPanel>
      </div>
    </div>
  )
}
