import type { AssistantProject, AiChatSummary } from './types'
import type { ProjectRoot } from '@valley/plugin-sdk/pluginExecution'
import { api, React } from './runtime'
import { LuSettings } from './settingsIcons'
import { uiText } from './localization'
import { PLUGIN_ID } from './identity'
import { Folder, FolderOpen, FolderPlus, Plus, X, ChevronRight, Compose, More, Pencil, Trash } from './icons'
import { opensInNewTab } from './tabs'

export interface ProjectContext { project: AssistantProject; roots: ProjectRoot[] }
let selectedProject: string | undefined
const projectListeners = new Set<() => void>()
export const projectSelection = {
  subscribe(listener: () => void) { projectListeners.add(listener); return () => { projectListeners.delete(listener) } },
  getSnapshot() { return selectedProject },
  select(id?: string) { selectedProject = id; for (const listener of projectListeners) listener() }
}
export function openProjectSettings(id: string): void {
  projectSelection.select(id)
  api.workspace.openSettings(`plugin:${PLUGIN_ID}#projects`)
}
const request = <T,>(method: string, payload?: unknown): Promise<T> => api.backend.call<T>('projects.request', { method, payload })
/** Edit project: name and source folders. Removals and the name apply on Save; a folder added here is revoked again on Cancel. */
export function ProjectEditor({ id, onClose }: { id: string; onClose(): void }): React.ReactElement {
  const [context, setContext] = React.useState<ProjectContext | null>(null)
  const [name, setName] = React.useState('')
  const [removed, setRemoved] = React.useState<string[]>([])
  const [pending, setPending] = React.useState(false), [error, setError] = React.useState(''), [confirming, setConfirming] = React.useState(false)
  const original = React.useRef<string[]>([])
  React.useEffect(() => {
    let live = true
    void request<ProjectContext>('context', { id }).then(value => { if (!live) return; original.current = value.roots.map(root => root.id); setContext(value); setName(value.project.name) })
      .catch(error => { if (live) setError(error instanceof Error ? error.message : String(error)) })
    return () => { live = false }
  }, [id])
  const run = (work: () => Promise<void>): void => {
    if (pending) return
    setPending(true); setError('')
    void work().catch(error => setError(error instanceof Error ? error.message : String(error))).finally(() => setPending(false))
  }
  const roots = context?.roots.filter(root => !removed.includes(root.id)) ?? []
  const cancel = (): void => run(async () => {
    for (const root of context?.roots ?? []) if (!original.current.includes(root.id)) await request('removeFolder', { id, rootId: root.id })
    onClose()
  })
  const save = (): void => {
    if (!context || !name.trim()) return
    run(async () => {
      let current = context
      for (const rootId of removed) current = await request<ProjectContext>('removeFolder', { id, rootId })
      if (name.trim() !== current.project.name) await request('update', { id, name: name.trim(), expectedRevision: current.project.configurationRevision })
      onClose()
    })
  }
  return <api.ui.Modal title={uiText('assistant.project.edit')} size="small" bodyClassName="assistant-project-edit-body" onClose={cancel} footer={<div className="assistant-project-edit-footer">
    <button type="button" className="assistant-project-edit-remove" disabled={pending || !context} onClick={() => { if (confirming) run(async () => { await request('delete', { id }); onClose() }); else setConfirming(true) }}><Trash />{uiText('assistant.project.delete')}</button>
    <button type="button" className="assistant-project-edit-cancel" disabled={pending} onClick={() => { if (confirming) setConfirming(false); else cancel() }}>{uiText('assistant.project.cancel')}</button>
    {!confirming && <button type="button" className="assistant-project-edit-save" disabled={pending || !context || !name.trim()} onClick={save}>{uiText('auto.efc007a393f6')}</button>}
  </div>}>
    <div className="assistant-project-edit">
      <label className="assistant-project-edit-name"><span><Folder /></span><input aria-label={uiText('assistant.project.name')} placeholder={uiText('assistant.project.name')} value={name} maxLength={256} disabled={pending || !context} onChange={event => setName(event.target.value)} onKeyDown={event => { if (event.key === 'Enter' && !event.nativeEvent.isComposing) { event.preventDefault(); save() } }} /></label>
      <h4>{uiText('assistant.project.sourceFolders')}</h4>
      <div className="assistant-project-edit-folders">
        {roots.map(root => <div className="assistant-project-edit-folder" key={root.id} title={root.path}><Folder /><span>{root.name}</span><button type="button" className="assistant-iconbtn" disabled={pending} aria-label={`${uiText('assistant.project.removeFolder')}: ${root.name}`} title={uiText('assistant.project.removeFolder')} onClick={() => setRemoved(current => [...current, root.id])}><X /></button></div>)}
        <button type="button" className="assistant-project-edit-add" disabled={pending || !context} onClick={() => run(async () => { setContext(await request<ProjectContext>('addFolder', { id })) })}><FolderPlus />{uiText('assistant.project.addFolder')}</button>
      </div>
      {confirming && <p className="assistant-project-edit-note" role="alert">{uiText('assistant.project.deleteDetail')}</p>}
      {error && <p className="assistant-project-error" role="alert">{error}</p>}
    </div>
  </api.ui.Modal>
}

