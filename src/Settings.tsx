import { projectSelection, type ProjectContext } from './ProjectMode'
import { React, api } from './runtime'
import type { FC, ReactNode } from 'react'
import type { AiChatSummary, AiChatThread, AiConnectionStatus, AiPersonality, AssistantProject, ChannelInfo } from './types'
import { useAssistant, useChannels } from './hooks'
import { Chat, Folder, ChevronLeft, ChevronRight, Telegram, WhatsApp, Trash, X, Plus, FolderOpen } from './icons'
import { uiText } from './localization'
import { PLUGIN_ID } from './identity'
import { fileOpenHandlers } from './tabs'
import { ChatPreferences, ChannelVisibility, AttachmentFolder, Storage, Section, Status, ErrorNotice, cleanErrorMessage, SavedText, Select, words, useChoices, modelOptions, profileOptions, coalesced, useSettingsResource, useMarkdownSettings } from './Preferences'
import { modelValue, parseModelValue } from './models'
import { LuPlus, LuSparkles, LuGlobe, LuScrollText, LuExternalLink, LuSettings, LuPlay, LuSquareSlash } from './settingsIcons'
import { readConversation, updateConversation } from './commands'
import type { ConfigurationStatus, ConfigurationDraft, ConfigurationNote } from './backend/configuration'
import { InsightSection } from './trajectory/ConversationInsights'
import { ChannelAccess, ChannelSetup, connectionState } from './ChannelAccess'

const SettingsRow: typeof api.ui.settings.Row = props => React.createElement(api.ui.settings.Row, props)
const Button: typeof api.ui.settings.Button = props => React.createElement(api.ui.settings.Button, props)
const TextField: typeof api.ui.settings.TextField = props => React.createElement(api.ui.settings.TextField, props)
const Toggle: typeof api.ui.settings.Toggle = props => React.createElement(api.ui.settings.Toggle, props)
const RowControl: FC<{ children: ReactNode }> = ({ children }) => <div className="settings-row-control">{children}</div>

const ListPage: FC<{ title: string; addLabel?: string; onAdd?: () => void; className?: string; children: ReactNode }> = ({ title, addLabel, onAdd, className, children }) => <section className={`settings-section settings-listpage${className ? ` ${className}` : ''}`}>
  <div className="settings-listpage-header"><h4 className="settings-label">{title}</h4>{onAdd && <Button className="settings-listpage-add" size="small" aria-label={addLabel} title={addLabel} onClick={onAdd}><LuPlus /></Button>}</div>
  <div className="settings-list">{children}</div>
</section>
const ListRow: FC<{ glyph: ReactNode; name: string; sub: ReactNode; onOpen: () => void }> = ({ glyph, name, sub, onOpen }) => <div className="settings-list-row" role="button" tabIndex={0} onClick={onOpen} onKeyDown={event => { if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); onOpen() } }}>
  <span className="settings-list-glyph">{glyph}</span><span className="settings-list-meta"><span className="settings-list-name">{name}</span><span className="settings-list-sub">{sub}</span></span><ChevronRight className="settings-list-chevron" />
</div>
const CrumbBand: FC<{ backTo: string; current: string; onBack: () => void }> = ({ backTo, current, onBack }) => <div className="settings-listpage-crumbs">
  <button type="button" className="settings-listpage-back" aria-label={uiText('auto.b70b6ab0baad', { p0: backTo })} onClick={onBack}><ChevronLeft /></button><span className="settings-crumb settings-crumb-current">{current}</span>
</div>

export const ConfigurationLinks: FC<{ scope?: 'settings' | 'instructions' | 'chat' | 'channel' | 'conversation' | 'project'; id?: string; compact?: boolean }> = ({ scope = 'settings', id, compact }) => {
  const [status, setStatus] = React.useState<ConfigurationStatus | null>(null)
  const [error, setError] = React.useState('')
  const [choosing, setChoosing] = React.useState<string | null>(null)
  const [choice, setChoice] = React.useState(''), [choiceRevision, setChoiceRevision] = React.useState<number>()
  const [saving, setSaving] = React.useState(false)
  const request = React.useRef(0)
  const refresh = React.useCallback(async () => {
    const generation = ++request.current
    const value = await api.backend.call<ConfigurationStatus>('configuration.status', { scope, ...(id ? { id } : {}) })
    if (generation === request.current) { setStatus(value); setError('') }
  }, [scope, id])
  React.useEffect(() => {
    let live = true
    const changed = coalesced(async () => { if (live) await refresh().catch(error => { if (live) setError(String(error)) }) })
    const update = () => { void changed() }
    update()
    const offFiles = api.data.files.onChanged(path => { if (path.endsWith('.md')) update() })
    const off = api.backend.on('configuration.changed', update), offError = api.backend.on('configuration.error', update), offRealm = api.realm.onChanged(update)
    return () => { live = false; request.current++; off(); offError(); offRealm(); offFiles() }
  }, [refresh])
  const choose = async (): Promise<void> => {
    if (!choosing || !choice || saving) return
    setSaving(true)
    try { await api.backend.call('configuration.link', { key: choosing, path: choice, expectedRevision: choiceRevision }); setChoosing(null); await refresh() }
    catch (error) { setError(String(error)) } finally { setSaving(false) }
  }
  const Row = compact ? PropertyRow : SettingsRow
  return <>
    {!status && !error && <Status loading />}
    {!compact && <p className="settings-description">{words('notesHelp')}</p>}
    {error && <ErrorNotice error={error} />}
    {status?.diagnostics.map(diagnostic => <ErrorNotice key={diagnostic.path} error={`${diagnostic.message}${diagnostic.retained ? ` · ${uiText('assistant.configuration.retained')}` : ''}`} />)}
    {(['instructions', 'files'] as const).map(group => {
      const notes = status?.notes.filter(note => note.group === group) ?? []
      return notes.length ? <React.Fragment key={group}>{!compact && <h4 className="settings-label">{words(group)}</h4>}{notes.map(note => <Row key={note.id} title={uiText(`assistant.configuration.note.${note.id}`)} description={note.path}>
        <RowControl><Button variant="ghost" size="small" {...fileOpenHandlers(note.path)}><span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}><FolderOpen />{uiText('auto.cf9b77061f7b')}</span></Button>{note.key && <Button variant="ghost" size="small" onClick={() => { setChoosing(note.key!); setChoice(note.path); setChoiceRevision(status?.settingsRevision) }}>{uiText('assistant.configuration.choose')}</Button>}</RowControl>
      </Row>)}</React.Fragment> : null
    })}
    {choosing && <api.ui.Modal title={uiText('assistant.configuration.choose')} size="small" onClose={() => { if (!saving) setChoosing(null) }} footer={<Button disabled={saving || !choice} onClick={() => void choose()}>{uiText('auto.501e8582e34a')}</Button>}>
      <api.ui.ResourcePicker value={choice} onChange={value => setChoice(value)} kinds={['file']} filters={{ extension: 'md' }} allowCustom={false} ariaLabel={uiText('assistant.configuration.choose')} />
    </api.ui.Modal>}
  </>
}

