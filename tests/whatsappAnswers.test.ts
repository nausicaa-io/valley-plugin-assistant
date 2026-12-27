import { readFileSync } from 'node:fs'
import { describe, expect, it, vi } from 'vitest'
// First: its mocks have to be in place before anything of the backend is loaded.
import { calls, FERN, later, started, typed, whatsappFixture, write } from './whatsappFixture'
import { channelFixture } from './backendChannelFixture'
import { WHATSAPP_LIMITS } from '../src/backend/channels/capabilities'

type Fixture = Awaited<ReturnType<typeof whatsappFixture>>
const beds = { question: 'Which bed first?', options: [{ label: 'North' }, { label: 'South' }] }
const many = { question: 'Which bed first?', options: ['North', 'South', 'East', 'West'].map(label => ({ label, description: `The ${label.toLowerCase()} one` })) }
const forms = (test: Fixture) => test.meta.sent(FERN).filter(message => message.type === 'interactive')
const record = async (test: Fixture, id: string) => (await test.runtime.store.log(test.conversationId())).questions.get(id)
const asked = async (question: Record<string, unknown> = beds) => {
  const test = await started()
  calls('ask_user', question)
  await write(test, 'Water the beds')
  await vi.waitFor(() => expect(test.session()).toMatchObject({ state: 'AWAITING_QUESTION', queue: [] }), { timeout: 4000 })
  await vi.waitFor(() => expect(test.texts().some(text => text.includes('Which bed first?'))).toBe(true))
  return { test, question: test.session()!.thread!.question!, message: forms(test).at(-1)! }
}

describe('a question on WhatsApp', () => {
  it.each([['buttons', beds, 'button'], ['a list', many, 'list']])('is answered with %s, once', async (_name, form, type) => {
    const { test, question, message } = await asked(form)
    expect(message.interactive!.type).toBe(type)
    const data = `q:${question.short}:1`
    await test.meta.pressButton({ from: FERN, messageId: message.id, data })
    await vi.waitFor(() => expect(test.texts().at(-1)).toBe('Answer to South'))
    expect(await record(test, question.id)).toMatchObject({ state: 'ANSWERED', answer: { option: 1, text: 'South', surface: 'whatsapp' } })
    await test.idle()
    // WhatsApp cannot take buttons away: a second press is told so, and runs nothing.
    const runs = channelFixture.infer.mock.calls.length
    await test.meta.pressButton({ from: FERN, messageId: message.id, data: `q:${question.short}:0` })
    await vi.waitFor(() => expect(test.texts().at(-1)).toBe('Already answered'))
    expect(channelFixture.infer).toHaveBeenCalledTimes(runs)
    expect(await record(test, question.id)).toMatchObject({ answer: { option: 1 } })
  })

  it.each([['the number of a choice', { ...many, options: many.options.map(option => ({ ...option, label: `${option.label} side of the old garden` })) }, '2', { option: 1 }], ['words of their own', beds, 'The herb bed', { text: 'The herb bed' }]])('is answered with %s', async (_name, form, text, answer) => {
    const { test, question } = await asked(form)
    await write(test, text)
    await vi.waitFor(async () => expect(await record(test, question.id)).toMatchObject({ state: 'ANSWERED', answer }))
  })

  it('answered in Valley, takes no press from the phone any more', async () => {
    const { test, question, message } = await asked()
    await typed(test, 'answer', 'South', { questionId: question.id, answerOption: 1 })
    await vi.waitFor(() => expect(test.texts().at(-1)).toBe('Answer to South'))
    await test.idle()
    await test.meta.pressButton({ from: FERN, messageId: message.id, data: `q:${question.short}:0` })
    await vi.waitFor(() => expect(test.texts().at(-1)).toBe('Already answered'))
    expect(await record(test, question.id)).toMatchObject({ state: 'ANSWERED', answer: { option: 1, surface: 'app' } })
  })

  it('out of time, says so on the phone and stays unanswered', async () => {
    const { test, question, message } = await asked()
    later((await record(test, question.id))!.expiresAt - Date.now() + 1000)
    // The reply window is open again: a press is a message of the person.
    await test.meta.pressButton({ from: FERN, messageId: message.id, data: `q:${question.short}:0` })
    await vi.waitFor(() => expect(test.texts().at(-1)).toContain('Too late to choose'))
    expect((await record(test, question.id))?.state).not.toBe('ANSWERED')
    // The next message is a turn of its own, and /clear works.
    await write(test, 'reed')
    await vi.waitFor(() => expect(test.texts().at(-1)).toBe('Answer to reed'), { timeout: 4000 })
    expect((await record(test, question.id))?.state).not.toBe('ANSWERED')
    await test.idle()
    await write(test, '/clear')
    await vi.waitFor(() => expect(test.turns()).toEqual([['assistant', 'Conversation cleared. Starting fresh.']]), { timeout: 4000 })
  })
})

describe('a plan on WhatsApp', () => {
  const planned = async () => {
    const test = await started()
    await test.runtime.coordinator.change(test.conversationId(), async thread => { thread.mode = 'plan'; return {} })
    calls('present_plan', { plan: '# Water the beds', tasks: '- [ ] North', acceptance: '- Wet soil', decisions: '- By hand' })
    await write(test, 'Plan the watering')
    await vi.waitFor(() => expect(forms(test)).toHaveLength(1), { timeout: 4000 })
    const [approve, refine] = forms(test)[0].interactive!.action.buttons!.map(button => button.reply.id)
    await vi.waitFor(() => expect(test.session()?.state).toBe('AWAITING_QUESTION'))
    return { test, message: forms(test)[0], approve, refine }
  }

  it('starts with a press, once; a second one is told that it is over', async () => {
    const { test, message, approve } = await planned()
    await test.meta.pressButton({ from: FERN, messageId: message.id, data: approve })
    await vi.waitFor(() => expect(test.session()!.thread!.plan!.status).toBe('approved'))
    await test.idle()
    const runs = channelFixture.infer.mock.calls.length
    vi.mocked(console.error).mockImplementation(() => {})
    await test.meta.pressButton({ from: FERN, messageId: message.id, data: approve })
    await vi.waitFor(() => expect(test.texts().at(-1)).not.toBe(message.interactive!.body.text))
    expect(channelFixture.infer).toHaveBeenCalledTimes(runs)
  })

  it.each(['de', 'en', 'es', 'fr', 'zh-CN'])('has labels that fit WhatsApp in %s', language => {
    const texts = JSON.parse(readFileSync(`locales/${language}.json`, 'utf8')) as Record<string, string>
    for (const key of ['assistant.plan.implement', 'assistant.plan.change']) expect(texts[key].length, texts[key]).toBeLessThanOrEqual(WHATSAPP_LIMITS.buttons.title)
    expect(texts['assistant.question.listButton'].length).toBeLessThanOrEqual(WHATSAPP_LIMITS.list.button)
    expect(texts['assistant.question.listSection'].length).toBeLessThanOrEqual(WHATSAPP_LIMITS.list.sectionTitle)
  })
})
