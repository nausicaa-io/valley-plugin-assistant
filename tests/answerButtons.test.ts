import { afterEach, describe, expect, it, vi } from 'vitest'
import type { AiChatThread, ChannelMessage } from '../src/types'
import type { RuntimeHooks } from '../src/backend/runtimes'
import { channelFixture, createBackendChannelFixture } from './backendChannelFixture'
import { displayOrder, matchAnswer, parseQuestionCallback, questionCallback, QUESTION_LIMITS, QUESTION_TTL_MS, validateQuestion, type OpenQuestion } from '../src/questions'
import { telegramQuestion, whatsappQuestion } from '../src/backend/channels/questionForms'
import { validateContent, WHATSAPP_LIMITS } from '../src/backend/channels/capabilities'
import { ChannelActions } from '../src/backend/channels/actions'
import { acceptsSender } from '../src/backend/channels/senders'
import { t } from '../src/backend/runtime'

const options = (...labels: string[]) => labels.map(label => ({ label }))
const open = (spec: Partial<OpenQuestion> = {}): OpenQuestion => ({ id: '0f8fad5b-d9cb-469f-a165-70867728950e', short: '0f8fad5bd9cb', messageId: 'question:x', askedAt: 1, question: 'Which bed first?', options: options('North', 'South'), allowOther: true, ...spec })

describe('ask_user input', () => {
  it('refuses malformed input with the exact limits instead of cutting it', () => {
    const refuse = (input: Parameters<typeof validateQuestion>[0]) => { const result = validateQuestion(input); expect(result.ok).toBe(false); return result.ok ? '' : result.error }
    expect(refuse({ question: 'Pick', options: options('Only') })).toContain(`options must hold ${QUESTION_LIMITS.options.min} to ${QUESTION_LIMITS.options.max} entries (got 1)`)
    expect(refuse({ question: 'Pick', options: options('a', 'b', 'c', 'd', 'e', 'f', 'g') })).toContain('(got 7)')
    expect(refuse({ question: 'Pick', options: options('Moss', 'moss') })).toContain('repeats another label')
    expect(refuse({ question: 'Pick', options: options('x'.repeat(41), 'y') })).toContain(`options[0].label must be 1 to ${QUESTION_LIMITS.label} characters (got 41)`)
    expect(refuse({ question: 'Pick', options: [{ label: 'a', description: 'd'.repeat(73) }, { label: 'b' }] })).toContain('(got 73)')
    expect(refuse({ question: 'q'.repeat(1001), options: options('a', 'b') })).toContain(`question must be 1 to ${QUESTION_LIMITS.question} characters`)
    expect(refuse({ question: 'Pick', header: 'h'.repeat(25), options: options('a', 'b') })).toContain(`header must be 1 to ${QUESTION_LIMITS.header} characters`)
    expect(refuse({ question: 'Pick', options: options('a', 'b'), recommended: 2 })).toContain('recommended must be the index of one option, 0 to 1 (got 2)')
    expect(refuse({ question: 'Pick', options: options('a', 'b'), recommended: 0.5 })).toContain('recommended')
  })

  it('accepts a valid question, keeps every label whole and puts the recommended option first', () => {
    const result = validateQuestion({ question: ' Which bed? ', header: 'Beds', options: [{ label: 'North' }, { label: 'South', description: 'Shade all day' }], recommended: 1 })
    expect(result).toEqual({ ok: true, spec: { question: 'Which bed?', header: 'Beds', options: [{ label: 'North' }, { label: 'South', description: 'Shade all day' }], recommended: 1, allowOther: true } })
    expect(displayOrder({ options: options('a', 'b', 'c'), recommended: 2 })).toEqual([2, 0, 1])
  })

  it('reads a typed label anywhere and a number only on WhatsApp, in the shown order', () => {
    const spec = { options: options('North', 'South', 'East'), recommended: 2 }
    expect(matchAnswer(spec, '  south ', 'app')).toBe(1)
    expect(matchAnswer(spec, '1', 'app')).toBeUndefined()
    expect(matchAnswer(spec, '1', 'whatsapp')).toBe(2)
    expect(matchAnswer(spec, '2', 'whatsapp')).toBe(0)
    expect(matchAnswer(spec, '4', 'whatsapp')).toBeUndefined()
    expect(matchAnswer(spec, 'West please', 'telegram')).toBeUndefined()
  })

  it('carries question presses as q:<id>:<option> within Telegram\'s 64 bytes', () => {
    const data = questionCallback('0f8fad5bd9cb', 5)
    expect(data).toBe('q:0f8fad5bd9cb:5')
    expect(new TextEncoder().encode(questionCallback('0f8fad5bd9cb', 'done')).length).toBeLessThanOrEqual(64)
    expect(parseQuestionCallback(data)).toEqual({ short: '0f8fad5bd9cb', option: 5 })
    expect(parseQuestionCallback('q:short:1')).toBeNull()
  })
})

