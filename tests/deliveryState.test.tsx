import * as React from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { createMockValleyApi } from './mock'
import { initRuntime } from '../src/runtime'
import { initLocalization } from '../src/localization'
import { buildTranscript } from '../src/transcript/model'
import { Transcript, type PlanCardData } from '../src/transcript/Transcript'
import { useDeliveries, type TranscriptDeliveries } from '../src/transcript/DeliveryState'
import type { DeliveryView } from '../src/delivery'
import type { AiMessage } from '../src/types'

let mock: ReturnType<typeof createMockValleyApi>
beforeEach(() => { mock = createMockValleyApi(); initRuntime(mock.api); initLocalization(mock.api) })
afterEach(cleanup)

const messages: AiMessage[] = [
  { id: 'u1', role: 'user', content: 'How is the forest?', ts: 1 }, { id: 'a1', role: 'assistant', content: 'Quiet.', ts: 2 },
  { id: 'manual:fern:1', channelDeliveryId: 'manual:fern:1', role: 'assistant', content: 'On my way', ts: 3 }
]
function mount(views: Array<Partial<DeliveryView> & Pick<DeliveryView, 'id' | 'state'>>, list = messages, plan?: PlanCardData) {
  const onResend = vi.fn<TranscriptDeliveries['onResend']>(async () => {})
  const deliveries = { states: new Map(views.map(view => [view.id, { conversationId: 'fern', ...view }])), channel: 'Telegram', onResend }
  const view = render(<Transcript items={buildTranscript({ messages: list })} messages={list} conversationId="fern" busy={false} phase="thinking" showTimestamps={false}
    questionStates={new Map()} searchIndex={new Map()} deliveries={deliveries} plan={plan} onAnswer={vi.fn()} onStop={vi.fn()} />)
  return { ...view, onResend }
}
const row = (container: HTMLElement, text: string) => [...container.querySelectorAll<HTMLElement>('.assistant-msg')].find(element => element.textContent?.includes(text))!

