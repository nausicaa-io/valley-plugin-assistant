import { describe, expect, it, vi } from 'vitest'
import type { AiChatThread, AssistantConfig, ChannelInfo, CustomCommand, ReasoningEffort } from '../src/types'
import { CHANNEL_COMMANDS, authenticatedSender, dispatchConversationCommand, type ConversationCommandInput, type ConversationCommandPorts } from '../src/backend/engine/commands'
import { BUILTIN_COMMANDS } from '../src/commands/registry'
import { bundledSkills, type Skill } from '../src/backend/skills'
import { t } from '../src/backend/runtime'

function fixture() {
  const thread: AiChatThread = { id: 'remote', title: 'Field notes', createdAt: 1, updatedAt: 1, messages: [], source: 'telegram', channelId: 'bot', chatRef: '123' }
  const config = {
    routing: { auto: false, default: { provider: 'openai', model: 'test-model' }, rules: [] }, instructions: '', rules: [],
    providers: [{ provider: 'openai', configured: true, authMode: 'key', authSources: { envKey: false, savedKey: true }, baseUrl: '', models: [{ provider: 'openai', id: 'test-model', tools: true }] }],
    connections: [{ id: 'research', provider: 'openai', label: 'Research', providerName: 'OpenAI', providerDescription: '', providerIcon: '', providerCapabilities: ['chat'], requiresKey: true, baseUrl: '', createdAt: 1, configured: true, models: [{ provider: 'openai', id: 'test-model', label: 'Test Model', tools: true }, { provider: 'openai', id: 'fern-large', tools: true }] }],
    guard: { defaultWrite: { decision: 'confirm', allowPreApproval: false }, tools: {}, commands: {}, files: { visitMode: 'allow-listed-only', defaultRead: { decision: 'allow' }, defaultWrite: { decision: 'confirm' }, allowedToVisit: ['**/*.md'], allowedToWrite: ['**/*.md'], blocked: ['.valley/assistant'], readOverrides: {}, writeOverrides: {} }, dangerousMode: { enabled: false, scope: 'off' }, pluginPresets: {} }
  } as AssistantConfig
  const overall: CustomCommand[] = [], skills: Skill[] = bundledSkills().filter(skill => !skill.requires.length)
  let levels: ReasoningEffort[] = ['low', 'high']
  const ports = {
    text: t,
    config: vi.fn(async () => config), commands: vi.fn(async () => overall), skills: vi.fn(async () => skills),
    efforts: vi.fn(() => levels),
    missing: vi.fn(async (name: string) => name === 'research' ? 'web' as const : undefined),
    update: vi.fn(async (patch: Parameters<ConversationCommandPorts['update']>[0]) => { Object.assign(thread, patch) }),
    clear: vi.fn(async () => { thread.messages = [] }), usage: vi.fn(async () => 'Context: 12 of 100 tokens (12 %)'),
    reply: vi.fn(async (_text: string) => {}), buttons: vi.fn(async (_text: string, _choices: Array<{ label: string; value: string }>) => {})
  }
  const owner = { senderId: '123', chatType: 'private' }
  // The connection lists this private chat, as every accepted channel message's connection does.
  const listed = { type: 'telegram', allowFrom: ['123'] } as ChannelInfo
  const dispatch = (text: string, callbackData?: string, channel: ChannelInfo = listed, actor: ConversationCommandInput['actor'] = owner) => dispatchConversationCommand({ text, callbackData, thread, channel, actor }, ports)
  return { thread, config, overall, skills, ports, dispatch, setLevels: (value: ReasoningEffort[]) => { levels = value } }
}
const lastReply = (f: ReturnType<typeof fixture>) => f.ports.reply.mock.calls.at(-1)?.[0]