describe('channel forms', () => {
  const telegram = { kind: 'telegram' as const, conversationId: 'c' }, whatsapp = { kind: 'whatsapp' as const, conversationId: 'c' }

  it('Telegram: one inline button per option, recommended first with its suffix, descriptions and header in the text', () => {
    const content = telegramQuestion(open({ header: 'Beds', options: [{ label: 'North', description: 'Full sun' }, { label: 'South' }], recommended: 1 }), t)
    expect(content.choices).toEqual([{ label: 'South (recommended)', value: 'q:0f8fad5bd9cb:1' }, { label: 'North', value: 'q:0f8fad5bd9cb:0' }])
    expect(content.text).toBe('**Beds**\n\nWhich bed first?\n\n• North: Full sun\n\nOr write your own answer.')
    expect(() => validateContent(telegram, content)).not.toThrow()
  })

  it('WhatsApp: up to three short options are reply buttons with the header', () => {
    const form = whatsappQuestion(open({ header: 'Beds', recommended: 0, options: options('North', 'South', 'East') }), t)
    expect(form.form).toBe('buttons')
    expect(form.content).toMatchObject({ type: 'buttons', header: 'Beds', choices: [{ label: 'North (recommended)', value: 'q:0f8fad5bd9cb:0' }, { label: 'South' }, { label: 'East' }] })
    expect(() => validateContent(whatsapp, form.content)).not.toThrow()
  })

  it('WhatsApp: a button title over 20 characters (the suffix included) moves the question to a list, never cut', () => {
    const recommended = whatsappQuestion(open({ options: options('Raised bed', 'Pots'), recommended: 0 }), t)
    expect(recommended.form).toBe('list')
    const rows = recommended.content.type === 'list' ? recommended.content.sections[0].rows : []
    // "Raised bed (recommended)" is 24 characters: it still fits a list row title.
    expect(rows[0]).toEqual({ id: 'q:0f8fad5bd9cb:0', title: 'Raised bed (recommended)' })
    const longer = whatsappQuestion(open({ options: options('The northern raised bed', 'Pots'), recommended: 0 }), t)
    expect(longer.form).toBe('list')
    expect(longer.content.type === 'list' && longer.content.sections[0].rows[0]).toEqual({ id: 'q:0f8fad5bd9cb:0', title: 'The northern raised bed', description: 'Recommended' })
    for (const form of [recommended, longer]) expect(() => validateContent(whatsapp, form.content)).not.toThrow()
  })

  it('WhatsApp: four to ten options are a list, and a label over the list limit falls to numbered text', () => {
    const list = whatsappQuestion(open({ options: [{ label: 'North', description: 'Full sun' }, ...options('South', 'East', 'West')] }), t)
    expect(list.form).toBe('list')
    expect(list.content).toMatchObject({ type: 'list', button: 'Choose', sections: [{ title: 'Options', rows: [{ title: 'North', description: 'Full sun' }, { title: 'South' }, { title: 'East' }, { title: 'West' }] }] })
    expect(() => validateContent(whatsapp, list.content)).not.toThrow()
    const label = 'The bed beside the old greenhouse door'
    expect(label.length).toBeGreaterThan(WHATSAPP_LIMITS.list.rowTitle)
    const text = whatsappQuestion(open({ options: [{ label }, { label: 'Pots', description: 'Move them inside' }], recommended: 1 }), t)
    expect(text.form).toBe('text')
    expect(text.content).toEqual({ type: 'text', text: `Which bed first?\n\n1. Pots (recommended) — Move them inside\n2. ${label}\n\nReply 1-2, or write your own answer.` })
  })

  it('WhatsApp: a body over the reply-button limit moves to a list', () => {
    const form = whatsappQuestion(open({ question: 'q'.repeat(1000), options: [{ label: 'a', description: 'd'.repeat(72) }, { label: 'b' }] }), t)
    expect(form.form).toBe('list')
    expect(() => validateContent(whatsapp, form.content)).not.toThrow()
  })
})