describe('the state of a message in a channel conversation', () => {
  it('stands at the message it belongs to, and offers "Send again" only where a person decides', () => {
    const { container } = mount([
      { id: 'typed:fern:u1', state: 'WAITING', dueAt: 1 }, { id: 'reply:fern:a1', state: 'FAILED', error: 'chat not found' }, { id: 'manual:fern:1', state: 'UNKNOWN', error: 'socket hang up' }
    ])
    const typed = row(container, 'How is the forest?'), reply = row(container, 'Quiet.'), manual = row(container, 'On my way')
    expect(typed.textContent).toContain('Waiting for the network. Valley sends it by itself.')
    expect(within(typed).queryByRole('button', { name: 'Send again' })).toBeNull()
    expect(reply.textContent).toContain('Not sent: chat not found')
    expect(manual.textContent).toContain('May not have arrived')
    expect(within(reply).getByRole('button', { name: 'Send again' })).toBeTruthy()
    expect(within(manual).getByRole('button', { name: 'Send again' })).toBeTruthy()
  })

  it('shows an edit made on the phone and the emoji people put on a message', () => {
    const { container } = mount([], [
      { id: 'u1', role: 'user', content: '[Written by "moss".]\n\nMeet at six', displayContent: 'Meet at six', edited: 5, ts: 1 },
      { id: 'a1', role: 'assistant', content: 'Quiet.', ts: 2, reactions: [{ emoji: '👍', by: '7', name: 'moss' }, { emoji: '👀', by: '8' }] }
    ])
    expect(row(container, 'Meet at six').querySelector('.assistant-msg-meta')?.textContent).toContain('Edited')
    expect(container.textContent).not.toContain('Written by')
    expect([...row(container, 'Quiet.').querySelectorAll<HTMLElement>('.assistant-reactions > span')].map(element => [element.textContent, element.title])).toEqual([['👍', 'moss'], ['👀', '8']])
    expect(row(container, 'Meet at six').querySelector('.assistant-reactions')).toBeNull()
  })

  it('sends that message again once per press and says when that failed', async () => {
    const { container, onResend } = mount([{ id: 'reply:fern:a1', state: 'FAILED', error: 'chat not found' }])
    let refuse!: (error: Error) => void
    onResend.mockImplementationOnce(() => new Promise((_resolve, reject) => { refuse = reject }))
    const button = within(row(container, 'Quiet.')).getByRole('button', { name: 'Send again' })
    fireEvent.click(button); fireEvent.click(button)
    expect(onResend).toHaveBeenCalledTimes(1); expect(onResend).toHaveBeenCalledWith('reply:fern:a1')
    act(() => refuse(new Error('Channel is disabled')))
    await waitFor(() => expect(row(container, 'Quiet.').textContent).toContain('Channel is disabled'))
    expect(button).not.toBeDisabled()
  })

  it('names the time of a limit and one quiet word for a message that arrived', () => {
    const { container } = mount([{ id: 'typed:fern:u1', state: 'READ' }, { id: 'manual:fern:1', state: 'LIMITED', dueAt: new Date(2026, 11, 27, 14, 5).getTime() }])
    expect(row(container, 'On my way').textContent).toMatch(/Telegram asks to wait\. Valley sends it at .*05/)
    expect(row(container, 'How is the forest?').querySelector('.assistant-delivery-mark')?.textContent).toBe('Read')
    expect(row(container, 'How is the forest?').querySelector('.assistant-delivery')).toBeNull()
  })

  it('shows a file the model sent as the message it is on the phone, with its caption and state', async () => {
    const send = (id: string, content: object, result: object): AiMessage[] => [
      { id: `call-${id}`, role: 'assistant', content: '', activityRunId: 'run', toolCalls: [{ id, name: 'channel_send', arguments: { deliveryKey: id, content } }], ts: 2 },
      { id: `result-${id}`, role: 'tool', name: 'channel_send', toolCallId: id, content: JSON.stringify(result), ts: 3 }
    ]
    const file = { path: 'chats/fern/moss-map.pdf', fileName: 'moss-map.pdf', mime: 'application/pdf', kind: 'pdf' }
    const list: AiMessage[] = [messages[0],
      ...send('map', { type: 'attachment', attachmentId: 'a', caption: 'The moss map' }, { success: true, value: { state: 'FAILED', file } }),
      ...send('refused', { type: 'attachment', attachmentId: 'b' }, { success: false, error: { message: 'Guard denied' } }),
      ...send('contact', { type: 'contact' }, { success: true, value: { state: 'ACCEPTED', file } }),
      { id: 'a1', role: 'assistant', content: 'Sent.', ts: 4 }]
    const { container, onResend } = mount([{ id: 'tool:run:map', state: 'FAILED', error: 'file too large' }], list)
    expect(container.querySelectorAll('.assistant-reply')).toHaveLength(2)
    const sent = row(container, 'The moss map')
    expect(sent.textContent).toContain('moss-map.pdf'); expect(sent.textContent).toContain('Not sent: file too large')
    await act(async () => { fireEvent.click(within(sent).getByRole('button', { name: 'Send again' })) })
    expect(onResend).toHaveBeenCalledWith('tool:run:map')
  })

  it('shows a plan whose buttons did not reach the phone', () => {
    mount([{ id: 'plan-review:fern:plan:2', state: 'FAILED', error: 'Forbidden' }], messages, { id: 'plan', revision: 2, status: 'review' })
    expect(within(screen.getByRole('group')).getByText('Not sent: Forbidden')).toBeTruthy()
  })
})

it('reads the states again after a reload and keeps what an event said meanwhile', async () => {
  let answer!: (views: DeliveryView[]) => void
  const listeners = new Set<(value: unknown) => void>()
  mock.api.backend.call = vi.fn((method: string) => method === 'delivery.list' ? new Promise(resolve => { answer = resolve as typeof answer }) : Promise.resolve(undefined)) as typeof mock.api.backend.call
  mock.api.backend.on = ((name: string, listener: (value: unknown) => void) => { if (name === 'delivery.changed') listeners.add(listener); return () => { listeners.delete(listener) } }) as typeof mock.api.backend.on
  function Probe() { return <output>{[...useDeliveries('fern').values()].map(view => `${view.id}=${view.state}`).sort().join(' ')}</output> }
  const { container, unmount } = render(<Probe />)
  const say = (view: DeliveryView) => act(() => { for (const listener of listeners) listener(view) })
  say({ id: 'a', conversationId: 'fern', state: 'ACCEPTED' }); say({ id: 'x', conversationId: 'moss', state: 'FAILED' })
  await act(async () => answer([{ id: 'a', conversationId: 'fern', state: 'WAITING' }, { id: 'b', conversationId: 'fern', state: 'FAILED' }]))
  expect(container.textContent).toBe('a=ACCEPTED b=FAILED')
  unmount()
  expect(listeners.size).toBe(0)
})