type InstructionScope = 'instructions' | 'conversation' | 'channel'
const isDropIn = (note: ConfigurationNote) => note.id.startsWith('extra:')
const noteName = (note: ConfigurationNote) => isDropIn(note) ? note.id.slice('extra:'.length).replace(/\.md$/, '') : uiText(`assistant.configuration.note.${note.id}`)
const noteHelp = (note: ConfigurationNote) => isDropIn(note) ? words('dropInHelp') : uiText(`assistant.instructions.help.${note.id}`)

const InstructionEditor: FC<{ scope: InstructionScope; id?: string; note: ConfigurationNote; compact?: boolean; onRemoved?: () => void }> = ({ scope, id, note, compact, onRemoved }) => {
  const [removing, setRemoving] = React.useState(false)
  const [draft, setDraft] = React.useState<ConfigurationDraft>(), [body, setBody] = React.useState(''), [includes, setIncludes] = React.useState<string[]>([])
  const [error, setError] = React.useState(''), [pending, setPending] = React.useState(false), [include, setInclude] = React.useState('')
  const [choosing, setChoosing] = React.useState(false), [linkedOpen, setLinkedOpen] = React.useState(false), [path, setPath] = React.useState(note.path), [choiceRevision, setChoiceRevision] = React.useState<number>()
  const read = React.useCallback(async () => {
    const next = await api.backend.call<ConfigurationDraft>('configuration.note', { scope, id, noteId: note.id })
    setDraft(next); setBody(next.body); setIncludes(next.includes); setError('')
  }, [scope, id, note.id, note.path])
  React.useEffect(() => { let live = true; void api.backend.call<ConfigurationDraft>('configuration.note', { scope, id, noteId: note.id }).then(next => { if (live) { setDraft(next); setBody(next.body); setIncludes(next.includes) } }).catch(error => { if (live) setError(String(error)) }); return () => { live = false } }, [read])
  const save = async () => {
    if (!draft || pending) return
    setPending(true)
    try { const next = await api.backend.call<ConfigurationDraft>('configuration.note.set', { scope, id, noteId: note.id, body, includes, expectedRevision: draft.revision }); setDraft(next); setBody(next.body); setError('') }
    catch (error) { setError(String(error)) } finally { setPending(false) }
  }
  const dirty = draft && (body !== draft.body || JSON.stringify(includes) !== JSON.stringify(draft.includes))
  return <div className={`assistant-instruction-editor${compact ? ' compact' : ''}`}>
    <Status loading={!draft && !error} pending={pending} error={error} />
    {draft && <>
      <p className="settings-description">{noteHelp(note)}</p>
      <label className="assistant-instruction-label">{words('instructions')}<textarea className="assistant-instruction-text" value={body} disabled={pending} onChange={event => setBody(event.target.value)} spellCheck={false} /></label>
      <section className="assistant-instruction-links"><button type="button" className="assistant-property-heading" aria-expanded={linkedOpen} onClick={() => setLinkedOpen(!linkedOpen)}><ChevronRight className={linkedOpen ? 'expanded' : ''} />{words('linkedNotes')}{includes.length ? ` · ${includes.length}` : ''}</button>{linkedOpen && <>
        {includes.map((path, index) => <div key={`${index}:${path}`} className="assistant-instruction-link"><span>{path}</span><button type="button" className="assistant-iconbtn" aria-label={`${words('remove')}: ${path}`} disabled={pending} onClick={() => setIncludes(includes.filter((_, i) => i !== index))}><X /></button></div>)}
        <div className="assistant-instruction-link"><api.ui.ResourcePicker value={include} onChange={setInclude} kinds={['file']} filters={{ extension: 'md' }} allowCustom={false} ariaLabel={words('linkedNotes')} /><Button size="small" disabled={pending || !include || includes.includes(include)} onClick={() => { setIncludes([...includes, include]); setInclude('') }}>{words('add')}</Button></div>
      </>}</section>
      <div className="assistant-instruction-actions"><Button size="small" disabled={pending || !dirty} onClick={() => void save()}>{uiText('auto.efc007a393f6')}</Button><Button size="small" variant="ghost" disabled={pending} onClick={() => void read().catch(error => setError(String(error)))}>{words('reload')}</Button><span className="assistant-instruction-count">{new TextEncoder().encode(body).length.toLocaleString()} {words('bytes')}</span></div>
      <div className="assistant-instruction-source"><span title={draft.path}>{draft.path.split('/').pop()}</span><Button size="small" variant="ghost" {...fileOpenHandlers(draft.path)}>{words('openNote')}</Button>{note.key && <Button size="small" variant="ghost" onClick={() => { setPath(draft.path); setChoiceRevision(draft.settingsRevision); setChoosing(true) }}>{uiText('assistant.configuration.choose')}</Button>}{isDropIn(note) && onRemoved && (removing
        ? <><Button size="small" variant="danger" disabled={pending} onClick={() => { setPending(true); void api.backend.call('configuration.instruction.remove', { noteId: note.id }).then(() => onRemoved()).catch(error => { setError(String(error)); setPending(false) }) }}><span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}><Trash />{words('confirmRemoveInstruction')}</span></Button><Button size="small" variant="ghost" disabled={pending} onClick={() => setRemoving(false)}>{uiText('auto.77dfd2135f4d')}</Button></>
        : <Button size="small" variant="ghost" disabled={pending} onClick={() => setRemoving(true)}><span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}><Trash />{words('removeInstruction')}</span></Button>)}</div>
    </>}
    {choosing && <api.ui.Modal title={uiText('assistant.configuration.choose')} size="small" onClose={() => setChoosing(false)} footer={<Button disabled={pending || !path} onClick={() => { setPending(true); void api.backend.call('configuration.link', { key: note.key, path, expectedRevision: choiceRevision }).then(() => { setChoosing(false); return read() }).catch(error => setError(String(error))).finally(() => setPending(false)) }}>{uiText('auto.efc007a393f6')}</Button>}><api.ui.ResourcePicker value={path} onChange={setPath} kinds={['file']} filters={{ extension: 'md' }} allowCustom={false} ariaLabel={uiText('assistant.configuration.choose')} /></api.ui.Modal>}
  </div>
}