describe('who a connection accepts', () => {
  it('accepts a listed private chat\'s own person and listed senders only, never a sender-less message', () => {
    expect(acceptsSender({ chatRef: '123', senderId: '123', chatType: 'private' }, ['123'])).toBe(true)
    expect(acceptsSender({ chatRef: '123', senderId: '123', chatType: 'private' }, [])).toBe(false)
    expect(acceptsSender({ chatRef: '999', senderId: '999', chatType: 'private' }, ['123'])).toBe(false)
    expect(acceptsSender({ chatRef: '-100', senderId: '555', chatType: 'supergroup' }, ['-100'])).toBe(false)
    expect(acceptsSender({ chatRef: '-100', senderId: '555', chatType: 'supergroup' }, ['-100', '555'])).toBe(true)
    expect(acceptsSender({ chatRef: '-100', senderId: '555', chatType: 'supergroup' }, ['555'])).toBe(false)
    expect(acceptsSender({ chatRef: '-100', chatType: 'group' }, ['-100'])).toBe(false)
    // An unknown chat type counts as a group.
    expect(acceptsSender({ chatRef: '123', senderId: '123' }, ['123'])).toBe(true)
    expect(acceptsSender({ chatRef: '123', senderId: '777' }, ['123'])).toBe(false)
  })
})

const message = (text: string, id: string, extra: Partial<ChannelMessage> = {}): ChannelMessage => ({ channelId: 'telegram', chatRef: '123', senderId: 'sender', chatType: 'private', providerEventId: id, providerMessageId: id, text, ts: Date.now(), ...extra })
const ask = (args: Record<string, unknown>) => async (_input: unknown, _context: unknown, hooks: RuntimeHooks) => { await hooks.tool({ id: crypto.randomUUID(), name: 'ask_user', arguments: args }) }
const asking = async (runtime: ReturnType<typeof createBackendChannelFixture>['runtime'], args: Record<string, unknown>, channel = 'telegram', chatRef = '123') => {
  channelFixture.infer.mockImplementationOnce(ask(args))
  const first = await runtime.inbound(channel, message('Water the beds', `ask-${crypto.randomUUID()}`, { channelId: channel, chatRef, senderId: channel === 'telegram' ? 'sender' : chatRef }))
  await vi.waitFor(() => expect(runtime.coordinator.snapshot(first.conversationId)).toMatchObject({ state: 'AWAITING_QUESTION', error: null }))
  await vi.waitFor(() => expect(channelFixture.dispatch).toHaveBeenCalled())
  return { conversationId: first.conversationId, question: runtime.coordinator.snapshot(first.conversationId)!.thread!.question! }
}
const contents = () => channelFixture.dispatch.mock.calls.map(call => call[1] as { type: string; [key: string]: unknown })

