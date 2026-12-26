import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { ChannelMessage } from '../src/types'
import type { RuntimeHooks } from '../src/backend/runtimes'
// First: its mocks have to be in place before anything of the backend is loaded.
import { channelFixture, createBackendChannelFixture } from './backendChannelFixture'
import { ChannelActions } from '../src/backend/channels/actions'

type Runtime = ReturnType<typeof createBackendChannelFixture>['runtime']
type Content = { type: string; text?: string; messageId?: string; choices?: Array<{ label: string; value: string }> }
const message = (text: string, id: string, extra: Partial<ChannelMessage> = {}): ChannelMessage => ({ channelId: 'telegram', chatRef: '123', senderId: 'sender', chatType: 'private', providerEventId: id, providerMessageId: id, text, ts: Date.now(), ...extra })
const contents = () => channelFixture.dispatch.mock.calls.map(call => call[1] as Content)
const settled = (runtime: Runtime, id: string, state = 'IDLE') => vi.waitFor(() => expect(runtime.coordinator.snapshot(id)).toMatchObject({ state, queue: [], error: null }))
const tool = (name: string, args: Record<string, unknown>) => async (_input: unknown, _context: unknown, hooks: RuntimeHooks) => { await hooks.tool({ id: crypto.randomUUID(), name, arguments: args }) }
const beds = { question: 'Which bed first?', options: [{ label: 'North' }, { label: 'South' }] }
/** A conversation that started in the channel chat and was answered there once. */
const started = async (runtime: Runtime, channel = 'telegram', chatRef = '123') => {
  const { conversationId } = await runtime.inbound(channel, message('Hello', `hello-${channel}`, { channelId: channel, chatRef, senderId: channel === 'telegram' ? 'sender' : chatRef }))
  await settled(runtime, conversationId)
  await vi.waitFor(() => expect(channelFixture.dispatch).toHaveBeenCalledOnce())
  channelFixture.dispatch.mockClear()
  return conversationId
}
const typed = (conversationId: string, id: string, text: string, extra = {}) => ({ id, conversationId, text, place: 'valley' as const, ...extra })

beforeEach(() => { let sent = 0; channelFixture.dispatch.mockImplementation(async () => [`sent-${++sent}`]) })

describe('a message typed in Valley in a channel chat (H1)', () => {
  it('runs one turn; the phone gets the text as the person\'s, then the answer', async () => {
    const { runtime } = createBackendChannelFixture()
    const id = await started(runtime)
    await runtime.submit(typed(id, 'from-valley', 'Water the ferns'))
    await settled(runtime, id)
    await vi.waitFor(() => expect(channelFixture.dispatch).toHaveBeenCalledTimes(2))
    expect(contents()).toEqual([{ type: 'text', format: 'telegramHtml', text: 'Written in Valley:\nWater the ferns' }, { type: 'text', format: 'telegramHtml', text: 'Reply from agent.' }])
    expect(channelFixture.infer).toHaveBeenCalledTimes(2)
    expect(runtime.coordinator.snapshot(id)!.thread!.messages.map(item => [item.role, item.content])).toEqual([['user', 'Hello'], ['assistant', 'Reply from agent.'], ['user', 'Water the ferns'], ['assistant', 'Reply from agent.']])
    // The same submission again sends and runs nothing.
    await runtime.submit(typed(id, 'from-valley', 'Water the ferns'))
    expect(channelFixture.dispatch).toHaveBeenCalledTimes(2)
    expect(channelFixture.infer).toHaveBeenCalledTimes(2)
  })

  it('finishes the turn in Valley and says what the phone did not get when WhatsApp no longer takes replies', async () => {
    const { runtime, emit } = createBackendChannelFixture()
    const id = await started(runtime, 'whatsapp-1', '15550100001')
    const real = Date.now
    Date.now = () => real() + 25 * 60 * 60 * 1000
    try {
      await runtime.submit(typed(id, 'late', 'Water the ferns'))
      await runtime.coordinator.waitForTurn(id, 'late')
    } finally { Date.now = real }
    expect(runtime.coordinator.snapshot(id)).toMatchObject({ state: 'IDLE', error: null })
    expect(runtime.coordinator.snapshot(id)!.thread!.messages.at(-1)).toMatchObject({ role: 'assistant', content: 'Reply from agent.' })
    expect(channelFixture.dispatch).not.toHaveBeenCalled()
    expect(emit).toHaveBeenCalledWith('delivery.error', { conversationId: id, error: expect.stringContaining('reply window is closed') })
  })

  it('shows no person\'s text for a turn a command or workflow submitted', async () => {
    const { runtime } = createBackendChannelFixture()
    const id = await started(runtime)
    await runtime.submit({ id: 'workflow', conversationId: id, text: 'Daily report' })
    await settled(runtime, id)
    await vi.waitFor(() => expect(channelFixture.dispatch).toHaveBeenCalledOnce())
    expect(contents()).toEqual([{ type: 'text', format: 'telegramHtml', text: 'Reply from agent.' }])
  })

  it('runs a command typed in Valley without asking for a channel sender', async () => {
    const { runtime } = createBackendChannelFixture()
    const id = await started(runtime)
    await runtime.submit(typed(id, 'rename', '/rename Fern care'))
    await settled(runtime, id)
    expect(runtime.coordinator.snapshot(id)!.thread!.title).toBe('Fern care')
  })
})