const InstructionsPane: FC = () => {
  const [status, setStatus] = React.useState<ConfigurationStatus>(), [selected, setSelected] = React.useState<string>(), [error, setError] = React.useState('')
  const [creating, setCreating] = React.useState(false), [name, setName] = React.useState(''), [saving, setSaving] = React.useState(false)
  const refresh = React.useCallback(() => api.backend.call<ConfigurationStatus>('configuration.status', { scope: 'instructions' }).then(setStatus), [])
  React.useEffect(() => { let live = true; const update = () => { void api.backend.call<ConfigurationStatus>('configuration.status', { scope: 'instructions' }).then(value => { if (live) setStatus(value) }).catch(error => { if (live) setError(String(error)) }) }; update(); const off = api.backend.on('configuration.changed', update), offFiles = api.data.files.onChanged(path => { if (path.endsWith('.md')) update() }); return () => { live = false; off(); offFiles() } }, [])
  const create = async () => {
    if (saving || !name.trim()) return
    setSaving(true)
    try { const { id } = await api.backend.call<{ id: string }>('configuration.instruction.create', { name }); await refresh(); setCreating(false); setName(''); setError(''); setSelected(id) }
    catch (error) { setError(String(error)) } finally { setSaving(false) }
  }
  const current = status?.notes.find(note => note.id === selected)
  const builtIn = status?.notes.filter(note => note.group === 'instructions' && !isDropIn(note)) ?? [], dropIns = status?.notes.filter(isDropIn) ?? []
  const glyph = (id: string) => id === 'global' ? <LuGlobe /> : id === 'external' ? <LuExternalLink /> : id === 'tools' ? <LuSettings /> : id === 'plan' ? <LuPlay /> : id === 'telegram' ? <Telegram /> : id === 'whatsapp' ? <WhatsApp /> : id === 'chatNaming' ? <Chat /> : <FolderOpen />
  return <><Status loading={!status && !error} error={error} />{status?.diagnostics.map(diagnostic => <ErrorNotice key={diagnostic.path} error={`${diagnostic.message}${diagnostic.retained ? ` · ${uiText('assistant.configuration.retained')}` : ''}`} />)}{current
    ? <><CrumbBand backTo={words('instructions')} current={noteName(current)} onBack={() => setSelected(undefined)} /><InstructionEditor key={current.path} scope="instructions" note={current} onRemoved={() => { setSelected(undefined); void refresh() }} /></>
    : <><ListPage title={words('builtInGuidance')} className="assistant-instruction-list"><p className="settings-description assistant-list-note">{words('readyInstructions')}</p>{builtIn.map(note => <ListRow key={note.id} glyph={glyph(note.id)} name={noteName(note)} sub={noteHelp(note)} onOpen={() => setSelected(note.id)} />)}</ListPage>
      {status && <ListPage title={words('dropInNotes')} addLabel={words('addInstruction')} onAdd={() => setCreating(true)} className="assistant-instruction-list"><p className="settings-description assistant-list-note">{words('dropInHelp')}</p>{dropIns.length ? dropIns.map(note => <ListRow key={note.id} glyph={<FolderOpen />} name={noteName(note)} sub={note.path.split('/').pop() ?? ''} onOpen={() => setSelected(note.id)} />) : <p className="assistant-empty">{words('noDropIns')}</p>}</ListPage>}</>}
    {creating && <api.ui.Modal title={words('addInstruction')} size="small" onClose={() => { if (!saving) { setCreating(false); setName('') } }} footer={<Button disabled={saving || !name.trim()} onClick={() => void create()}>{words('createInstruction')}</Button>}>
      <div className="assistant-instruction-label assistant-instruction-name">{words('instructionName')}<TextField ariaLabel={words('instructionName')} value={name} disabled={saving} onChange={setName} /></div>
    </api.ui.Modal>}</>
}

const ContextInstructions: FC<{ scope: 'conversation' | 'channel'; id: string }> = ({ scope, id }) => {
  const [status, setStatus] = React.useState<ConfigurationStatus>(), [error, setError] = React.useState('')
  React.useEffect(() => { let live = true; void api.backend.call<ConfigurationStatus>('configuration.status', { scope, id }).then(value => { if (live) setStatus(value) }).catch(error => { if (live) setError(String(error)) }); return () => { live = false } }, [scope, id])
  return <><Status loading={!status && !error} error={error} />{status?.notes.filter(note => note.group === 'instructions').map(note => <InstructionEditor key={note.path} scope={scope} id={id} note={note} compact />)}</>
}

const PropertySection: FC<{ title: string; children: ReactNode }> = ({ title, children }) => {
  const [open, setOpen] = React.useState(false)
  return <section className="assistant-property-section"><button type="button" className="assistant-property-heading" aria-expanded={open} onClick={() => setOpen(!open)}><ChevronRight className={open ? 'expanded' : ''} />{title}</button>{open && <div className="assistant-property-body">{children}</div>}</section>
}

const DetailSection: FC<{ id: string; title: string; embedded?: boolean; open?: boolean; children: ReactNode }> = ({ id, title, embedded, open = false, children }) => embedded ? <InsightSection id={id} title={title} open={open}>{children}</InsightSection> : <PropertySection title={title}>{children}</PropertySection>

const PropertyRow: typeof api.ui.settings.Row =({ title, description, children }) => <div className="assistant-property-row"><div className="assistant-property-label" title={typeof description === 'string' ? description : undefined}>{title}</div><div className="assistant-property-control">{children}</div></div>

