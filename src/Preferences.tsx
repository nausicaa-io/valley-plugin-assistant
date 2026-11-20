import { React, api } from './runtime'
import { uiText } from './localization'
import { fileOpenHandlers } from './tabs'
import { flattenModels } from './models'
import { FolderOpen, Warning } from './icons'
import type { AiConnectionStatus, AiPersonality } from './types'
import type { MarkdownSettings, SettingsDocument } from './backend/configuration/settings'
import type { SpeechSettings } from './backend/configuration/schemas'
import type { SpeechVoice } from '@valley/plugin-sdk/speech'

export const words = (key: string) => uiText(`assistant.preferences.${key}`)
export const Row: typeof api.ui.settings.Row = props => React.createElement(api.ui.settings.Row, props)
export const Button: typeof api.ui.settings.Button = props => React.createElement(api.ui.settings.Button, props)
export const Select: typeof api.ui.settings.SelectField = props => <div className="settings-row-control assistant-native-field">{React.createElement(api.ui.settings.SelectField, props)}</div>
export const Toggle: typeof api.ui.settings.Toggle = props => React.createElement(api.ui.settings.Toggle, props)
export const Section = ({ title, description, children }: { title?: string; description?: React.ReactNode; children: React.ReactNode }) => React.createElement(api.ui.settings.Section, { title }, description ? <p className="settings-description">{description}</p> : null, children)
export function cleanErrorMessage(error: string): string {
  let message = error.trim()
  for (let i = 0; i < 8; i++) {
    const next = message.replace(/^(?:Error:\s*|Error invoking remote method ['"][^'"]+['"]:\s*)/, '').trim()
    if (next === message) break
    message = next
  }
  return message
}

export function ErrorNotice({ error, context }: { error: string; context?: 'telegram' | 'whatsapp' }) {
  const message = cleanErrorMessage(error)
  const missingToken = message.startsWith(uiText('assistant.backend.missingToken', { value: '' }).trim())
  let validation = false
  let validationMessage = ''
  try {
    const value = JSON.parse(message)
    validation = Array.isArray(value) && value.length > 0 && value.every(item => item && typeof item.code === 'string' && typeof item.message === 'string' && Array.isArray(item.path))
    if (validation) validationMessage = value.every((item: { code: string; path: unknown[] }) => item.code === 'unrecognized_keys' && item.path[0] === 'tools')
      ? uiText('assistant.notice.invalidRequest')
      : [...new Set(value.map((item: { message: string; path: unknown[] }) => `${item.path.join(' · ')}: ${item.message}`))].slice(0, 3).join('\n')
  } catch { /* Ordinary errors remain readable text. */ }
  const summary = missingToken ? uiText('assistant.notice.tokenHelp') : validation ? validationMessage : message.length > 500 ? message.slice(0, 320) + '…' : message
  return <div className="assistant-error-notice" role="alert"><Warning /><div className="assistant-error-notice-content"><strong>{uiText('assistant.notice.title')}{missingToken ? ` · ${uiText(context === 'telegram' ? 'assistant.notice.botTokenTitle' : 'assistant.notice.tokenTitle')}` : ''}</strong><p>{summary}</p>{(validation || message.length > 500) && <details><summary>{uiText('assistant.notice.details')}</summary><pre>{message}</pre></details>}</div></div>
}

export const Status = ({ loading, pending, error, context }: { loading?: boolean; pending?: boolean; error?: string; context?: 'telegram' | 'whatsapp' }) => <>{(loading || pending) && <p className="settings-description" role="status">{words(loading ? 'loading' : 'saving')}</p>}{error && <ErrorNotice error={error} context={context} />}</>

/** Runs `read` once at a time: change events that arrive while it runs start a single read after it, not one each. */
export function coalesced(read: () => Promise<void>): () => Promise<void> {
  let running: Promise<void> | undefined, again = false
  const trigger = (): Promise<void> => {
    if (running) { again = true; return running }
    running = (async () => { try { do { again = false; await read().catch(() => undefined) } while (again) } finally { running = undefined } })()
    return running
  }
  return trigger
}