describe('a question is answered in either place (H6)', () => {
  const asked = async (runtime: Runtime) => {
    channelFixture.infer.mockImplementationOnce(tool('ask_user', beds))
    const { conversationId } = await runtime.inbound('telegram', message('Water the beds', 'ask'))
    await settled(runtime, conversationId, 'AWAITING_QUESTION')
    await vi.waitFor(() => expect(contents()).toEqual([expect.objectContaining({ type: 'buttons' })]))
    return { conversationId, question: runtime.coordinator.snapshot(conversationId)!.thread!.question! }
  }

  it.each([
    ['a pressed option', { text: 'South', answer: true }, '✓ South'],
    ['the person\'s own words', { text: 'The herb bed', answer: false }, '✓ The herb bed']
  ])('takes %s in Valley and closes the phone\'s buttons', async (_name, given, label) => {
    const { runtime } = createBackendChannelFixture()
    const { conversationId, question } = await asked(runtime)
    await runtime.submit(typed(conversationId, 'answer', given.text, given.answer ? { questionId: question.id, answerOption: 1 } : {}))
    await settled(runtime, conversationId)
    expect((await runtime.store.log(conversationId)).questions.get(question.id)).toMatchObject({ state: 'ANSWERED', answer: { text: given.text, actor: 'local-user', surface: 'app' } })
    const closed = { type: 'markup', messageId: 'sent-1', choices: [{ label, value: `q:${question.short}:done` }] }
    await vi.waitFor(() => expect(contents()).toContainEqual(closed))
    // A tap that was already under way changes nothing.
    expect(await runtime.questionPress('telegram', message('', 'late', { data: `q:${question.short}:0`, callbackQueryId: 'cb', callbackMessageId: 'sent-1' }))).toBe('stale')
    expect(channelFixture.infer).toHaveBeenCalledTimes(2)
    expect(contents().filter(content => content.type === 'markup')).toEqual([closed])
  })

  it('takes the answer from the phone to a question a turn typed in Valley asked', async () => {
    const { runtime } = createBackendChannelFixture()
    const id = await started(runtime)
    channelFixture.infer.mockImplementationOnce(tool('ask_user', beds))
    await runtime.submit(typed(id, 'ask-here', 'Water the beds'))
    await settled(runtime, id, 'AWAITING_QUESTION')
    await vi.waitFor(() => expect(contents().at(-1)?.type).toBe('buttons'))
    const question = runtime.coordinator.snapshot(id)!.thread!.question!
    expect(await runtime.questionPress('telegram', message('', 'press', { data: `q:${question.short}:0`, callbackQueryId: 'cb' }))).toBe('answered')
    await settled(runtime, id)
    expect((await runtime.store.log(id)).questions.get(question.id)?.answer).toMatchObject({ option: 0, surface: 'telegram' })
  })

  describe('when both places answer at the same moment', () => {
    /** Valley's answer is accepted after the phone's was checked and before it is written. */
    const valleyFirst = (runtime: Runtime, id: string, questionId: string, admissionPending: boolean) => {
      const change = runtime.coordinator.change.bind(runtime.coordinator)
      vi.spyOn(runtime.coordinator, 'change').mockImplementationOnce(async (...input) => {
        await runtime.submit(typed(id, 'answer', 'South', { questionId, answerOption: 1, admissionPending }))
        return change(...input)
      })
    }
    const admit = (runtime: Runtime, id: string) => runtime.coordinator.acceptAdmission(id, 'answer', { check: () => {}, step: (_stage, work) => work() })

    it.each([['before its turn starts', true], ['once its turn runs', false]])('takes Valley\'s answer and tells the press so (%s)', async (_name, pending) => {
      const { runtime } = createBackendChannelFixture()
      const { conversationId, question } = await asked(runtime)
      valleyFirst(runtime, conversationId, question.id, pending)
      expect(await runtime.questionPress('telegram', message('', 'press', { data: `q:${question.short}:0`, callbackQueryId: 'cb', callbackMessageId: 'sent-1' }))).toBe('stale')
      expect(contents()).toContainEqual({ type: 'callback', callbackId: 'cb', text: 'Already answered' })
      await admit(runtime, conversationId)
      await settled(runtime, conversationId)
      expect((await runtime.store.log(conversationId)).questions.get(question.id)).toMatchObject({ state: 'ANSWERED', answer: { option: 1, surface: 'app' } })
      expect(channelFixture.infer).toHaveBeenCalledTimes(2)
    })

    it.each([['before its turn starts', true], ['once its turn runs', false]])('runs a text from the phone as a message of its own (%s)', async (_name, pending) => {
      const { runtime } = createBackendChannelFixture()
      const { conversationId, question } = await asked(runtime)
      valleyFirst(runtime, conversationId, question.id, pending)
      await runtime.inbound('telegram', message('The herb bed', 'text'))
      await admit(runtime, conversationId)
      await settled(runtime, conversationId)
      const log = await runtime.store.log(conversationId)
      expect(log.questions.get(question.id)).toMatchObject({ state: 'ANSWERED', answer: { option: 1, surface: 'app' } })
      expect(log.messages.filter(item => item.role === 'user').map(item => [item.content.split('\n').at(-1), item.answer?.questionId])).toEqual([['Water the beds', undefined], ['South', question.id], ['The herb bed', undefined]])
      expect(channelFixture.infer).toHaveBeenCalledTimes(3)
    })
  })

  it('closes the buttons of a question a newer message or /clear ended', async () => {
    const { runtime } = createBackendChannelFixture()
    const { conversationId, question } = await asked(runtime)
    await runtime.inbound('telegram', message('/clear', 'clear'))
    await settled(runtime, conversationId)
    await vi.waitFor(() => expect(contents()).toContainEqual({ type: 'markup', messageId: 'sent-1', choices: [{ label: 'No longer open: the conversation moved on.', value: `q:${question.short}:done` }] }))
  })

  it('refuses an answer a command or workflow gives for the person', async () => {
    const { runtime } = createBackendChannelFixture()
    const { conversationId, question } = await asked(runtime)
    await expect(runtime.submit({ id: 'forged', conversationId, text: 'South' })).rejects.toThrow('another sender')
    expect((await runtime.store.log(conversationId)).questions.get(question.id)?.state).toBe('OPEN')
    expect(channelFixture.infer).toHaveBeenCalledOnce()
  })
})