export const ChatDetail: FC<{ summary: AiChatSummary; personalities: AiPersonality[]; connections: AiConnectionStatus[]; backTo: string; onBack: () => void; onChanged: () => Promise<void>; embedded?: boolean; titleField?: boolean }> = ({ summary, backTo, onBack, onChanged, embedded, titleField = !embedded }) => {
  const { store } = useAssistant(), Row = embedded ? PropertyRow : SettingsRow
  const choices = useChoices(), { channels } = useChannels()
  const channel = channels.find(channel => channel.id === summary.channelId)
  const [thread, setThread] = React.useState<AiChatThread | null>(null), [error, setError] = React.useState('')
  React.useEffect(() => {
    const current = store.getSnapshot().active
    if (current?.id === summary.id) { setThread(current); return }
    let live = true
    void readConversation(api, summary.id).then(value => { if (live) setThread(value) }).catch(error => { if (live) setError(String(error)) })
    return () => { live = false }
  }, [summary.id, store])
  const action = async (run: () => Promise<unknown>) => { try { await run(); await onChanged(); setError('') } catch (error) { setError(String(error)) } }
  return <>
    {!embedded && <CrumbBand backTo={backTo} current={summary.title} onBack={onBack} />}
    {error && <ErrorNotice error={error} />}
    {thread && <>
      <div className={embedded ? 'assistant-insight-identity' : undefined}>
        {titleField && <Row title={uiText('assistant.surface.title')}><TextField value={thread.title} ariaLabel={uiText('assistant.surface.title')} onChange={title => setThread({ ...thread, title })} onCommit={title => { void action(() => store.renameChat(thread.id, title)) }} /></Row>}
        <Row title={uiText('assistant.permissions.heading')}><api.ui.AccessControl variant="field" onChange={() => { void action(() => store.reloadConfig()) }} /></Row>
        <Row title={uiText('assistant.surface.pinned')}><Toggle checked={thread.pinned === true} label={uiText('assistant.surface.pinned')} onChange={pinned => { setThread({ ...thread, pinned }); void action(() => store.setPinned(thread.id, pinned)) }} /></Row>
      </div>
      <DetailSection id="behavior" embedded={embedded} open title={words('behavior')}>
        <Row title={words('defaultModel')}><Select ariaLabel={words('defaultModel')} value={modelValue(thread.model)} options={modelOptions(choices.value?.connections ?? [], modelValue(thread.model))} onChange={value => { void action(async () => { const model = parseModelValue(value, choices.value?.connections ?? []); if (value && !model) return; const result = await updateConversation(api, thread.id, { model: model ?? null }); setThread(result.value) }) }} /></Row>
        <Row title={words('defaultProfileId')}><Select ariaLabel={words('defaultProfileId')} value={thread.profileId ?? ''} options={profileOptions(choices.value?.profiles ?? [], thread.profileId ?? '')} onChange={profileId => { void action(async () => { const result = await updateConversation(api, thread.id, { profileId }); setThread(result.value) }) }} /></Row>
      </DetailSection>
      <DetailSection id="instructions" embedded={embedded} title={words('instructions')}>{thread.instructionsPath ? <ContextInstructions scope="conversation" id={thread.id} /> : <p className="settings-description">{words('unsavedInstructions')}</p>}</DetailSection>
      {channel && <DetailSection id="connection" embedded={embedded} title={words('connectionDefaults')}>
        <p className="settings-description">{channel.displayName}</p>
        <Row title={words('defaultProfileId')}><Select ariaLabel={words('connectionPersonality')} value={channel.defaultProfile ?? ''} options={profileOptions(choices.value?.profiles ?? [], channel.defaultProfile ?? '')} onChange={value => { void action(async () => { const result = await api.channels.setConfig(channel.id, { defaultProfile: value || null }, channel.configurationRevisions); if (!result.ok) throw new Error(result.error) }) }} /></Row>
        <Row title={words('defaultModel')}><Select ariaLabel={words('connectionModel')} value={modelValue(channel.defaultRouting?.default)} options={modelOptions(choices.value?.connections ?? [], modelValue(channel.defaultRouting?.default))} onChange={value => { void action(async () => { const model = parseModelValue(value, choices.value?.connections ?? []); if (value && !model) return; const result = await api.channels.setConfig(channel.id, { defaultRouting: model ? { ...(channel.defaultRouting ?? { auto: false, rules: [] }), default: model } : null }, channel.configurationRevisions); if (!result.ok) throw new Error(result.error) }) }} /></Row>
        <ContextInstructions scope="channel" id={channel.id} />
      </DetailSection>}
      <DetailSection id="attachments" embedded={embedded} title={words('attachmentDefaults')}><AttachmentFolder compact /></DetailSection>
    </>}
  </>
}

const ProjectForm: FC<{ context: ProjectContext; pending: boolean; perform(method: string, patch?: Record<string, unknown>): Promise<false | undefined> }> = ({ context, pending, perform }) => {
  const [name, setName] = React.useState(context.project.name), [instructions, setInstructions] = React.useState(context.project.instructions)
  const [dirty, setDirty] = React.useState(false), [saved, setSaved] = React.useState(false), [deleting, setDeleting] = React.useState(false)
  React.useEffect(() => { if (!dirty) { setName(context.project.name); setInstructions(context.project.instructions) } }, [context.project.name, context.project.instructions, dirty])
  const edit = () => { setDirty(true); setSaved(false) }
  return <div className="assistant-project-form">
    <p className="settings-description">{uiText('assistant.project.setupHelp')}</p>
    <SettingsRow title={words('name')}><RowControl><TextField ariaLabel={words('name')} value={name} disabled={pending} onChange={value => { setName(value); edit() }} /></RowControl></SettingsRow>
    <section className="assistant-project-section">
      <div className="assistant-project-section-head"><Folder /><h4>{uiText('assistant.settings.workingFolders')}</h4><button type="button" className="assistant-btn assistant-btn-ghost" disabled={pending} onClick={() => void perform('addFolder')}><Plus />{uiText('assistant.project.addFolder')}</button></div>
      <p className="settings-description">{uiText('assistant.project.folderHelp')}</p>
      {!context.roots.length && <div className="assistant-project-empty">{uiText('assistant.project.noFolders')}</div>}
      {context.roots.map(root => <div className="assistant-project-folder" key={root.id}><FolderOpen /><div><strong>{root.name}</strong><span>{root.path}</span></div><button type="button" className="assistant-iconbtn" disabled={pending} aria-label={`${uiText('assistant.project.removeFolder')}: ${root.name}`} title={uiText('assistant.project.removeFolder')} onClick={() => void perform('removeFolder', { rootId: root.id })}><X /></button></div>)}
    </section>
    <section className="assistant-project-section">
      <div className="assistant-project-section-head"><LuScrollText /><h4>{uiText('assistant.configuration.note.project')}</h4></div>
      <p className="settings-description">{uiText('assistant.project.instructionHelp')}</p>
      <textarea className="assistant-instruction-text" aria-label={uiText('assistant.configuration.note.project')} placeholder={uiText('assistant.project.instructionPlaceholder')} value={instructions} disabled={pending} onChange={event => { setInstructions(event.target.value); edit() }} />
    </section>
    <div className="assistant-connection-footer"><button type="button" className="assistant-connection-save" disabled={pending || !dirty || !name.trim()} onClick={() => { void perform('update', { name: name.trim(), instructions, expectedRevision: context.project.configurationRevision }).then(result => { if (result !== false) { setDirty(false); setSaved(true) } }) }}>{pending ? words('saving') : uiText('auto.efc007a393f6')}</button>{saved && <span className="assistant-connection-saved" role="status">{uiText('auto.f133b2924e9e')}</span>}</div>
    <PropertySection title={uiText('assistant.project.manage')}>
      <ConfigurationLinks scope="project" id={context.project.id} />
      <p className="settings-description">{uiText('assistant.project.deleteDetail')}</p>
      <div className="assistant-project-manage">{deleting ? <><button type="button" className="assistant-btn assistant-btn-ghost assistant-project-delete" disabled={pending} onClick={() => void perform('delete')}><Trash />{uiText('assistant.project.delete')}</button><button type="button" className="assistant-btn assistant-btn-ghost" disabled={pending} onClick={() => setDeleting(false)}><X />{uiText('assistant.project.cancel')}</button></> : <button type="button" className="assistant-btn assistant-btn-ghost assistant-project-delete" disabled={pending} onClick={() => setDeleting(true)}><Trash />{uiText('assistant.project.delete')}</button>}</div>
    </PropertySection>
  </div>
}

