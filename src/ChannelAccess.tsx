import { React, api } from './runtime'
import type { FC, ReactNode } from 'react'
import type { ChannelAccessInfo, ChannelInfo } from './types'
import type { ChannelAccessResult } from './apiTypes'
import { uiText } from './localization'
import { Section, cleanErrorMessage } from './Preferences'

const SettingsRow: typeof api.ui.settings.Row = props => React.createElement(api.ui.settings.Row, props)
const Button: typeof api.ui.settings.Button = props => React.createElement(api.ui.settings.Button, props)
const text = (key: string, params?: Record<string, string | number>) => uiText(`assistant.access.${key}`, params)
const Value: FC<{ children: ReactNode }> = ({ children }) => <span className="assistant-readonly-value">{children}</span>

/** What a connection is doing, in one line: a switched-on one that nobody reached yet is not simply "not connected". */
export function connectionState(channel: ChannelInfo): string {
  if (channel.connected) return uiText('assistant.configuration.connected')
  if (!channel.running || channel.error) return uiText('assistant.configuration.disconnected')
  return text(channel.type === 'whatsapp' ? 'waitingForMeta' : 'connecting')
}

/** Who may write to a connection: a code to send from the phone, and the people who tried without being allowed. */
export const ChannelAccess: FC<{ channel: ChannelInfo; onChanged(): Promise<void> }> = ({ channel, onChanged }) => {
  const [info, setInfo] = React.useState<ChannelAccessInfo>(), [error, setError] = React.useState(''), [pending, setPending] = React.useState(false)
  const live = React.useRef(true)
  const read = React.useCallback(async (call: () => Promise<ChannelAccessResult>) => {
    try {
      const result = await call()
      if (!result.ok) throw new Error(result.error)
      if (live.current) { setInfo(result.data); setError('') }
    } catch (failure) { if (live.current) setError(String(failure)) }
  }, [])
  const refresh = React.useCallback(() => read(() => api.channels.access(channel.id)), [read, channel.id])
  React.useEffect(() => {
    live.current = true
    void refresh()
    const off = api.backend.on('channels.access', payload => { if ((payload as { channelId?: string } | undefined)?.channelId === channel.id) void refresh() })
    return () => { live.current = false; off() }
  }, [refresh, channel.id])
  const expiresAt = info?.pairing?.expiresAt
  React.useEffect(() => {
    if (!expiresAt) return
    const timer = setTimeout(() => void refresh(), Math.max(0, expiresAt - Date.now()) + 50)
    return () => clearTimeout(timer)
  }, [expiresAt, refresh])
  const act = async (call: () => Promise<ChannelAccessResult>) => { setPending(true); await read(call); if (live.current) setPending(false) }
  const problem = error || info?.problem
  return <>
    <Section title={text('title')} description={text(channel.type === 'whatsapp' ? 'noApprovals' : 'mayNotApprove')}>
      <SettingsRow title={text('pair')} description={info?.pairing ? text('send') : text(channel.running ? 'pairHelp' : 'connectFirst')}>
        <div className="settings-row-control">
          {info?.pairing && <code className="assistant-pairing-code">{`/pair ${info.pairing.code}`}</code>}
          <Button disabled={pending || !channel.running} onClick={() => void act(() => api.channels.pair(channel.id))}>{text(info?.pairing ? 'newCode' : 'createCode')}</Button>
        </div>
      </SettingsRow>
      {problem && <p className="assistant-connection-error" role="alert">{cleanErrorMessage(problem)}</p>}
    </Section>
    {Boolean(info?.refused.length || info?.shared?.length) && <Section title={text('tried')} description={text('triedHelp')}>
      {info!.refused.map(person => <SettingsRow key={`${person.chatRef}:${person.senderId}`} title={person.name} description={`${person.chatRef === person.senderId ? text('id', { id: person.senderId }) : text('idInGroup', { id: person.senderId, group: person.chatRef })} · ${text('messages', { count: person.count })}`}>
        <Button disabled={pending} aria-label={text('allowPerson', { name: person.name })} onClick={() => void act(async () => { const result = await api.channels.allow(channel.id, person.senderId, person.chatRef); if (result.ok) await onChanged(); return result })}>{text('allow')}</Button>
      </SettingsRow>)}
      {info!.shared?.map(sender => <SettingsRow key={`${sender.chatRef}:${sender.name}`} title={sender.name} description={`${text('shared', { group: sender.chatRef })} ${text('messages', { count: sender.count })}`}>{null}</SettingsRow>)}
    </Section>}
    {channel.type === 'whatsapp' && <Section title={text('whatsappLimitsTitle')} description={text('whatsappLimits')}>{null}</Section>}
  </>
}

/** The address Meta calls: a public address without a path gets the one this connection listens on. */
function callbackUrl(channel: ChannelInfo): string | undefined {
  if (!channel.publicCallbackUrl || !channel.webhookLocalUrl) return undefined
  try {
    const url = new URL(channel.publicCallbackUrl)
    return url.pathname === '/' ? new URL(new URL(channel.webhookLocalUrl).pathname, url).toString() : url.toString()
  } catch { return undefined }
}

/** What has to be done before a connection can work, in order, with what is done already. */
export const ChannelSetup: FC<{ channel: ChannelInfo }> = ({ channel }) => {
  // One that runs and reports an error was set up: the error says what is wrong.
  if (channel.connected || channel.running && channel.error) return null
  if (channel.type !== 'whatsapp') return channel.configured ? null : <Section title={text('setup')} description={text('telegramSetup')}>{null}</Section>
  const callback = callbackUrl(channel)
  const steps: Array<{ key: 'metaApp' | 'metaKeys' | 'metaAddress' | 'metaWebhook'; help?: 'metaWebhookLater'; done?: boolean; params?: Record<string, string> }> = [
    { key: 'metaApp' },
    { key: 'metaKeys', done: channel.configured },
    { key: 'metaAddress', done: Boolean(callback), params: { local: channel.webhookLocalUrl ?? '' } },
    { key: 'metaWebhook', help: callback ? undefined : 'metaWebhookLater', done: false, params: { callback: callback ?? '' } }
  ]
  return <Section title={text('setup')} description={text('whatsappSetup')}>
    {steps.map((step, index) => <SettingsRow key={step.key} title={`${index + 1}. ${text(`${step.key}Title`)}`} description={text(step.help ?? step.key, step.params)}>{step.done === undefined ? null : <Value>{text(step.done ? 'done' : 'todo')}</Value>}</SettingsRow>)}
  </Section>
}
