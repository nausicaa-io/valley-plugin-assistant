import { describe, expect, it, vi } from 'vitest'
import type { RuntimeHooks } from '../src/backend/runtimes'
// First: its mocks have to be in place before anything of the backend is loaded.
import { calls, FERN, messageId, started, whatsappFixture, write, type ApprovalRequest } from './whatsappFixture'
import { channelFixture } from './backendChannelFixture'

type Fixture = Awaited<ReturnType<typeof whatsappFixture>>
const command = 'command:core:file:write', WAITS = 'This needs a permission that is given in Valley, not here.'
const request = (test: Fixture, patch: Partial<ApprovalRequest> = {}): ApprovalRequest => ({ requestId: 'b7c1', conversationId: test.conversationId(), channel: 'telegram', caller: 'Assistant', summary: 'Assistant wants to run file:write.', targets: [{ kind: 'file', text: 'Changes garden/ferns.md' }], onlyInValley: [], expiresAt: Date.now() + 600_000, ...patch })

/** A turn from the phone that waits for a permission. */
const asking = async () => {
  const test = await started(), { api } = test.valley
  let state!: (event: { scopeId: string; state: string; permitId?: string }) => void, finish!: (record: unknown) => void
  vi.mocked(api.agent.onState).mockImplementation(listener => { state = listener as typeof state; return () => {} })
  vi.mocked(api.agent.describe).mockResolvedValue({ id: command, description: 'Write a note', effect: 'write', retry: 'never', available: true, location: 'backend', parameters: { type: 'object' } })
  vi.mocked(api.agent.invoke).mockImplementation(() => new Promise(resolve => { finish = resolve; state({ scopeId: 'scope', state: 'awaiting-approval' }) }))
  vi.mocked(api.agent.resume).mockImplementation(async () => { finish({ id: 'execution', command, revision: 1, status: 'completed', result: {} }) })
  calls('command_execute', { command, arguments: { path: 'garden/moss.md' } })
  await write(test, 'Write it down')
  await vi.waitFor(() => expect(test.texts().at(-1)).toContain(WAITS), { timeout: 4000 })
  return { test, api, allow: () => state({ scopeId: 'scope', state: 'running', permitId: 'permit' }) }
}
const plain = (test: Fixture) => expect(test.meta.sent().filter(message => message.type !== 'text')).toEqual([])

describe('an approval and WhatsApp', () => {
  it('waits in Valley: the phone gets one line, no request, no button and no word of who may approve', async () => {
    const { test, api, allow } = await asking()
    expect(vi.mocked(api.agent.invoke).mock.calls[0][3]).toMatchObject({ origin: { channel: 'whatsapp', sender: FERN } })
    plain(test)
    expect(test.texts().filter(text => text.includes(WAITS))).toHaveLength(1)
    expect(test.texts().join('\n')).not.toMatch(/may approve|allow once|disallow|garden/i)
    allow()
    await test.idle()
    plain(test)
  })

  it.each(['telegram', 'whatsapp'])('is not carried when the host hands one over for a WhatsApp conversation (as %s)', async channel => {
    const test = await started(), before = test.meta.sent().length
    test.approvals.ask(request(test, { channel: channel as ApprovalRequest['channel'] }))
    expect(await test.runtime.approvals.carries(test.conversationId())).toBe(false)
    expect(test.meta.sent()).toHaveLength(before)
    expect((await test.runtime.channels.store.all('whatsapp-1', 'action'))).toEqual([])
  })

  it('is answered by nothing that comes from WhatsApp: no press, no words, no reply and no reaction', async () => {
    const { test, api, allow } = await asking()
    test.approvals.ask(request(test))
    const line = test.meta.sent(FERN).at(-1)!.id, sent = test.meta.sent().length, turns = test.turns().length
    for (const data of ['apr:b7c1:allow', 'apr:b7c1:done', 'apr:']) await test.meta.injectCallback({ from: FERN, messageId: line, data, title: 'Allow once' })
    await test.meta.injectReaction({ from: FERN, messageId: line, emoji: '👍' })
    await test.meta.injectMessage({ from: FERN, text: 'Allow once', replyTo: line })
    await write(test, 'apr:b7c1:allow')
    await vi.waitFor(() => expect(test.session()!.queue).toHaveLength(2))
    // The words wait as messages of their own; the presses are nothing at all.
    expect(test.session()!.state).toBe('AWAITING_APPROVAL')
    expect(test.approvals.answer).not.toHaveBeenCalled()
    expect(api.agent.resume).not.toHaveBeenCalled()
    expect(test.turns().length).toBe(turns)
    expect(test.meta.sent()).toHaveLength(sent)
    allow()
    await test.idle()
    expect(test.approvals.answer).not.toHaveBeenCalled()
  })

  it('is not reached by a button the model makes itself', async () => {
    const test = await started()
    let result = ''
    channelFixture.infer.mockImplementationOnce(async (_input: unknown, _context: unknown, hooks: RuntimeHooks) => {
      result = await hooks.tool({ id: 'buttons', name: 'channel_send', arguments: { deliveryKey: 'buttons', content: { type: 'buttons', text: 'Go on?', choices: [{ label: 'Yes', value: 'apr:b7c1:allow' }] } } })
      hooks.event({ type: 'message', message: { role: 'assistant', content: 'Asked.' } })
    })
    await write(test, 'Ask me')
    await vi.waitFor(() => expect(result).not.toBe(''))
    const message = test.meta.sent(FERN).find(value => value.type === 'interactive')!
    expect(message.interactive!.action.buttons![0].reply.id).toMatch(/^choice:/)
    await test.idle()
    await test.meta.pressButton({ from: FERN, messageId: message.id, text: 'Yes' })
    await test.idle()
    expect(test.approvals.answer).not.toHaveBeenCalled()
    expect(messageId(test, 'Asked.')).toBeTruthy()
  })
})