export const ProjectsPane: FC = () => {
  const selected = React.useSyncExternalStore(projectSelection.subscribe, projectSelection.getSnapshot)
  const [projects, setProjects] = React.useState<AssistantProject[]>([]), [context, setContext] = React.useState<ProjectContext | null>(null)
  const [pending, setPending] = React.useState(false), [error, setError] = React.useState(''), [loaded, setLoaded] = React.useState(false)
  const request = <T,>(method: string, payload?: unknown) => api.backend.call<T>('projects.request', { method, payload })
  const refresh = React.useCallback(async () => { setProjects(await api.backend.call<AssistantProject[]>('projects.request', { method: 'list' })); setLoaded(true) }, [])
  React.useEffect(() => { void refresh().catch(error => setError(String(error))); return api.backend.on('projects.changed', () => { void refresh().catch(error => setError(String(error))) }) }, [refresh])
  React.useEffect(() => {
    let live = true
    setContext(null)
    const update = () => { if (selected) void request<ProjectContext>('context', { id: selected }).then(value => { if (live) setContext(value) }).catch(error => { if (live) setError(String(error)) }) }
    update()
    const off = api.data.files.onChanged(path => { if (path.endsWith('.md')) { update(); void refresh().catch(error => { if (live) setError(String(error)) }) } })
    return () => { live = false; off() }
  }, [selected, refresh])
  const perform = async (method: string, patch: Record<string, unknown> = {}) => {
    setPending(true)
    try { const value = await request<ProjectContext>(method, { id: selected, ...patch }); if (method === 'delete') { projectSelection.select(); setContext(null) } else setContext(value); await refresh(); setError('') }
    catch (error) { setError(String(error)); return false } finally { setPending(false) }
  }
  return <>{error && <ErrorNotice error={error} />}{selected ? <>
    <CrumbBand backTo={uiText('assistant.project.projects')} current={context?.project.name ?? ''} onBack={() => projectSelection.select()} />
    {!context && <Status loading pending={pending} error={error} />}
    {context && <ProjectForm key={context.project.id} context={context} pending={pending} perform={perform} />}
  </> : <ListPage title={uiText('assistant.project.projects')}>{projects.map(project => <ListRow key={project.id} glyph={<Folder />} name={project.name} sub={uiText('assistant.project.folders', { count: project.folders.length })} onOpen={() => projectSelection.select(project.id)} />)}{!loaded && !error && <Status loading />}{loaded && !projects.length && <p className="assistant-empty">{uiText('assistant.settings.noProjects')}</p>}</ListPage>}</>
}