export function ProjectMode({ projectId, chats, busy, onSelect, onNewChat, onOpen, renderChat, query = '', onProjectsChange }: {
  renderChat?(chat: AiChatSummary): import('react').ReactNode; query?: string; onProjectsChange?(projects: AssistantProject[]): void
  projectId?: string; chats: AiChatSummary[]; busy: boolean; onSelect(id?: string): Promise<void>; onNewChat(id: string): void; onOpen(id: string, newTab?: boolean): void
}): React.ReactElement {
  const [projects, setProjects] = React.useState<AssistantProject[]>([])
  const [loaded, setLoaded] = React.useState(false)
  const [collapsed, setCollapsed] = React.useState(false)
  const [expanded, setExpanded] = React.useState<Record<string, boolean>>({})
  const [showAll, setShowAll] = React.useState<Record<string, boolean>>({})
  const [editing, setEditing] = React.useState<string>()
  const [name, setName] = React.useState('')
  const [creating, setCreating] = React.useState(false)
  const [pending, setPending] = React.useState(false)
  const [error, setError] = React.useState('')
  React.useEffect(() => { let current = true; void request<AssistantProject[]>('list').then(value => { if (current) { setProjects(value); setLoaded(true) } }).catch(error => { if (current) setError(String(error)) }); return () => { current = false } }, [projectId])
  React.useEffect(() => { if (loaded) onProjectsChange?.(projects) }, [loaded, projects, onProjectsChange])
  React.useEffect(() => api.backend.on('projects.changed', () => { void request<AssistantProject[]>('list').then(setProjects).catch(error => setError(String(error))) }), [])
  const perform = async (work: () => Promise<void>): Promise<void> => {
    setPending(true); setError('')
    try { await work() } catch (error) { setError(error instanceof Error ? error.message : String(error)) } finally { setPending(false) }
  }
  const create = (): void => {
    if (!name.trim() || busy || pending) return
    void perform(async () => { const created = await request<AssistantProject>('create', { name }); setProjects(current => [...current, created]); setCreating(false); setName(''); await onSelect(created.id) })
  }
  const disabled = busy || pending
  const [renaming, setRenaming] = React.useState<string>()
  const renameProject = (project: AssistantProject, value?: string): void => {
    setRenaming(undefined)
    const next = value?.trim()
    if (!next || next === project.name) return
    setProjects(current => current.map(item => item.id === project.id ? { ...item, name: next } : item))
    void perform(async () => { await request('update', { id: project.id, name: next, expectedRevision: project.configurationRevision }) })
      .then(() => request<AssistantProject[]>('list').then(setProjects)).catch(() => {})
  }
  const openMenu = (event: React.MouseEvent, project: AssistantProject): void => {
    event.preventDefault(); event.stopPropagation()
    void api.ui.openMenu([
      { label: uiText('assistant.project.newChat'), icon: <Compose className="" />, onSelect: () => onNewChat(project.id) },
      { label: uiText('assistant.project.edit'), icon: <Pencil className="" />, onSelect: () => setEditing(project.id) },
      { label: uiText('assistant.sidebar.projectSettings'), icon: <LuSettings />, onSelect: () => openProjectSettings(project.id) }
    ], { x: event.clientX, y: event.clientY })
  }
  return <div className="assistant-projects">
    <div className="assistant-project-section-heading">
      <button className="assistant-section-toggle" aria-expanded={!collapsed} onClick={() => setCollapsed(!collapsed)}>{uiText('assistant.project.projects')}<ChevronRight className={collapsed ? '' : 'is-expanded'} /></button>
      <button className="assistant-iconbtn" title={uiText('assistant.project.new')} aria-label={uiText('assistant.project.new')} disabled={disabled} aria-expanded={creating} onClick={() => { setCollapsed(false); setCreating(!creating) }}><Plus /></button>
    </div>
    {!collapsed && projects.filter(project => !query.trim() || project.name.toLocaleLowerCase().includes(query.trim().toLocaleLowerCase()) || chats.some(chat => chat.projectId === project.id)).map(project => {
      const open = expanded[project.id] ?? (Boolean(query.trim()) || projectId === project.id)
      const projectChats = chats.filter(chat => chat.projectId === project.id)
      const all = showAll[project.id]
      return <div className="assistant-project-tree" key={project.id}>
        <div className="assistant-project-tree-row" onContextMenu={event => openMenu(event, project)}>
          {renaming === project.id ? <div className="assistant-project-tree-toggle is-renaming">{open ? <FolderOpen /> : <Folder />}<input autoFocus className="assistant-thread-rename" aria-label={uiText('assistant.project.name')} defaultValue={project.name} maxLength={256} spellCheck={false} onFocus={event => event.currentTarget.select()}
            onBlur={event => renameProject(project, event.currentTarget.value)} onKeyDown={event => {
              if (event.key === 'Enter') { event.preventDefault(); renameProject(project, event.currentTarget.value) }
              if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); renameProject(project) }
            }} /></div>
            : <button className="assistant-project-tree-toggle" aria-expanded={open} onClick={() => setExpanded(current => ({ ...current, [project.id]: !open }))} onDoubleClick={event => { event.preventDefault(); setRenaming(project.id) }} onKeyDown={event => { if (event.key === 'F2') { event.preventDefault(); setRenaming(project.id) } }}>{open ? <FolderOpen /> : <Folder />}<span>{project.name}</span></button>}
          {renaming !== project.id && <><button className="assistant-iconbtn assistant-row-actions" title={uiText('assistant.project.actions')} aria-label={`${uiText('assistant.project.actions')}: ${project.name}`} aria-haspopup="menu" onClick={event => openMenu(event, project)}><More /></button>
          <button className="assistant-iconbtn assistant-row-actions" title={uiText('assistant.project.newChat')} aria-label={`${uiText('assistant.project.newChat')}: ${project.name}`} onClick={() => onNewChat(project.id)}><Compose /></button></>}
        </div>
        {open && <div className="assistant-project-tree-chats">{(all ? projectChats : projectChats.slice(0, 5)).map(chat => renderChat ? renderChat(chat) : <button className="assistant-thread-open" key={chat.id} onClick={event => { if (opensInNewTab(event)) onOpen(chat.id, true); else onOpen(chat.id) }} onAuxClick={event => { if (event.button !== 1) return; event.preventDefault(); onOpen(chat.id, true) }}>{chat.title}</button>)}
          {!all && projectChats.length > 5 && <button className="assistant-show-more" onClick={() => setShowAll(current => ({ ...current, [project.id]: true }))}>{uiText('assistant.sidebar.showMore')}</button>}
        </div>}
      </div>
    })}
    {creating && <form className="assistant-project-create" onKeyDown={event => {
      if (event.key === 'Escape') { event.preventDefault(); setCreating(false); setName('') }
      if (event.key === 'Enter' && !event.nativeEvent.isComposing) { event.preventDefault(); create() }
    }} onSubmit={event => { event.preventDefault(); create() }}>
      <input aria-label={uiText('assistant.project.name')} placeholder={uiText('assistant.project.name')} value={name} onChange={event => setName(event.target.value)} maxLength={256} autoFocus disabled={disabled} />
      <button type="button" className="assistant-btn" disabled={disabled || !name.trim()} onClick={create}>{uiText('assistant.project.create')}</button>
      <button type="button" className="assistant-iconbtn" aria-label={uiText('assistant.project.cancel')} disabled={pending} onClick={() => { setCreating(false); setName('') }}><X /></button>
    </form>}
    {error && <p className="assistant-project-error" role="alert">{error}</p>}
    {editing && <ProjectEditor key={editing} id={editing} onClose={() => setEditing(undefined)} />}
  </div>
}