describe('answer buttons on Telegram', () => {
  it('asks with an inline keyboard, answers on the recipient\'s press, acknowledges it and shows the choice', async () => {
    const { runtime } = createBackendChannelFixture()
    const { conversationId, question } = await asking(runtime, { question: 'Which bed first?', options: [{ label: 'North' }, { label: 'South' }], recommended: 1 })
    expect(contents()).toEqual([{ type: 'buttons', text: 'Which bed first?\n\nOr write your own answer.', choices: [{ label: 'South (recommended)', value: `q:${question.short}:1` }, { label: 'North', value: `q:${question.short}:0` }] }])
    const log = await runtime.store.log(conversationId)
    expect(log.questions.get(question.id)).toMatchObject({ state: 'OPEN', recipientId: 'sender', connectionId: 'telegram' })
    expect((await runtime.store.run(conversationId))?.question).toMatchObject({ id: question.id, recommended: 1 })
    channelFixture.dispatch.mockClear()
    expect(await runtime.questionPress('telegram', message('', 'press-1', { data: `q:${question.short}:1`, callbackQueryId: 'cb-1', callbackMessageId: 'provider-reply' }))).toBe('answered')
    await vi.waitFor(() => expect(channelFixture.infer).toHaveBeenCalledTimes(2))
    expect(JSON.stringify(channelFixture.infer.mock.calls[1][0])).toContain('the user chose \\"South\\"')
    expect(contents()).toContainEqual({ type: 'callback', callbackId: 'cb-1' })
    await vi.waitFor(() => expect(contents()).toContainEqual({ type: 'markup', messageId: 'provider-reply', choices: [{ label: '✓ South', value: `q:${question.short}:done` }] }))
    const after = await runtime.store.log(conversationId)
    expect(after.questions.get(question.id)).toMatchObject({ state: 'ANSWERED', answer: { option: 1, text: 'South', actor: 'sender', surface: 'telegram' } })
    expect(after.messages.find(item => item.role === 'user' && item.answer)).toMatchObject({ content: expect.stringContaining('South'), answer: { questionId: question.id, option: 1 } })
  })

  it('answers a repeated or stale press with "Already answered" and a stranger\'s press with a refusal, changing nothing', async () => {
    const { runtime } = createBackendChannelFixture()
    const { conversationId, question } = await asking(runtime, { question: 'Which bed first?', options: options('North', 'South') })
    expect(await runtime.questionPress('telegram', message('', 'wrong', { senderId: 'other', data: `q:${question.short}:0`, callbackQueryId: 'cb-other', callbackMessageId: 'provider-reply' }))).toBe('refused')
    expect(contents().at(-1)).toEqual({ type: 'callback', callbackId: 'cb-other', text: 'This question is for someone else.' })
    expect(await runtime.questionPress('telegram', message('', 'other-message', { data: `q:${question.short}:0`, callbackQueryId: 'cb-old', callbackMessageId: 'an-older-message' }))).toBe('stale')
    expect(await runtime.questionPress('telegram', message('', 'press', { data: `q:${question.short}:0`, callbackQueryId: 'cb-1', callbackMessageId: 'provider-reply' }))).toBe('answered')
    await vi.waitFor(() => expect(channelFixture.infer).toHaveBeenCalledTimes(2))
    await vi.waitFor(() => expect(runtime.coordinator.snapshot(conversationId)?.state).toBe('IDLE'))
    channelFixture.dispatch.mockClear()
    // The same press again is a new update: it is told it was answered, and no turn starts.
    expect(await runtime.questionPress('telegram', message('', 'press-again', { data: `q:${question.short}:1`, callbackQueryId: 'cb-2', callbackMessageId: 'provider-reply' }))).toBe('stale')
    expect(await runtime.questionPress('telegram', message('', 'done', { data: `q:${question.short}:done`, callbackQueryId: 'cb-3', callbackMessageId: 'provider-reply' }))).toBe('stale')
    expect(contents()).toEqual([{ type: 'callback', callbackId: 'cb-2', text: 'Already answered' }, { type: 'callback', callbackId: 'cb-3', text: 'Already answered' }])
    // A repeated provider event of the accepted press is acknowledged without a notice and without a second turn.
    expect(await runtime.questionPress('telegram', message('', 'press', { data: `q:${question.short}:0`, callbackQueryId: 'cb-1b', callbackMessageId: 'provider-reply' }))).toBe('answered')
    expect(channelFixture.infer).toHaveBeenCalledTimes(2)
    expect((await runtime.store.log(conversationId)).questions.get(question.id)?.answer).toMatchObject({ option: 0 })
  })

  it('keeps the open question across a restart and answers it after', async () => {
    const first = createBackendChannelFixture()
    const { conversationId, question } = await asking(first.runtime, { question: 'Which bed first?', options: options('North', 'South') })
    await first.runtime.close()
    const { runtime } = createBackendChannelFixture()
    await runtime.restore()
    expect((await runtime.coordinator.load(conversationId))?.thread?.question).toMatchObject({ id: question.id, short: question.short })
    expect(await runtime.questionPress('telegram', message('', 'after-restart', { data: `q:${question.short}:0`, callbackQueryId: 'cb', callbackMessageId: 'provider-reply' }))).toBe('answered')
    await vi.waitFor(() => expect(channelFixture.infer).toHaveBeenCalledTimes(2))
    expect(JSON.stringify(channelFixture.infer.mock.calls[1][0])).toContain('the user chose \\"North\\"')
  })

  it('answers only the question: a press never approves a plan or a guarded action', async () => {
    const { runtime, api } = createBackendChannelFixture()
    const approve = vi.spyOn(runtime, 'approve')
    const { conversationId, question } = await asking(runtime, { question: 'Implement the plan now?', options: options('Yes, implement it', 'Refine plan') })
    const data = `q:${question.short}:0`
    expect(await new ChannelActions(runtime.channels.store).consume(data, { channelId: 'telegram', chatRef: '123', senderId: 'sender', messageId: 'provider-reply' }, async () => { throw new Error('ran a plan action') })).toBe(false)
    expect(await runtime.questionPress('telegram', message('', 'press', { data, callbackQueryId: 'cb', callbackMessageId: 'provider-reply' }))).toBe('answered')
    await vi.waitFor(() => expect(channelFixture.infer).toHaveBeenCalledTimes(2))
    expect(approve).not.toHaveBeenCalled()
    expect(api.agent.resume).not.toHaveBeenCalled()
    expect((await runtime.store.log(conversationId)).approvals.size).toBe(0)
  })

  it('refuses malformed ask_user input back to the model with the limits and asks nothing', async () => {
    const { runtime } = createBackendChannelFixture()
    let result = ''
    channelFixture.infer.mockImplementationOnce(async (_input: unknown, _context: unknown, hooks: RuntimeHooks) => {
      result = await hooks.tool({ id: 'bad', name: 'ask_user', arguments: { question: 'Pick', options: [{ label: 'Only one' }] } })
      hooks.event({ type: 'message', message: { role: 'assistant', content: 'I will ask again.' } })
    })
    const first = await runtime.inbound('telegram', message('Water the beds', 'bad'))
    await vi.waitFor(() => expect(runtime.coordinator.snapshot(first.conversationId)?.state).toBe('IDLE'))
    expect(JSON.parse(result)).toMatchObject({ success: false, error: { code: 'INVALID_INPUT', recoverable: true, message: expect.stringContaining('options must hold 2 to 6 entries (got 1)') } })
    expect((await runtime.store.log(first.conversationId)).questions.size).toBe(0)
    expect(runtime.coordinator.snapshot(first.conversationId)?.thread?.question).toBeFalsy()
  })
})