const ConnectionDetail: FC<{ channel: ChannelInfo; onBack(): void; onChanged(): Promise<void> }> = ({ channel, onBack, onChanged }) => {
  const [secrets, setSecrets] = React.useState<Record<string, string>>({}), [error, setError] = React.useState(''), [confirmDelete, setConfirmDelete] = React.useState(false)
  const [draft, setDraft] = React.useState(() => ({ name: channel.displayName, allowFrom: (channel.allowFrom ?? []).join(', '), ...Object.fromEntries((['phoneNumberId', 'graphVersion', 'webhookPort', 'publicCallbackUrl'] as const).map(key => [key, String(channel[key] ?? '')])) } as Record<string, string>))
  const [pending, setPending] = React.useState(false), [dirty, setDirty] = React.useState(false), [saved, setSaved] = React.useState(false)
  const [draftRevision, setDraftRevision] = React.useState(channel.configurationRevisions)
  React.useEffect(() => { if (!dirty) setDraftRevision(channel.configurationRevisions) }, [channel.configurationRevisions, dirty])
  // Somebody was paired or allowed meanwhile: a later Save must not take them off the list again.
  const allowed = (channel.allowFrom ?? []).join(', ')
  React.useEffect(() => { if (!dirty) setDraft(current => ({ ...current, allowFrom: allowed })) }, [allowed, dirty])
  const busy = React.useRef(false)
  const run = async (operation: () => Promise<{ ok: boolean; error?: string }>) => {
    if (busy.current) return false
    busy.current = true; setPending(true); setSaved(false)
    try { const result = await operation(); if (!result.ok) throw new Error(result.error); setError(''); await onChanged(); return true } catch (error) { setError(String(error)); return false } finally { busy.current = false; setPending(false) }
  }
  const change = (key: string, value: string) => { setDraft(current => ({ ...current, [key]: value })); setDirty(true); setSaved(false) }
  const field = (key: string, label: string) => <RowControl><TextField ariaLabel={label} value={draft[key]} disabled={pending} onChange={value => change(key, value)} /></RowControl>
  const save = async () => {
    const ok = await run(async () => {
      const check = (result: { ok: boolean; error?: string }) => { if (!result.ok) throw new Error(result.error) }
      const config: Parameters<typeof api.channels.setConfig>[1] = { name: draft.name.trim(), allowFrom: draft.allowFrom.split(',').map(item => item.trim()).filter(Boolean) }
      if (channel.type === 'whatsapp') Object.assign(config, Object.fromEntries((['phoneNumberId', 'graphVersion', 'webhookPort', 'publicCallbackUrl'] as const).map(key => [key, draft[key].trim() ? key === 'webhookPort' ? Number(draft[key]) : draft[key].trim() : null])))
      const saved = await api.channels.setConfig(channel.id, config, draftRevision)
      check(saved)
      setDraftRevision(saved.data?.configurationRevisions)
      for (const key of ['token', 'verifyToken', 'appSecret'] as const) if (secrets[key]) {
        check(key === 'token' ? await api.channels.setSecret(channel.id, secrets[key]) : await api.channels.setSecretField(channel.id, key, secrets[key]))
        setSecrets(current => ({ ...current, [key]: '' }))
      }
      return { ok: true }
    })
    if (ok) { setDirty(false); setSaved(true) }
  }
  const fields: Array<{ key: 'token' | 'verifyToken' | 'appSecret'; label: string }> = channel.type === 'whatsapp' ? [{ key: 'token', label: uiText('auto.f69d5c7e6ea9') }, { key: 'verifyToken', label: uiText('auto.f952bc03ff37') }, { key: 'appSecret', label: uiText('auto.b2bd6aa20a30') }] : [{ key: 'token', label: uiText('auto.617a9b4cdbe6') }]
  return <><CrumbBand backTo={channel.type === 'telegram' ? 'Telegram' : 'WhatsApp'} current={channel.displayName} onBack={onBack} />
    <Section title={words('status')}>
      <SettingsRow title={<span className="assistant-connection-state"><span className={`assistant-connection-indicator${channel.connected ? ' is-connected' : ''}`} />{connectionState(channel)}</span>} description={words('statusHelp')}><Button disabled={pending} onClick={() => void run(() => channel.running ? api.channels.stop(channel.id, channel.configurationRevisions) : api.channels.start(channel.id, channel.configurationRevisions))}>{channel.running ? uiText('auto.9e253470c876') : uiText('auto.952f375412e8')}</Button></SettingsRow>
    </Section>
    <ChannelSetup channel={channel} />
    <ChannelAccess channel={channel} onChanged={onChanged} />
    <Section title={words('connection')}>
      <SettingsRow title={words('name')}>{field('name', words('name'))}</SettingsRow>
      <SettingsRow title={words('allowFrom')} description={words('allowFromHelp')}>{field('allowFrom', words('allowFrom'))}</SettingsRow>
      {/* Telegram's group ids are negative. */}
      {channel.type === 'telegram' && draft.allowFrom.split(',').some(item => /^-\d/.test(item.trim())) && <p className="assistant-empty" role="note">{words('allowFromGroup')}</p>}
      {channel.type === 'whatsapp' && (['phoneNumberId', 'graphVersion', 'webhookPort', 'publicCallbackUrl'] as const).map(key => <SettingsRow key={key} title={words(key)}>{field(key, words(key))}</SettingsRow>)}
      <SettingsRow title={words('channelId')}><span className="assistant-readonly-value">{channel.id}</span></SettingsRow>
    </Section>
    <Section title={words('credentials')} description={uiText('assistant.configuration.credentials')}>
      {fields.map(field => <SettingsRow key={field.key} title={field.label}><RowControl><TextField type="password" value={secrets[field.key] ?? ''} ariaLabel={field.label} disabled={pending} onChange={value => { setSecrets(current => ({ ...current, [field.key]: value })); setSaved(false) }} /></RowControl></SettingsRow>)}
    </Section>
    <div className="assistant-connection-footer">
      <button type="button" className="assistant-connection-save" disabled={pending || (!dirty && !Object.values(secrets).some(Boolean))} onClick={() => void save()}>{pending ? words('saving') : uiText('auto.efc007a393f6')}</button>
      {saved && <span className="assistant-connection-saved" role="status">{uiText('auto.f133b2924e9e')}</span>}
      {channel.configurationApplication && <p className="assistant-connection-error" role="status">{channel.configurationApplication.reason}</p>}
      {(error || channel.error) && <p className="assistant-connection-error" role="alert">{cleanErrorMessage(error || channel.error || '')}</p>}
    </div>
    <Section>
      <SettingsRow title={words('removeConnection')} description={words('removeConnectionHelp')}><RowControl>{confirmDelete ? <><Button variant="danger" disabled={pending} onClick={() => void run(async () => { const result = await api.channels.remove(channel.id, draftRevision); if (result.ok) onBack(); return result })}><span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}><Trash />{uiText('auto.2a8865aab33b')}</span></Button><Button variant="ghost" onClick={() => setConfirmDelete(false)}><span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}><X />{uiText('auto.77dfd2135f4d')}</span></Button></> : <Button variant="ghost" onClick={() => setConfirmDelete(true)}><span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}><Trash />{uiText('auto.e963907dac5c')}</span></Button>}</RowControl></SettingsRow>
    </Section>
  </>
}

const ChannelPane: FC<{ type: 'telegram' | 'whatsapp' }> = ({ type }) => {
  const [configurationRevisions, setConfigurationRevisions] = React.useState<Record<string, number>>()
  const [channels, setChannels] = React.useState<ChannelInfo[]>([]), [selected, setSelected] = React.useState<string | null>(null), [error, setError] = React.useState(''), [loaded, setLoaded] = React.useState(false), [adding, setAdding] = React.useState(false)
  const refresh = React.useCallback(async () => { const result = await api.channels.list(); if (!result.ok) throw new Error(result.error); setChannels(result.data?.channels ?? []); setConfigurationRevisions(result.data?.configurationRevisions); setLoaded(true); setError('') }, [])
  React.useEffect(() => {
    let live = true
    const update = () => { if (live) void refresh().catch(error => { if (live) setError(String(error)) }) }
    update()
    const off = api.backend.on('channels.changed', update), offFiles = api.data.files.onChanged(path => { if (path.endsWith('.md')) update() })
    return () => { live = false; off(); offFiles() }
  }, [refresh])
  const list = channels.filter(channel => channel.type === type), current = list.find(channel => channel.id === selected), label = type === 'telegram' ? 'Telegram' : 'WhatsApp'
  if (current) return <ConnectionDetail key={current.id} channel={current} onBack={() => setSelected(null)} onChanged={refresh} />
  const add = async () => { if (adding) return; setAdding(true); try { const result = await api.channels.add(type, `${label} ${list.length + 1}`, configurationRevisions); if (!result.ok) throw new Error(result.error); await refresh(); if (result.data?.id) setSelected(result.data.id) } catch (error) { setError(String(error)) } finally { setAdding(false) } }
  return <>{error && <ErrorNotice error={error} />}
    <ListPage title={uiText('auto.8f3509b64e0e')} addLabel={uiText('assistant.configuration.addConnection')} onAdd={() => void add()}><Status loading={!loaded && !error} pending={adding} />{loaded && !list.length && <p className="assistant-empty">{uiText('auto.032029fdbd4e')}</p>}{list.map(channel => <ListRow key={channel.id} glyph={type === 'telegram' ? <Telegram /> : <WhatsApp />} name={channel.displayName} sub={connectionState(channel)} onOpen={() => setSelected(channel.id)} />)}</ListPage>
    <Section title={words('sidebar')}><ChannelVisibility type={type} /></Section>
  </>
}