export function useSettingsResource<T>(read: () => Promise<T>) {
  const [value, setValue] = React.useState<T>(), [error, setError] = React.useState(''), [pending, setPending] = React.useState(false)
  const generation = React.useRef(0), mounted = React.useRef(true), saving = React.useRef(false)
  const refresh = React.useCallback(async () => {
    const id = ++generation.current
    try { const next = await read(); if (mounted.current && id === generation.current) { setValue(next); setError('') } }
    catch (error) { if (mounted.current && id === generation.current) { setValue(undefined); setError(String(error)) } }
  }, [read])
  React.useEffect(() => {
    mounted.current = true
    const changed = coalesced(refresh)
    void changed()
    const off = api.backend.on('configuration.changed', () => { void changed() })
    const offFiles = api.data.files.onChanged(path => { if (path.endsWith('.md')) void changed() })
    const offRealm = api.realm.onChanged(() => { setValue(undefined); void changed() })
    return () => { mounted.current = false; generation.current++; off(); offFiles(); offRealm() }
  }, [refresh])
  const save = async (work: () => Promise<unknown>) => {
    if (saving.current) return false
    saving.current = true; setPending(true)
    try { await work(); await refresh(); return true }
    catch (error) { if (mounted.current) setError(String(error)); return false }
    finally { saving.current = false; if (mounted.current) setPending(false) }
  }
  return { value, error, pending, refresh, save }
}

export function SavedText({ value, label, disabled, onSave, type = 'text', placeholder }: { value: string; label: string; disabled?: boolean; onSave(value: string): Promise<unknown>; type?: 'text' | 'password'; placeholder?: string }) {
  const [draft, setDraft] = React.useState(value), [dirty, setDirty] = React.useState(false)
  const committing = React.useRef(false), saveDraft = React.useRef(onSave)
  React.useEffect(() => { if (!dirty) setDraft(value) }, [value, dirty])
  const commit = async () => {
    if (!dirty || disabled || committing.current) return
    committing.current = true
    try { if (await saveDraft.current(draft) !== false) setDirty(false) } finally { committing.current = false }
  }
  return <div className="settings-row-control"><api.ui.settings.TextField ariaLabel={label} value={draft} type={type} placeholder={placeholder} disabled={disabled} onChange={next => { if (!dirty) saveDraft.current = onSave; setDraft(next); setDirty(next !== value) }} onCommit={() => { void commit() }} /></div>
}

export function useChoices() {
  const read = React.useCallback(async () => {
    const [models, profiles] = await Promise.all([api.assistant.listConnections(), api.assistant.listPersonalities()])
    if (!models.ok || !profiles.ok) throw new Error(models.error || profiles.error)
    return { connections: models.data?.connections ?? [], profiles: profiles.data?.personalities ?? [] }
  }, [])
  return useSettingsResource(read)
}
export function modelOptions(connections: AiConnectionStatus[], value: string) {
  const options = [{ value: '', label: words('inherit') }, ...flattenModels(connections)]
  if (value && !options.some(option => option.value === value)) options.push({ value, label: `${value} · ${words('unavailable')}` })
  return options
}
export function profileOptions(profiles: AiPersonality[], value: string) {
  const options = [{ value: '', label: words('inherit') }, ...profiles.map(profile => ({ value: profile.id, label: profile.name }))]
  if (value && !options.some(option => option.value === value)) options.push({ value, label: `${value} · ${words('unavailable')}` })
  return options
}

export function useMarkdownSettings() {
  const read = React.useCallback(() => api.backend.call<SettingsDocument>('configuration.settings'), [])
  const state = useSettingsResource(read)
  const set = (key: string, value: unknown) => state.save(() => api.backend.call('configuration.set', { key, value, expectedRevision: state.value?.revision }))
  return { ...state, settings: state.value?.values, set }
}

const SPEECH_PROVIDERS = [{ value: 'elevenlabs', label: 'ElevenLabs' }, { value: 'openai', label: 'OpenAI' }]
export const speechProviderLabel = (id: string) => SPEECH_PROVIDERS.find(provider => provider.value === id)?.label ?? id
export function useSpeechSettings() {
  const read = React.useCallback(() => api.backend.call<{ revision: number; values: SpeechSettings }>('configuration.speech'), [])
  const state = useSettingsResource(read)
  const set = (patch: Partial<SpeechSettings>) => state.save(() => api.backend.call('configuration.speech.set', { patch, expectedRevision: state.value?.revision }))
  return { ...state, speech: state.value?.values, set }
}