describe('answer buttons on WhatsApp', () => {
  it('asks with a list for four options, answers a list press, a typed number and a typed label', async () => {
    const { runtime } = createBackendChannelFixture()
    const { conversationId, question } = await asking(runtime, { question: 'Which bed first?', options: options('North', 'South', 'East', 'West'), recommended: 3 }, 'whatsapp-1', '15550100001')
    expect(contents()[0]).toMatchObject({ type: 'list', sections: [{ rows: [{ id: `q:${question.short}:3`, title: 'West (recommended)' }, { id: `q:${question.short}:0` }, { id: `q:${question.short}:1` }, { id: `q:${question.short}:2` }] }] })
    const wa = (extra: Partial<ChannelMessage>) => message('', `wa-${crypto.randomUUID()}`, { channelId: 'whatsapp-1', chatRef: '15550100001', senderId: '15550100001', ...extra })
    expect(await runtime.questionPress('whatsapp-1', wa({ text: 'West (recommended)', data: `q:${question.short}:3`, callbackMessageId: 'provider-reply' }))).toBe('answered')
    await vi.waitFor(() => expect(channelFixture.infer).toHaveBeenCalledTimes(2))
    expect((await runtime.store.log(conversationId)).questions.get(question.id)?.answer).toMatchObject({ option: 3, surface: 'whatsapp' })
    // A stale list press gets a short text instead of a silent nothing.
    await vi.waitFor(() => expect(runtime.coordinator.snapshot(conversationId)?.state).toBe('IDLE'))
    channelFixture.dispatch.mockClear()
    expect(await runtime.questionPress('whatsapp-1', wa({ data: `q:${question.short}:0`, callbackMessageId: 'provider-reply' }))).toBe('stale')
    expect(contents()).toEqual([expect.objectContaining({ type: 'text', text: 'Already answered' })])

    const second = await asking(runtime, { question: 'And then?', options: options('North', 'South', 'East', 'West'), recommended: 3 }, 'whatsapp-1', '15550100001')
    await runtime.inbound('whatsapp-1', wa({ text: '2' }))
    await vi.waitFor(() => expect((runtime.coordinator.snapshot(conversationId)?.state)).toBe('IDLE'))
    expect((await runtime.store.log(conversationId)).questions.get(second.question.id)?.answer).toMatchObject({ option: 0, text: '2' })
    const third = await asking(runtime, { question: 'Last one?', options: options('North', 'South') }, 'whatsapp-1', '15550100001')
    await runtime.inbound('whatsapp-1', wa({ text: 'south' }))
    await vi.waitFor(() => expect((runtime.coordinator.snapshot(conversationId)?.state)).toBe('IDLE'))
    expect((await runtime.store.log(conversationId)).questions.get(third.question.id)?.answer).toMatchObject({ option: 1 })
  })
})