const PersonalitiesPane: FC = () => {
  const read = React.useCallback(async () => { const result = await api.assistant.listPersonalities(); if (!result.ok) throw new Error(result.error); return result.data?.personalities ?? [] }, [])
  const state = useSettingsResource(read), prefs = useMarkdownSettings()
  const [selected, setSelected] = React.useState<string>(), [creating, setCreating] = React.useState(false), [name, setName] = React.useState(''), [removing, setRemoving] = React.useState(false)
  const checked = async (work: Promise<{ ok: boolean; error?: string }>) => { const result = await work; if (!result.ok) throw new Error(result.error) }
  const defaultId = prefs.settings?.defaultProfileId || 'default', current = state.value?.find(profile => profile.id === selected)
  const create = () => state.save(async () => {
    const config = await api.assistant.getConfig(); if (!config.ok || !config.data) throw new Error(config.error)
    const id = `profile-${crypto.randomUUID()}`
    await checked(api.assistant.savePersonality({ id, configurationRevision: 0, name: name.trim(), isDefault: false, instructions: '', routing: config.data.routing }))
    setCreating(false); setName(''); setSelected(id)
  })
  if (current) return <>
    <CrumbBand backTo={words('personalities')} current={current.name} onBack={() => { setSelected(undefined); setRemoving(false) }} />
    <Status error={state.error || prefs.error} />
    <Section title={words('personality')}>
      <SettingsRow title={words('name')}><SavedText label={words('name')} value={current.name} disabled={state.pending} onSave={next => next.trim() ? state.save(() => checked(api.assistant.savePersonality({ ...current, name: next.trim() }))) : Promise.resolve(false)} /></SettingsRow>
      <SettingsRow title={words('instructions')} description={current.instructionsPath || words('personalityInstructionsHelp')}><Button variant="ghost" disabled={!current.instructionsPath} {...(current.instructionsPath ? fileOpenHandlers(current.instructionsPath) : {})}><span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}><FolderOpen />{words('openNote')}</span></Button></SettingsRow>
      <SettingsRow title={words('useForNewChats')} description={words('useForNewChatsHelp')}><Toggle label={words('useForNewChats')} checked={defaultId === current.id} disabled={prefs.pending || !prefs.settings || (defaultId === current.id && current.id === 'default')} onChange={on => { void prefs.set('defaultProfileId', on ? current.id : 'default') }} /></SettingsRow>
    </Section>
    {current.id !== 'default' && <Section>
      <SettingsRow title={words('deletePersonality')} description={words('deletePersonalityHelp')}><RowControl>{removing ? <><Button variant="danger" disabled={state.pending} onClick={() => { void (async () => { if (defaultId === current.id) await prefs.set('defaultProfileId', 'default'); if (await state.save(() => checked(api.assistant.deletePersonality(current.id, current.configurationRevision)))) { setRemoving(false); setSelected(undefined) } })() }}><span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}><Trash />{words('delete')}</span></Button><Button variant="ghost" onClick={() => setRemoving(false)}><span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}><X />{words('cancel')}</span></Button></> : <Button variant="ghost" onClick={() => setRemoving(true)}><span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}><Trash />{words('delete')}</span></Button>}</RowControl></SettingsRow>
    </Section>}
  </>
  return <>{(state.error || prefs.error) && <ErrorNotice error={state.error || prefs.error} />}
    <ListPage title={words('personalities')} addLabel={words('addPersonality')} onAdd={() => setCreating(true)}>
      <p className="settings-description assistant-list-note">{words('personalitiesHelp')}</p>
      <Status loading={!state.value && !state.error} />
      {state.value?.map(profile => <ListRow key={profile.id} glyph={<LuSparkles />} name={profile.name} sub={profile.id === defaultId ? words('usedForNewChats') : words(profile.id === 'default' ? 'builtInPersonality' : 'customPersonality')} onOpen={() => setSelected(profile.id)} />)}
    </ListPage>
    {creating && <api.ui.Modal title={words('addPersonality')} size="small" onClose={() => { if (!state.pending) { setCreating(false); setName('') } }} footer={<Button disabled={state.pending || !name.trim()} onClick={() => void create()}>{words('createInstruction')}</Button>}>
      <div className="assistant-instruction-label assistant-instruction-name">{words('name')}<TextField ariaLabel={words('name')} value={name} disabled={state.pending} onChange={setName} /></div>
    </api.ui.Modal>}
  </>
}

interface SkillRow { name: string; description: string; argument?: string; source: 'bundled' | 'user'; enabled: boolean; requires: Array<'web' | 'project'>; folder?: string; shadows?: boolean }
interface SkillListing { folder: string; commandsFolder: string; skills: SkillRow[]; issues: Array<{ path: string; message: string }> }

/** Opens one of the user's folders in the file manager, creating it first so the button works before anything is in it. */
const FolderRow: FC<{ title: string; description: string; kind: 'skills' | 'commands'; path: string }> = ({ title, description, kind, path }) => <SettingsRow title={title} description={`${description} ${path}`}>
  <Button variant="ghost" onClick={() => { void api.backend.call('skills.folder', { kind }).then(() => api.files.revealInFinder(path)).catch(() => api.files.revealInFinder(path)) }}><span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}><FolderOpen />{words('openFolder')}</span></Button>
</SettingsRow>