export function ChatPreferences() {
  const state = useMarkdownSettings(), choices = useChoices(), settings = state.settings, save = state.set
  const select = (key: keyof MarkdownSettings, options: { value: string; label: string }[], description?: string) => <Row title={words(key)} description={description}><Select ariaLabel={words(key)} value={String(settings?.[key] ?? '')} options={options} disabled={state.pending} onChange={value => { void save(key, value) }} /></Row>
  const toggle = (key: keyof MarkdownSettings, description?: string) => <Row key={key} title={words(key)} description={description}><Toggle label={words(key)} checked={settings?.[key] === true} disabled={state.pending} onChange={value => { void save(key, value) }} /></Row>
  return <><Status loading={!settings && !state.error} error={state.error || choices.error} />{settings && <>
    <Section title={words('newChats')} description={words('runtime')}>
      {select('defaultModel', modelOptions(choices.value?.connections ?? [], settings.defaultModel).map(option => option.value ? option : { ...option, label: uiText('assistant.settings.automatic') }), uiText('assistant.settings.defaultModelDescription'))}
      {select('defaultProfileId', profileOptions(choices.value?.profiles ?? [], settings.defaultProfileId), uiText('assistant.settings.personalityDescription'))}
      {toggle('automaticChatNaming', words('automaticChatNamingHelp'))}
    </Section>
    <Section title={words('composer')}>
      <Row title={words('sendOnEnter')} description={words('sendOnEnterHelp')}><Select ariaLabel={words('sendOnEnter')} value={settings.sendOnEnter ? 'enter' : 'mod'} options={[{ value: 'enter', label: 'Enter' }, { value: 'mod', label: '⌘ / Ctrl + Enter' }]} disabled={state.pending} onChange={value => { void save('sendOnEnter', value === 'enter') }} /></Row>
      {toggle('showTimestamps', uiText('assistant.settings.timeDescription'))}
      {select('commandReporting', ['context', 'descriptive', 'concise'].map(value => ({ value, label: words(value) })), words('commandReportingHelp'))}
    </Section>
    <Section title={words('attachments')}>
      {select('attachmentParser', [{ value: 'markitdown', label: 'MarkItDown' }, ...modelOptions(choices.value?.connections ?? [], settings.attachmentParser).filter(option => option.value && option.value !== 'markitdown')], uiText('assistant.settings.parserDescription'))}
      <Row title={words('attachmentFolder')} description={words('attachmentFolderHelp')}><SavedText label={words('attachmentFolder')} value={settings.attachmentFolder} disabled={state.pending} onSave={value => save('attachmentFolder', value.trim())} /></Row>
      <Row title={words('importMaxBytes')} description={words('importMaxBytesHelp')}><SavedText label={words('importMaxBytes')} value={String(settings.importMaxBytes / 1048576)} disabled={state.pending} onSave={value => save('importMaxBytes', Number(value) * 1048576)} /></Row>
    </Section>
    <Section title={words('history')}><Storage path=".valley/plugins/data/assistant/chats" /></Section>
  </>}</>
}

/** The "Show in sidebar" switch of one channel, on that channel's own page. */
export function ChannelVisibility({ type }: { type: 'telegram' | 'whatsapp' }) {
  const state = useMarkdownSettings(), key = type === 'telegram' ? 'showTelegram' : 'showWhatsApp'
  return <><Status error={state.error} />{state.settings && <Row title={words('showInSidebar')} description={words('channelVisibilityHelp')}><Toggle label={words(key)} checked={state.settings[key]} disabled={state.pending} onChange={value => { void state.set(key, value) }} /></Row>}</>
}

export function AttachmentFolder({ compact }: { compact?: boolean }) {
  const state = useMarkdownSettings()
  return <div className={compact ? 'assistant-attachment-defaults' : undefined}><Status loading={!state.value && !state.error} pending={state.pending} error={state.error} />{state.settings && <><p className="settings-description">{words('sharedAttachmentFolder')}</p><SavedText label={words('attachmentFolder')} value={state.settings.attachmentFolder} disabled={state.pending} onSave={value => state.set('attachmentFolder', value.trim())} /><p className="assistant-instruction-path">{state.settings.attachmentFolder || '.valley/plugins/data/assistant/attachment'}</p></>}</div>
}

export const Storage = ({ path = '.valley/plugins/data/assistant' }: { path?: string }) => <Row title={words('storage')} description={path}><Button variant="ghost" onClick={() => api.files.revealInFinder(path)}><span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}><FolderOpen />{words('openFolder')}</span></Button></Row>