const appThread = (): AiChatThread => ({ id: '9c3f1d22-7c55-4d8e-8f0e-3a1f6a1b2c4d', title: 'Beds', createdAt: 1, updatedAt: 1, messages: [] })

describe('a question past its time never blocks the chat', () => {
  const real = Date.now
  afterEach(() => { Date.now = real })
  const pastItsTime = () => { Date.now = () => real() + QUESTION_TTL_MS + 1000 }
  const lastUser = () => (channelFixture.infer.mock.calls.at(-1)![0] as { request: { messages: Array<{ role: string; content: string }> } }).request.messages.filter(item => item.role === 'user').at(-1)?.content
  const group = (text: string, id: string, senderId: string) => message(text, id, { chatRef: '-100', senderId, chatType: 'supergroup' })
  const askedInGroup = async (runtime: ReturnType<typeof createBackendChannelFixture>['runtime']) => {
    channelFixture.channels[0].allowFrom = ['-100', 'sender', 'other']
    channelFixture.infer.mockImplementationOnce(ask({ question: 'Which bed first?', options: options('North', 'South') }))
    const { conversationId } = await runtime.inbound('telegram', group('Water the beds', 'ask-group', 'sender'))
    await vi.waitFor(() => expect(runtime.coordinator.snapshot(conversationId)).toMatchObject({ state: 'AWAITING_QUESTION', error: null }))
    return { conversationId, question: runtime.coordinator.snapshot(conversationId)!.thread!.question! }
  }

  it('runs another group member\'s message as an ordinary turn', async () => {
    const { runtime } = createBackendChannelFixture()
    const { conversationId, question } = await askedInGroup(runtime)
    pastItsTime()
    await runtime.inbound('telegram', group('Water the lawn', 'later', 'other'))
    await vi.waitFor(() => expect(runtime.coordinator.snapshot(conversationId)).toMatchObject({ state: 'IDLE', error: null }))
    expect(lastUser()).toBe('Water the lawn')
    expect((await runtime.store.log(conversationId)).questions.get(question.id)).toMatchObject({ state: 'CLOSED', closed: 'expired' })
  })

  it('lets another group member clear the chat', async () => {
    const { runtime } = createBackendChannelFixture()
    const { conversationId } = await askedInGroup(runtime)
    pastItsTime()
    await runtime.inbound('telegram', group('/clear', 'clear', 'other'))
    await vi.waitFor(() => expect(runtime.coordinator.snapshot(conversationId)).toMatchObject({ state: 'IDLE', error: null }))
    expect(runtime.coordinator.snapshot(conversationId)!.thread).toMatchObject({ question: null })
    expect(runtime.coordinator.snapshot(conversationId)!.thread!.messages.some(item => item.content.includes('Water the beds'))).toBe(false)
  })

  it('tells a press on the phone that comes too late so, and starts no turn', async () => {
    const { runtime } = createBackendChannelFixture()
    const { conversationId, question } = await askedInGroup(runtime)
    pastItsTime()
    channelFixture.dispatch.mockClear()
    expect(await runtime.questionPress('telegram', message('', 'late-press', { chatRef: '-100', chatType: 'supergroup', data: `q:${question.short}:0`, callbackQueryId: 'cb' }))).toBe('stale')
    expect(contents()).toEqual([{ type: 'callback', callbackId: 'cb', text: expect.stringContaining('Too late to choose') }])
    expect(channelFixture.infer).toHaveBeenCalledOnce()
    expect((await runtime.store.log(conversationId)).questions.get(question.id)?.answer).toBeUndefined()
  })

  it('refuses an option pressed too late in Valley, and a text written then is an ordinary message', async () => {
    const { runtime } = createBackendChannelFixture()
    const thread = appThread(); channelFixture.threads.set(thread.id, thread)
    channelFixture.infer.mockImplementationOnce(ask({ question: 'Which bed first?', options: options('North', 'South') }))
    await runtime.submit({ id: 'first', conversationId: thread.id, text: 'Water the beds' })
    await vi.waitFor(() => expect(runtime.coordinator.snapshot(thread.id)?.state).toBe('AWAITING_QUESTION'))
    const question = runtime.coordinator.snapshot(thread.id)!.thread!.question!
    pastItsTime()
    await expect(runtime.submit({ id: 'press', conversationId: thread.id, text: 'South', questionId: question.id, answerOption: 1 })).rejects.toThrow('Too late to choose')
    expect(channelFixture.infer).toHaveBeenCalledOnce()
    expect(runtime.coordinator.snapshot(thread.id)!.thread!.messages.some(item => item.content === 'South')).toBe(false)
    const late = { id: 'late', conversationId: thread.id, text: 'South' }
    await runtime.submit(late)
    await runtime.coordinator.waitForTurn(thread.id, 'late')
    expect(runtime.coordinator.snapshot(thread.id)).toMatchObject({ state: 'IDLE', error: null })
    expect(lastUser()).toBe('South')
    expect((await runtime.store.log(thread.id)).questions.get(question.id)).toMatchObject({ state: 'CLOSED', closed: 'expired' })
    // The same submission again is the same turn.
    const calls = channelFixture.infer.mock.calls.length
    await runtime.submit(late)
    expect(channelFixture.infer).toHaveBeenCalledTimes(calls)
  })
})