describe('what the person in Valley asked for in a group is answered in Valley only', () => {
  const member = (text: string, id: string, senderId: string, extra: Partial<ChannelMessage> = {}) => message(text, id, { chatRef: '-100', senderId, chatType: 'supergroup', ...extra })
  /** A group in which `other` wrote last. */
  const inGroup = async (runtime: Runtime) => {
    channelFixture.channels[0].allowFrom = ['-100', 'sender', 'other']
    const { conversationId } = await runtime.inbound('telegram', member('Hello', 'hello-group', 'other'))
    await settled(runtime, conversationId)
    await vi.waitFor(() => expect(channelFixture.dispatch).toHaveBeenCalledOnce())
    channelFixture.dispatch.mockClear()
    return conversationId
  }
  const plan = { plan: '# Water the beds', tasks: '- [ ] North', acceptance: '- Wet soil', decisions: '- By hand' }

  /** A question the person in Valley was asked, waiting in the group. */
  const waiting = async (runtime: Runtime) => {
    const id = await inGroup(runtime)
    channelFixture.infer.mockImplementationOnce(tool('ask_user', beds))
    await runtime.submit(typed(id, 'ask-here', 'Water the beds'))
    await settled(runtime, id, 'AWAITING_QUESTION')
    return { id, question: runtime.coordinator.snapshot(id)!.thread!.question! }
  }
  const state = async (runtime: Runtime, id: string, questionId: string) => (await runtime.store.log(id)).questions.get(questionId)?.state
  const ran = (count: number) => vi.waitFor(() => expect(channelFixture.infer).toHaveBeenCalledTimes(count))
  /** The last user message of the nth model request. */
  const asked = (index: number) => (channelFixture.infer.mock.calls[index][0] as { request: { messages: Array<{ role: string; content: string }> } }).request.messages.filter(item => item.role === 'user').at(-1)!.content
  /** Holds the next turn until released. */
  const holding = () => {
    let release!: () => void
    const gate = new Promise<void>(resolve => { release = resolve })
    channelFixture.infer.mockImplementationOnce(async (_input: unknown, _context: unknown, hooks: RuntimeHooks) => { await gate; hooks.event({ type: 'message', message: { role: 'assistant', content: 'Noted.' } }) })
    return release
  }

  it('keeps the question for the person in Valley when a member writes, and tells the model whose message it is', async () => {
    const { runtime } = createBackendChannelFixture()
    const { id, question } = await waiting(runtime)
    await runtime.inbound('telegram', member('North', 'typed-there', 'other'))
    await ran(3)
    await settled(runtime, id, 'AWAITING_QUESTION')
    expect(runtime.coordinator.snapshot(id)!.thread!.question?.id).toBe(question.id)
    expect(await state(runtime, id, question.id)).toBe('OPEN')
    expect(asked(2)).toMatch(/^\[Message from another member of the group \(sender "other"\).*not the answer to your question "Which bed first\?".*\]\n\nNorth$/s)
    expect(runtime.coordinator.snapshot(id)!.thread!.messages.filter(item => item.role === 'user').at(-1)).toMatchObject({ displayContent: 'North' })
    await runtime.submit(typed(id, 'answer', 'South', { questionId: question.id, answerOption: 1 }))
    await settled(runtime, id)
    expect((await runtime.store.log(id)).questions.get(question.id)).toMatchObject({ state: 'ANSWERED', answer: { option: 1, actor: 'local-user' } })
    expect(asked(3)).toContain('the user chose "South"')
  })

  it('takes the answer from Valley while a member\'s message runs', async () => {
    const { runtime } = createBackendChannelFixture()
    const { id, question } = await waiting(runtime), release = holding()
    try {
      await runtime.inbound('telegram', member('North', 'typed-there', 'other'))
      await ran(3)
      await runtime.submit(typed(id, 'answer', 'South', { questionId: question.id, answerOption: 1 }))
      expect(await state(runtime, id, question.id)).toBe('ANSWERED')
      expect(channelFixture.infer).toHaveBeenCalledTimes(3)
    } finally { release() }
    await ran(4)
    await settled(runtime, id)
    expect(asked(3)).toContain('the user chose "South"')
  })

  it('runs a second message that came while the first one ran', async () => {
    const { runtime } = createBackendChannelFixture()
    const { id, question } = await waiting(runtime), release = holding()
    try {
      await runtime.inbound('telegram', member('North', 'first-there', 'other'))
      await ran(3)
      await runtime.inbound('telegram', member('Or the lawn?', 'second-there', 'sender'))
    } finally { release() }
    await ran(4)
    await settled(runtime, id, 'AWAITING_QUESTION')
    expect(asked(3)).toMatch(/\(sender "sender"\)[\s\S]*Or the lawn\?$/)
    expect(await state(runtime, id, question.id)).toBe('OPEN')
  })

  it('goes on with the answer, not with a member\'s message that failed', async () => {
    const { runtime } = createBackendChannelFixture()
    const { id, question } = await waiting(runtime)
    channelFixture.infer.mockRejectedValueOnce(new Error('Provider unavailable'))
    await runtime.inbound('telegram', member('North', 'typed-there', 'other'))
    await vi.waitFor(() => expect(runtime.coordinator.snapshot(id)).toMatchObject({ state: 'FAILED', paused: true }))
    expect(await state(runtime, id, question.id)).toBe('OPEN')
    await runtime.submit(typed(id, 'answer', 'South', { questionId: question.id, answerOption: 1 }))
    await settled(runtime, id)
    expect(channelFixture.infer).toHaveBeenCalledTimes(4)
    expect(asked(3)).toContain('the user chose "South"')
  })

  it('lets a member\'s turn ask nothing while the question waits', async () => {
    const { runtime } = createBackendChannelFixture()
    const { id, question } = await waiting(runtime)
    let result = ''
    channelFixture.infer.mockImplementationOnce(async (_input: unknown, _context: unknown, hooks: RuntimeHooks) => { result = await hooks.tool({ id: 'second-question', name: 'ask_user', arguments: { ...beds, question: 'Which can?' } }) })
    await runtime.inbound('telegram', member('North', 'typed-there', 'other'))
    await vi.waitFor(() => expect(result).toContain('still waits for the person in Valley'))
    await settled(runtime, id, 'AWAITING_QUESTION')
    expect(runtime.coordinator.snapshot(id)!.thread!.question?.id).toBe(question.id)
  })

  it('shows a question as text, and no press answers it', async () => {
    const { runtime } = createBackendChannelFixture()
    const id = await inGroup(runtime)
    channelFixture.infer.mockImplementationOnce(tool('ask_user', { ...beds, recommended: 1 }))
    await runtime.submit(typed(id, 'ask-here', 'Water the beds'))
    await settled(runtime, id, 'AWAITING_QUESTION')
    await vi.waitFor(() => expect(contents()).toHaveLength(2))
    expect(contents()[1]).toEqual({ type: 'text', format: 'telegramHtml', text: 'Which bed first?\n\n• South (recommended)\n• North\n\nThis question is answered in Valley.' })
    const question = runtime.coordinator.snapshot(id)!.thread!.question!
    expect(await runtime.questionPress('telegram', member('', 'press', 'other', { data: `q:${question.short}:0`, callbackQueryId: 'cb' }))).toBe('refused')
    expect(await state(runtime, id, question.id)).toBe('OPEN')
  })

  it('takes the answer given in Valley', async () => {
    const { runtime } = createBackendChannelFixture()
    const id = await inGroup(runtime)
    channelFixture.infer.mockImplementationOnce(tool('ask_user', beds))
    await runtime.submit(typed(id, 'ask-here', 'Water the beds'))
    await settled(runtime, id, 'AWAITING_QUESTION')
    const question = runtime.coordinator.snapshot(id)!.thread!.question!
    await runtime.submit(typed(id, 'answer', 'South', { questionId: question.id, answerOption: 1 }))
    await settled(runtime, id)
    expect((await runtime.store.log(id)).questions.get(question.id)).toMatchObject({ state: 'ANSWERED', answer: { option: 1, actor: 'local-user', surface: 'app' } })
  })

  it('gives a plan ordered in Valley no buttons there, nor a question the approved plan asks', async () => {
    const { runtime } = createBackendChannelFixture()
    const id = await inGroup(runtime)
    await runtime.coordinator.change(id, async thread => { thread.mode = 'plan'; return {} })
    channelFixture.infer.mockImplementationOnce(tool('present_plan', plan))
    await runtime.submit(typed(id, 'plan-here', 'Plan the watering'))
    await settled(runtime, id, 'AWAITING_QUESTION')
    await vi.waitFor(() => expect(contents()).toHaveLength(3))
    expect(contents().map(content => content.type)).toEqual(['text', 'text', 'text'])
    expect(contents()[2].text).toBe('This plan is reviewed in Valley.')
    const shown = runtime.coordinator.snapshot(id)!.thread!.plan!
    expect(shown).toMatchObject({ status: 'review', place: 'valley' })
    channelFixture.infer.mockImplementationOnce(tool('ask_user', beds))
    await runtime.approve(id, { planId: shown.id, revision: shown.revision!, artifactHash: shown.artifactHash!, instructionSnapshotId: shown.instructionSnapshotId! }, 'local-user')
    await vi.waitFor(() => expect(runtime.coordinator.snapshot(id)?.thread?.question).toBeTruthy())
    await settled(runtime, id, 'AWAITING_QUESTION')
    await vi.waitFor(() => expect(contents()).toHaveLength(4))
    expect(contents()[3].text).toContain('This question is answered in Valley.')
  })

  it('keeps the buttons of a plan a member asked for, for that member', async () => {
    const { runtime } = createBackendChannelFixture()
    const id = await inGroup(runtime)
    await runtime.coordinator.change(id, async thread => { thread.mode = 'plan'; return {} })
    channelFixture.infer.mockImplementationOnce(tool('present_plan', plan))
    await runtime.inbound('telegram', member('Plan the watering', 'plan-there', 'sender'))
    await settled(runtime, id, 'AWAITING_QUESTION')
    await vi.waitFor(() => expect(contents().map(content => content.type)).toEqual(['text', 'buttons']))
    expect(runtime.coordinator.snapshot(id)!.thread!.plan!.place).toBeUndefined()
  })
})