export function SpeechPreferences() {
  const state = useSpeechSettings(), value = state.speech, save = state.set, choices = useChoices()
  const [voices, setVoices] = React.useState<SpeechVoice[]>([]), [voiceError, setVoiceError] = React.useState(''), [loadingVoices, setLoadingVoices] = React.useState(false)
  React.useEffect(() => { setVoices([]); setVoiceError('') }, [value?.provider, value?.connectionId])
  const loadVoices = async () => {
    if (!value || loadingVoices) return
    setLoadingVoices(true); setVoiceError('')
    try { setVoices(await api.ai.speech.voices({ provider: value.provider, connectionId: value.connectionId || undefined })) } catch (error) { setVoiceError(String(error)) } finally { setLoadingVoices(false) }
  }
  const connections = (provider: string, current: string) => {
    const options = [{ value: '', label: uiText('assistant.settings.automatic') }, ...(choices.value?.connections ?? []).filter(connection => connection.provider === provider).map(connection => ({ value: connection.id, label: connection.label || connection.providerName }))]
    if (current && !options.some(option => option.value === current)) options.push({ value: current, label: current })
    return options
  }
  const model = (key: 'synthesisModel' | 'transcriptionModel' | 'realtimeModel', description?: string) => <Row title={words(key)} description={description}><SavedText label={words(key)} value={value?.[key] ?? ''} placeholder={words('providerDefault')} disabled={state.pending} onSave={text => save({ [key]: text.trim() })} /></Row>
  return <><Status loading={!value && !state.error} error={state.error || voiceError} />{value && <>
    <Section title={words('speaking')}>
      <Row title={words('replyWithVoice')} description={words('replyWithVoiceHelp')}><Toggle label={words('replyWithVoice')} checked={value.replyWithVoice} disabled={state.pending} onChange={replyWithVoice => { void save({ replyWithVoice }) }} /></Row>
      <Row title={words('provider')}><Select ariaLabel={words('provider')} value={value.provider} disabled={state.pending} options={SPEECH_PROVIDERS} onChange={provider => { void save({ provider: provider as SpeechSettings['provider'], connectionId: '', voiceId: '' }) }} /></Row>
      <Row title={words('voice')} description={words('voiceHelp')}><div className="settings-row-control"><Select ariaLabel={words('voice')} disabled={state.pending} value={value.voiceId ?? ''} options={[{ value: '', label: words('chooseVoice') }, ...voices.map(voice => ({ value: voice.id, label: voice.name })), ...(value.voiceId && !voices.some(voice => voice.id === value.voiceId) ? [{ value: value.voiceId, label: value.voiceId }] : [])]} onChange={voiceId => { void save({ voiceId }) }} /><Button size="small" disabled={loadingVoices} onClick={() => void loadVoices()}>{words(loadingVoices ? 'loading' : 'loadVoices')}</Button></div></Row>
      <Row title={words('fallbackProvider')} description={words('fallbackProviderHelp')}><Select ariaLabel={words('fallbackProvider')} value={value.fallbackProvider ?? ''} disabled={state.pending} options={[{ value: '', label: words('disabled') }, ...SPEECH_PROVIDERS]} onChange={fallbackProvider => { void save({ fallbackProvider: (fallbackProvider || null) as SpeechSettings['fallbackProvider'] }) }} /></Row>
    </Section>
    <Section title={words('listening')}>
      <Row title={words('liveMode')} description={words('liveModeHelp')}><Select ariaLabel={words('liveMode')} value={value.liveMode} disabled={state.pending} options={['push-to-talk', 'hands-free'].map(mode => ({ value: mode, label: words(mode) }))} onChange={liveMode => { void save({ liveMode: liveMode as SpeechSettings['liveMode'] }) }} /></Row>
      <Row title={words('transcriptionProvider')}><Select ariaLabel={words('transcriptionProvider')} value={value.transcriptionProvider ?? value.provider} disabled={state.pending} options={SPEECH_PROVIDERS} onChange={provider => { void save({ transcriptionProvider: provider as SpeechSettings['transcriptionProvider'] }) }} /></Row>
    </Section>
    <Section title={words('advanced')} description={words('advancedSpeechHelp')}>
      <Row title={words('connectionId')}><Select ariaLabel={words('connectionId')} value={value.connectionId ?? ''} disabled={state.pending} options={connections(value.provider, value.connectionId ?? '')} onChange={connectionId => { void save({ connectionId }) }} /></Row>
      <Row title={words('transcriptionConnectionId')}><Select ariaLabel={words('transcriptionConnectionId')} value={value.transcriptionConnectionId ?? ''} disabled={state.pending} options={connections(value.transcriptionProvider ?? value.provider, value.transcriptionConnectionId ?? '')} onChange={transcriptionConnectionId => { void save({ transcriptionConnectionId }) }} /></Row>
      {model('synthesisModel')}{model('transcriptionModel')}{model('realtimeModel')}
      <Row title={words('speechNote')} description=".valley/plugins/data/assistant/speech.md"><Button variant="ghost" {...fileOpenHandlers('.valley/plugins/data/assistant/speech.md')}><span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}><FolderOpen />{uiText('auto.cf9b77061f7b')}</span></Button></Row>
    </Section>
  </>}</>
}