/** Settings → Assistant → Skills: the included and the user's own skills, each with its switch, and the two folders. */
const SkillsPane: FC = () => {
  const read = React.useCallback(() => api.backend.call<SkillListing>('skills.list', {}), [])
  const state = useSettingsResource(read)
  // Settings and every Markdown note change (SKILL.md, command notes) refresh the listing through the resource itself.
  const toggle = (skill: SkillRow, enabled: boolean) => state.save(() => api.backend.call('skills.setEnabled', { name: skill.name, enabled }))
  const row = (skill: SkillRow) => <SettingsRow key={`${skill.source}:${skill.name}`} title={`/${skill.name}${skill.argument ? ` ${skill.argument}` : ''}`} description={[skill.description, ...(skill.shadows ? [words('skillReplaces')] : []), ...(skill.requires.includes('web') ? [words('skillNeedsWeb')] : []), ...(skill.requires.includes('project') ? [words('skillNeedsProject')] : [])].join(' · ')}>
    <Toggle label={uiText('assistant.preferences.skillOn', { name: skill.name })} checked={skill.enabled} disabled={state.pending} onChange={on => { void toggle(skill, on) }} />
  </SettingsRow>
  const listing = state.value, bundled = listing?.skills.filter(skill => skill.source === 'bundled') ?? [], own = listing?.skills.filter(skill => skill.source === 'user') ?? []
  return <>
    <Status loading={!listing && !state.error} error={state.error} />
    {listing?.issues.map(issue => <ErrorNotice key={issue.path} error={`${issue.path}: ${issue.message}`} />)}
    {listing && <>
      <Section title={words('bundledSkills')} description={words('skillsHelp')}>{bundled.map(row)}</Section>
      <Section title={words('ownSkills')} description={words('ownSkillsHelp')}>
        {own.length ? own.map(row) : <p className="assistant-empty">{words('noOwnSkills')}</p>}
        <FolderRow title={words('skillsFolder')} description="" kind="skills" path={listing.folder} />
      </Section>
      <Section title={words('customCommands')}><FolderRow title={words('customCommands')} description={words('customCommandsHelp')} kind="commands" path={listing.commandsFolder} /></Section>
    </>}
  </>
}

/** Settings → Assistant: every area as one row with its current state, so the whole setup reads at a glance. */
const Overview: FC = () => {
  const prefs = useMarkdownSettings(), choices = useChoices()
  const [notes, setNotes] = React.useState<ConfigurationNote[]>(), [projects, setProjects] = React.useState<AssistantProject[]>(), [channels, setChannels] = React.useState<ChannelInfo[]>(), [skills, setSkills] = React.useState<SkillRow[]>()
  React.useEffect(() => {
    let live = true
    const readNotes = coalesced(async () => { const status = await api.backend.call<ConfigurationStatus>('configuration.status', { scope: 'instructions' }); if (live) setNotes(status.notes) })
    const readProjects = coalesced(async () => { const list = await api.backend.call<AssistantProject[]>('projects.request', { method: 'list' }); if (live) setProjects(list) })
    const readChannels = coalesced(async () => { const result = await api.channels.list(); if (live && result.ok) setChannels(result.data?.channels ?? []) })
    const readSkills = coalesced(async () => { const listing = await api.backend.call<SkillListing>('skills.list', {}); if (live) setSkills(listing.skills) })
    void readNotes(); void readProjects(); void readChannels(); void readSkills()
    const offs = [api.backend.on('configuration.changed', () => { void readNotes() }), api.backend.on('projects.changed', () => { void readProjects() }), api.backend.on('channels.changed', () => { void readChannels() }), api.backend.on('configuration.changed', () => { void readSkills() }), api.data.files.onChanged(path => { if (path.endsWith('.md')) { void readNotes(); void readProjects(); void readChannels() } })]
    return () => { live = false; for (const off of offs) off() }
  }, [])
  const settings = prefs.settings, profiles = choices.value?.profiles, open = (section: string) => () => api.workspace.openSettings(`plugin:${PLUGIN_ID}#${section}`)
  const model = settings && (settings.defaultModel ? modelOptions(choices.value?.connections ?? [], settings.defaultModel).find(option => option.value === settings.defaultModel)?.label ?? settings.defaultModel : uiText('assistant.settings.automatic'))
  const personality = settings && (profiles?.find(profile => profile.id === (settings.defaultProfileId || 'default'))?.name ?? settings.defaultProfileId)
  const channel = (type: 'telegram' | 'whatsapp') => {
    if (!channels) return undefined
    const list = channels.filter(item => item.type === type), hidden = settings && !settings[type === 'telegram' ? 'showTelegram' : 'showWhatsApp']
    return [list.length ? uiText('assistant.preferences.summaryConnections', { connected: list.filter(item => item.connected).length, count: list.length }) : words('noConnections'), ...(hidden ? [words('hiddenInSidebar')] : [])].join(' · ')
  }
  const builtIn = notes?.filter(note => note.group === 'instructions' && !isDropIn(note)).length, extra = notes?.filter(isDropIn).length
  return <>
    <Status error={prefs.error || choices.error} />
    <ListPage title={words('conversations')}>
      <ListRow glyph={<Chat />} name={uiText('plugin.assistant.section.chat')} sub={settings ? uiText('assistant.preferences.summaryChat', { model: model ?? '', personality: personality ?? '' }) : words('chatSummaryFallback')} onOpen={open('chat')} />
      <ListRow glyph={<LuSparkles />} name={words('personalities')} sub={profiles?.length ? profiles.map(profile => profile.name).join(', ') : uiText('assistant.settings.personalitiesDescription')} onOpen={open('personalities')} />
      <ListRow glyph={<FolderOpen />} name={words('instructions')} sub={notes ? uiText('assistant.preferences.summaryInstructions', { builtIn: builtIn ?? 0, extra: extra ?? 0 }) : uiText('assistant.instructions.description')} onOpen={open('instructions')} />
      <ListRow glyph={<LuSquareSlash />} name={words('skills')} sub={skills ? uiText('assistant.preferences.summarySkills', { count: skills.filter(skill => skill.enabled).length }) : uiText('assistant.settings.skillsDescription')} onOpen={open('skills')} />
      <ListRow glyph={<Folder />} name={uiText('assistant.project.projects')} sub={projects?.length ? projects.map(project => project.name).join(', ') : projects ? uiText('assistant.settings.noProjects') : uiText('assistant.settings.projectsDescription')} onOpen={open('projects')} />
    </ListPage>
    <ListPage title={words('channels')}>
      <ListRow glyph={<Telegram />} name="Telegram" sub={channel('telegram') ?? words('channelSummaryFallback')} onOpen={open('telegram')} />
      <ListRow glyph={<WhatsApp />} name="WhatsApp" sub={channel('whatsapp') ?? words('channelSummaryFallback')} onOpen={open('whatsapp')} />
    </ListPage>
    <Section title={words('data')}><Storage /></Section>
  </>
}

export const Settings: FC<{ section?: string }> = ({ section }) => {
  return <div className="assistant-settings">{section === 'projects' ? <ProjectsPane /> : section === 'telegram' || section === 'whatsapp' ? <ChannelPane type={section} /> : section === 'instructions' ? <InstructionsPane /> : section === 'chat' ? <ChatPreferences /> : section === 'personalities' ? <PersonalitiesPane /> : section === 'skills' ? <SkillsPane /> : <Overview />}</div>
}
