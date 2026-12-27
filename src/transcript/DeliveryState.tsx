import { api, React } from '../runtime'
import type { ReactElement } from 'react'
import { uiText } from '../localization'
import { mayResend, type DeliveryView } from '../delivery'
import { Clock, Retry, Warning } from '../icons'

/** The conversation's messages on their way to its Telegram or WhatsApp chat. */
export interface TranscriptDeliveries {
  states: ReadonlyMap<string, DeliveryView>
  /** "Telegram" or "WhatsApp". */
  channel: string
  /** Sends the stored message once more; the person's decision only. */
  onResend(id: string): Promise<void>
}

/** The states of a channel conversation's messages: read once, then kept by the backend's events. */
export function useDeliveries(conversationId: string | undefined): ReadonlyMap<string, DeliveryView> {
  const [state, setState] = React.useState<{ id?: string; views: ReadonlyMap<string, DeliveryView> }>({ views: new Map() })
  React.useEffect(() => {
    let current = true
    // What an event said while the list was read is newer than the list.
    const newer = new Map<string, DeliveryView>()
    setState({ id: conversationId, views: new Map() })
    if (!conversationId) return
    const off = api.backend.on('delivery.changed', value => {
      const view = value as DeliveryView
      if (view.conversationId !== conversationId) return
      newer.set(view.id, view)
      setState(before => ({ id: conversationId, views: new Map(before.views).set(view.id, view) }))
    })
    void api.backend.call<DeliveryView[]>('delivery.list', { conversationId }).then(views => {
      if (current && Array.isArray(views)) setState({ id: conversationId, views: new Map([...views.map(view => [view.id, view] as const), ...newer]) })
    }).catch(() => {})
    return () => { current = false; off() }
  }, [conversationId])
  return state.id === conversationId ? state.views : new Map()
}

const SETTLED: Partial<Record<DeliveryView['state'], string>> = { ACCEPTED: 'assistant.delivery.sent', DELIVERED: 'assistant.delivery.delivered', READ: 'assistant.delivery.read' }

/** The quiet word of a message that arrived, among the message's copy button and time. */
export function DeliveryMark({ view }: { view?: DeliveryView }): ReactElement | null {
  const key = view && SETTLED[view.state]
  return key ? <span className="assistant-delivery-mark">{uiText(key)}</span> : null
}

/** The line under a message that has not arrived: why, whether Valley sends it by itself, and "Send again" where a person decides. */
export function DeliveryNote({ view, deliveries }: { view?: DeliveryView; deliveries?: TranscriptDeliveries }): ReactElement | null {
  const timeFormat = React.useSyncExternalStore(api.subscribe, () => api.getState().timeFormat)
  const [sending, setSending] = React.useState(false)
  const [refused, setRefused] = React.useState('')
  if (!view || !deliveries || SETTLED[view.state]) return null
  const { channel } = deliveries, failed = mayResend(view.state)
  const time = view.dueAt ? new Intl.DateTimeFormat(api.ui.language(), { hour: timeFormat === '12h' ? 'numeric' : '2-digit', minute: '2-digit', hour12: timeFormat === '12h' }).format(view.dueAt) : ''
  const text = view.state === 'WAITING' ? uiText('assistant.delivery.waiting')
    : view.state === 'LIMITED' ? uiText('assistant.delivery.limited', { channel, time })
      : view.state === 'FAILED' ? uiText('assistant.delivery.failed', { reason: view.error ?? '' })
        : view.state === 'UNKNOWN' ? uiText('assistant.delivery.unknown') : uiText('assistant.delivery.sending')
  const again = (): void => {
    setSending(true); setRefused('')
    void deliveries.onResend(view.id).catch(error => setRefused(error instanceof Error ? error.message : String(error))).finally(() => setSending(false))
  }
  return <div className={`assistant-delivery${failed ? ' is-failed' : ''}`} role="status">
    {failed ? <Warning /> : <Clock />}<span title={view.state === 'UNKNOWN' ? view.error : undefined}>{refused || text}</span>
    {failed && <button type="button" disabled={sending} onClick={again}><Retry />{uiText('assistant.delivery.again')}</button>}
  </div>
}