describe('a plan is answered in either place (H6)', () => {
  const planned = async (runtime: Runtime) => {
    const id = await started(runtime)
    await runtime.coordinator.change(id, async thread => { thread.mode = 'plan'; return {} })
    channelFixture.infer.mockImplementationOnce(tool('present_plan', { plan: '# Water the beds', tasks: '- [ ] North', acceptance: '- Wet soil', decisions: '- By hand' }))
    await runtime.inbound('telegram', message('Plan the watering', 'plan'))
    await settled(runtime, id, 'AWAITING_QUESTION')
    await vi.waitFor(() => expect(contents().map(content => content.type)).toEqual(['text', 'buttons']))
    const plan = runtime.coordinator.snapshot(id)!.thread!.plan!
    const [approve, refine] = contents()[1].choices!.map(choice => choice.value)
    const actions = new ChannelActions(runtime.channels.store)
    const tap = (value: string) => actions.consume(value, { channelId: 'telegram', chatRef: '123', senderId: 'sender', messageId: 'sent-3' }, action => action.kind === 'plan.approve' ? runtime.approve(id, action, 'telegram:123:sender') : runtime.refine(action))
    return { id, plan, expected: { planId: plan.id, revision: plan.revision!, artifactHash: plan.artifactHash!, instructionSnapshotId: plan.instructionSnapshotId! }, approve, refine, tap }
  }

  it('approved in Valley closes the phone\'s buttons, and a late tap there neither runs it twice nor reopens it', async () => {
    const { runtime } = createBackendChannelFixture()
    const { id, expected, approve, refine, tap } = await planned(runtime)
    await runtime.approve(id, expected, 'local-user')
    await settled(runtime, id)
    await vi.waitFor(() => expect(contents()).toContainEqual({ type: 'markup', messageId: 'sent-3', choices: [{ label: '✓ Yes, implement it', value: expect.stringMatching(/^q:[0-9a-f]{12}:done$/) }] }))
    const runs = channelFixture.infer.mock.calls.length
    await expect(tap(refine)).rejects.toThrow('Already answered')
    await tap(approve)
    await settled(runtime, id)
    expect(runtime.coordinator.snapshot(id)!.thread).toMatchObject({ mode: 'execute', plan: { status: 'approved' } })
    expect(channelFixture.infer).toHaveBeenCalledTimes(runs)
  })

  it('refined on the phone leaves nothing to approve in Valley', async () => {
    const { runtime } = createBackendChannelFixture()
    const { id, expected, refine, tap } = await planned(runtime)
    expect(await tap(refine)).toBe(true)
    await vi.waitFor(() => expect(contents()).toContainEqual({ type: 'markup', messageId: 'sent-3', choices: [{ label: '✓ Refine plan', value: expect.any(String) }] }))
    expect(runtime.coordinator.snapshot(id)!.thread!.plan!.status).toBe('changes')
    // The saved record of this revision still says "review"; the conversation decides.
    await expect(runtime.approve(id, expected, 'local-user')).rejects.toThrow('no longer awaiting approval')
    expect((await runtime.store.log(id)).approvals.size).toBe(0)
  })
})