describe('backend conversation commands', () => {
  it('handles every channel command of the registry', () => {
    const channel = BUILTIN_COMMANDS.filter(command => (command.surfaces as readonly string[]).some(surface => surface !== 'app')).map(command => command.name).sort()
    expect([...CHANNEL_COMMANDS].sort()).toEqual(channel)
  })

  it('welcomes Telegram start commands without clearing conversation history or using a model', async () => {
    const f = fixture()
    f.thread.messages.push({ role: 'user', content: 'Describe moss' })
    expect(await f.dispatch('/start')).toEqual({ handled: true })
    expect(lastReply(f)).toContain('Ready. Send a message')
    expect(lastReply(f)).toContain('/compact [focus]')
    expect(f.ports.clear).not.toHaveBeenCalled()
    expect(f.thread.messages).toHaveLength(1)
  })

  it('lists the channel commands, skills and custom commands with the narrowest description, without app-only ones', async () => {
    const f = fixture()
    f.overall.push({ name: 'note', description: 'Overall note', prompt: 'Overall' })
    f.thread.commands = [{ name: 'note', description: 'Chat note', prompt: 'Chat' }, { name: 'help', prompt: 'Override help' }]
    expect(await f.dispatch('/help')).toEqual({ handled: true })
    const text = lastReply(f)!
    expect(text).toContain('Commands:'); expect(text).toContain('/model [name]'); expect(text).toContain('/rename <title>')
    expect(text).toContain('Skills:'); expect(text).toContain('/summarize'); expect(text).toContain('Custom:'); expect(text).toContain('/note — Chat note')
    expect(text).not.toContain('Overall note'); expect(text).not.toContain('Override help')
    expect(text).not.toContain('/copy'); expect(text).not.toContain('/export'); expect(text).not.toContain('/new ')
    expect(f.ports.update).not.toHaveBeenCalled()
  })

  it('lists the skills of the conversation', async () => {
    const f = fixture()
    await f.dispatch('/skills')
    expect(lastReply(f)).toContain('/realm-notes [what to find or create] — Find, create and link notes')
  })

  it('selects a usable model exactly or by a fuzzy name, persists it and clears an effort the model lacks', async () => {
    const f = fixture()
    f.thread.reasoningEffort = 'max'
    await f.dispatch('/model research:test-model')
    expect(f.thread.model).toEqual({ provider: 'openai', connectionId: 'research', model: 'test-model' })
    expect(f.thread.reasoningEffort).toBeUndefined()
    expect(lastReply(f)).toBe('Model set to research:test-model.')
    await f.dispatch('/model fern')
    expect(f.thread.model).toMatchObject({ model: 'fern-large' })
    await f.dispatch('/model auto')
    expect(f.thread.model).toBeNull()
    expect(lastReply(f)).toBe('Model set to Auto.')
  })

  it('refuses an unknown model and lists equally good matches instead of guessing', async () => {
    const f = fixture()
    f.config.connections.push({ ...f.config.connections[0], id: 'work' })
    await f.dispatch('/model test-model')
    expect(lastReply(f)).toContain('Pick one: research:test-model, work:test-model')
    expect(f.thread.model).toBeUndefined()
    await f.dispatch('/model invented-model-xyz')
    expect(lastReply(f)).toContain('No usable model matches')
    f.config.connections.forEach(connection => { connection.configured = false })
    await f.dispatch('/model research:test-model')
    expect(f.ports.update).not.toHaveBeenCalled()
  })

  it('offers channel-compatible picker buttons and validates selections against current models', async () => {
    const f = fixture()
    await f.dispatch('/model')
    expect(f.ports.buttons).toHaveBeenCalledWith('Pick a connection:', [{ label: 'Research', value: 'mdlp:research' }])
    await f.dispatch('', 'mdlp:research')
    expect(f.ports.buttons).toHaveBeenLastCalledWith('Pick a model:', [{ label: 'test-model', value: 'mdls:research:test-model' }, { label: 'fern-large', value: 'mdls:research:fern-large' }])
    await f.dispatch('', 'mdls:research:test-model')
    expect(f.thread.model).toMatchObject({ connectionId: 'research', model: 'test-model' })
    await f.dispatch('', 'mdls:research:removed')
    expect(lastReply(f)).toContain('No usable model matches')
  })

  it('sets only an effort the model supports, resets to default and refuses the rest', async () => {
    const f = fixture()
    await f.dispatch('/effort high')
    expect(f.thread.reasoningEffort).toBe('high')
    await f.dispatch('/effort max')
    expect(f.thread.reasoningEffort).toBe('high')
    expect(lastReply(f)).toBe('This model does not support "max". Choose one of: default, low, high.')
    await f.dispatch('/effort')
    expect(lastReply(f)).toBe('Choose a level: default, low, high.')
    await f.dispatch('/effort default')
    expect(f.thread.reasoningEffort).toBeUndefined()
    f.setLevels([])
    await f.dispatch('/effort low')
    expect(lastReply(f)).toContain('no reasoning levels')
    expect(f.thread.reasoningEffort).toBeUndefined()
  })

  it('renames the chat as a manual title and refuses an empty one', async () => {
    const f = fixture()
    await f.dispatch('/rename')
    expect(f.ports.update).not.toHaveBeenCalled()
    await f.dispatch('/rename   Fern  survey  2026 ')
    expect(f.thread).toMatchObject({ title: 'Fern survey 2026', titleOrigin: 'manual', titleRevision: 1 })
  })

  it('turns planning on and sends a goal as the first planning message', async () => {
    const f = fixture()
    expect(await f.dispatch('/plan')).toEqual({ handled: true })
    expect(f.thread.mode).toBe('plan')
    f.thread.plan = { id: 'plan', revision: 1, text: 'Plan', status: 'review' }
    expect(await f.dispatch('/plan map the fern beds')).toEqual({ handled: false, text: 'map the fern beds' })
    expect(f.thread.plan.status).toBe('changes')
  })

  it('compacts with the focus as a run of its own and answers usage from the conversation', async () => {
    const f = fixture()
    expect(await f.dispatch('/compact keep the survey sites')).toEqual({ handled: false, compact: { focus: 'keep the survey sites' } })
    expect(await f.dispatch('/compact')).toEqual({ handled: false, compact: {} })
    await f.dispatch('/usage')
    expect(lastReply(f)).toBe('Context: 12 of 100 tokens (12 %)')
  })

  it('handles clear, stop and unknown commands offline without an inference turn', async () => {
    const f = fixture()
    f.config.connections = []; f.config.providers = []
    f.thread.messages = [{ role: 'user', content: 'Old context' }]
    expect(await f.dispatch('/clear')).toEqual({ handled: true })
    expect(f.ports.clear).toHaveBeenCalledOnce()
    expect(f.thread.messages).toEqual([])
    expect(lastReply(f)).toBe('Conversation cleared. Starting fresh.')
    expect(await f.dispatch('/stop')).toEqual({ handled: true })
    expect(lastReply(f)).toBe('Nothing is running in this chat.')
    expect(await f.dispatch('/wat')).toEqual({ handled: true })
    expect(lastReply(f)).toBe('Unknown command /wat. Send /help for the list.')
    expect(await f.dispatch('/profile work')).toEqual({ handled: true })
    expect(lastReply(f)).toBe('Unknown command /profile. Send /help for the list.')
  })

  it('refuses app-only commands in a channel and names what a skill needs', async () => {
    const f = fixture()
    await f.dispatch('/export')
    expect(lastReply(f)).toBe('/export works only in the Valley app.')
    await f.dispatch('/research ferns')
    expect(lastReply(f)).toContain('needs a model that can search the web')
  })

  it('refuses state changes from a sender who is not the authenticated one, and still answers read-only commands', async () => {
    const f = fixture()
    const stranger = { senderId: '999', chatType: 'group' }
    for (const command of ['/clear', '/model fern', '/effort high', '/rename Taken', '/plan go', '/compact']) {
      expect(await f.dispatch(command, undefined, undefined, stranger)).toEqual({ handled: true })
      expect(lastReply(f)).toContain('Only the account this connection is set up for')
    }
    expect(await f.dispatch('', 'mdls:research:test-model', undefined, stranger)).toEqual({ handled: true })
    expect(f.ports.update).not.toHaveBeenCalled(); expect(f.ports.clear).not.toHaveBeenCalled()
    await f.dispatch('/help', undefined, undefined, stranger)
    expect(lastReply(f)).toContain('Commands:')
    // A group member named in the connection's allow-list is authenticated; the chat itself must be listed too (the same gate as every message).
    expect(authenticatedSender(f.thread, { allowFrom: ['123', '999'] }, stranger)).toBe(true)
    expect(authenticatedSender(f.thread, { allowFrom: ['999'] }, stranger)).toBe(false)
    expect(authenticatedSender(f.thread, { allowFrom: ['123'] }, { senderId: '123', chatType: 'private' })).toBe(true)
    expect(authenticatedSender(f.thread, { allowFrom: [] }, { senderId: '123', chatType: 'private' })).toBe(false)
    expect(authenticatedSender(f.thread, { allowFrom: ['123'] }, { senderId: '456', chatType: 'supergroup' })).toBe(false)
    expect(authenticatedSender(f.thread, { allowFrom: ['123'] }, { senderId: '', chatType: 'private' })).toBe(false)
    expect(authenticatedSender(f.thread, undefined, undefined)).toBe(false)
  })

  it('expands custom commands with chat then connection then the user notes, and runs a skill with its instructions', async () => {
    const f = fixture()
    f.overall.push({ name: 'note', prompt: 'Overall note' })
    const channel = { type: 'telegram', commands: [{ name: 'note', prompt: 'Channel note: {args}' }] } as ChannelInfo
    expect(await f.dispatch('/note record moss', undefined, channel)).toEqual({ handled: false, text: 'Channel note: record moss', display: '/note record moss' })
    f.thread.commands = [{ name: 'note', prompt: 'Chat note: $ARGUMENTS' }]
    expect(await f.dispatch('/note record moss', undefined, channel)).toMatchObject({ handled: false, text: 'Chat note: record moss' })
    f.thread.commands = []
    expect(await f.dispatch('/note record moss')).toMatchObject({ handled: false, text: 'Overall note\n\nrecord moss' })
    const skill = await f.dispatch('/summarize the fern survey')
    expect(skill).toMatchObject({ handled: false, display: '/summarize the fern survey', skill: { name: 'summarize' } })
    expect((skill as { text: string }).text).toMatch(/^<skill_content name="summarize">[\s\S]*<\/skill_content>\n\nthe fern survey$/)
    expect(f.ports.reply).not.toHaveBeenCalled()
  })

  it('never converts typed YES or old approval callback data into plan approval', async () => {
    const f = fixture()
    f.thread.mode = 'plan'; f.thread.plan = { id: 'plan', revision: 1, text: 'Plan', status: 'review' }
    expect(await f.dispatch('YES')).toEqual({ handled: false, text: 'YES' })
    expect(await f.dispatch('', 'allow:old-request')).toEqual({ handled: true })
    expect(lastReply(f)).toContain('unavailable or has expired')
    expect(f.thread.mode).toBe('plan'); expect(f.thread.plan.status).toBe('review')
    expect(f.ports.update).not.toHaveBeenCalled()
  })

  it('sends a path or other slash text to the model unchanged', async () => {
    const f = fixture()
    expect(await f.dispatch('/etc/hosts has a typo')).toEqual({ handled: false, text: '/etc/hosts has a typo' })
    expect(await f.dispatch('/Users/notes.md')).toEqual({ handled: false, text: '/Users/notes.md' })
  })

  it('uses the same dispatcher for in-app turns without needing a channel or a sender', async () => {
    const f = fixture()
    delete f.thread.source; delete f.thread.channelId; delete f.thread.chatRef
    f.overall.push({ name: 'survey', prompt: 'Plan the habitat survey.' })
    expect(await f.dispatch('/model research:test-model', undefined, undefined, undefined)).toEqual({ handled: true })
    expect(f.thread.model).toMatchObject({ connectionId: 'research' })
    expect(await f.dispatch('/survey')).toMatchObject({ handled: false, text: 'Plan the habitat survey.' })
    await f.dispatch('/copy')
    expect(lastReply(f)).toBe('/copy works in the chat\'s composer in Valley.')
  })
})