describe('answer buttons in the app', () => {
  it('answers by button, refuses a stale answer and lets a newer turn close a question that takes only options', async () => {
    const { runtime } = createBackendChannelFixture()
    const thread = appThread(); channelFixture.threads.set(thread.id, thread)
    channelFixture.infer.mockImplementationOnce(ask({ question: 'Which bed first?', options: options('North', 'South'), allowOther: false }))
    await runtime.submit({ id: 'first', conversationId: thread.id, text: 'Water the beds' })
    await vi.waitFor(() => expect(runtime.coordinator.snapshot(thread.id)?.state).toBe('AWAITING_QUESTION'))
    const question = runtime.coordinator.snapshot(thread.id)!.thread!.question!
    const asked = runtime.coordinator.snapshot(thread.id)!.thread!.messages.find(item => item.question)
    expect(asked).toMatchObject({ id: question.messageId, role: 'assistant', content: 'Which bed first?', question: { id: question.id, options: options('North', 'South'), allowOther: false } })
    await expect(runtime.submit({ id: 'mismatch', conversationId: thread.id, text: 'North', questionId: question.id, answerOption: 1 })).rejects.toThrow("does not match the question's options")
    await runtime.submit({ id: 'press', conversationId: thread.id, text: 'South', questionId: question.id, answerOption: 1 })
    await vi.waitFor(() => expect(runtime.coordinator.snapshot(thread.id)?.state).toBe('IDLE'))
    expect((await runtime.store.log(thread.id)).questions.get(question.id)?.answer).toMatchObject({ option: 1, surface: 'app', actor: 'local-user' })
    await expect(runtime.submit({ id: 'late', conversationId: thread.id, text: 'North', questionId: question.id, answerOption: 0 })).rejects.toThrow('Already answered')

    channelFixture.infer.mockImplementationOnce(ask({ question: 'Which can?', options: options('Green', 'Blue'), allowOther: false }))
    await runtime.submit({ id: 'again', conversationId: thread.id, text: 'Now the pots' })
    await vi.waitFor(() => expect(runtime.coordinator.snapshot(thread.id)?.state).toBe('AWAITING_QUESTION'))
    const next = runtime.coordinator.snapshot(thread.id)!.thread!.question!
    await runtime.submit({ id: 'other', conversationId: thread.id, text: 'Forget it, water the lawn' })
    await vi.waitFor(() => expect(runtime.coordinator.snapshot(thread.id)?.state).toBe('IDLE'))
    expect((await runtime.store.log(thread.id)).questions.get(next.id)).toMatchObject({ state: 'CLOSED', closed: 'superseded' })
    const sent = (channelFixture.infer.mock.calls.at(-1)![0] as { request: { messages: Array<{ role: string; content: string }> } }).request.messages
    expect(sent.filter(item => item.role === 'user').at(-1)?.content).toBe('Forget it, water the lawn')
  })

  it('a typed answer answers an open question that allows other answers', async () => {
    const { runtime } = createBackendChannelFixture()
    const thread = appThread(); channelFixture.threads.set(thread.id, thread)
    channelFixture.infer.mockImplementationOnce(ask({ question: 'Which bed first?', options: options('North', 'South') }))
    await runtime.submit({ id: 'first', conversationId: thread.id, text: 'Water the beds' })
    await vi.waitFor(() => expect(runtime.coordinator.snapshot(thread.id)?.state).toBe('AWAITING_QUESTION'))
    const question = runtime.coordinator.snapshot(thread.id)!.thread!.question!
    await runtime.submit({ id: 'typed', conversationId: thread.id, text: 'The herb bed' })
    await vi.waitFor(() => expect(runtime.coordinator.snapshot(thread.id)?.state).toBe('IDLE'))
    expect((await runtime.store.log(thread.id)).questions.get(question.id)?.answer).toEqual({ text: 'The herb bed', actor: 'local-user', surface: 'app', at: expect.any(Number) })
    expect(JSON.stringify(channelFixture.infer.mock.calls[1][0])).toContain('the user typed their own answer instead of a choice')
  })
})
