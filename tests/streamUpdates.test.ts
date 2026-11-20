import { describe, expect, it, vi } from 'vitest'
import { channelFixture, createBackendChannelFixture } from './backendChannelFixture'
import { memoryStore } from './memoryFiles'
import type { AiChatThread } from '../src/types'
import type { SessionEvent, SessionSnapshot } from '../src/contracts/execution'

// About 1 MB, like the largest stored conversations, among 150 chats.
const large = (id: string): AiChatThread => ({ id, title: 'Moss transect', createdAt: 1, updatedAt: 1, messages: Array.from({ length: 40 }, (_, index) => ({ id: `${id}-${index}`, role: index % 2 ? 'assistant' as const : 'user' as const, content: `Moss transect note ${index} `.padEnd(24000, 'lichen ') })) })

describe('streaming updates of a large conversation', () => {
  it('publishes streaming text without the unchanged messages and never writes it, while saves are slow', async () => {
    const { runtime, emit } = createBackendChannelFixture()
    for (let index = 0; index < 149; index++) channelFixture.threads.set(`fern-${index}`, { id: `fern-${index}`, title: `Fern ${index}`, createdAt: 1, updatedAt: 1, messages: [] })
    const thread = large('moss')
    channelFixture.threads.set(thread.id, structuredClone(thread))
    // Every file write takes 300 ms, as on a busy host; streaming text arrives every 110 ms.
    const files = channelFixture.files, writes: Array<{ file: string; text: string }> = []
    const append = files.append, write = files.write
    vi.spyOn(files, 'append').mockImplementation(async (file, text) => { writes.push({ file, text }); await new Promise(resolve => setTimeout(resolve, 300)); return append(file, text) })
    vi.spyOn(files, 'write').mockImplementation(async (file, text) => { writes.push({ file, text }); await new Promise(resolve => setTimeout(resolve, 300)); return write(file, text) })
    const texts = Array.from({ length: 30 }, (_, index) => `Moss covers ${index + 1} plots`)
    channelFixture.infer.mockImplementationOnce(async (_input: unknown, _context: unknown, hooks: { event(value: unknown): void }) => {
      for (const text of texts) { hooks.event({ type: 'text', text }); await new Promise(resolve => setTimeout(resolve, 110)) }
      hooks.event({ type: 'message', message: { role: 'assistant', content: `${texts.at(-1)}.` } })
    })
    await runtime.submit({ id: 'stream-turn', conversationId: thread.id, text: 'Count the moss plots', thread })
    await vi.waitFor(() => expect(runtime.coordinator.snapshot(thread.id)?.state).toBe('IDLE'), { timeout: 30000, interval: 50 })
    await vi.waitFor(() => expect(channelFixture.threads.get(thread.id)?.messages.at(-1)?.content).toBe(`${texts.at(-1)}.`))

    const published = emit.mock.calls.filter(([name]) => name === 'session.changed').map(([, value]) => value as { session: SessionSnapshot; event: SessionEvent })
    const streamed = published.filter(value => value.event.type === 'stream')
    expect(streamed.length).toBeGreaterThan(1)
    for (const value of streamed) {
      expect(value.session.thread).toBeUndefined()
      expect(JSON.stringify(value).length).toBeLessThan(4096)
    }
    expect(streamed.at(-1)!.session.streamingText).toBe(texts.at(-1))
    expect(published.filter(value => value.event.type !== 'stream').every(value => value.session.thread?.messages.length)).toBe(true)
    expect(published.at(-1)!.session).toMatchObject({ state: 'IDLE', streamingText: '' })
    expect(published.at(-1)!.session.thread!.messages.slice(-2).map(message => message.content)).toEqual(['Count the moss plots', `${texts.at(-1)}.`])

    // Streamed text is never written: not in the run, not in the history, only the settled reply.
    const history = writes.filter(entry => entry.file.endsWith('/moss/events.jsonl')).map(entry => entry.text.trim().split('\n').map(line => JSON.parse(line) as { type: string; index?: number; message?: { content: string } }))
    for (const streamedOnly of texts.slice(0, -1)) expect(writes.some(entry => entry.text.includes(`${streamedOnly}"`) || entry.text.includes(`${streamedOnly}.`))).toBe(false)
    expect(writes.filter(entry => entry.file.endsWith('/run.json')).some(entry => entry.text.includes('Moss covers'))).toBe(false)
    expect(history.flat().filter(event => event.message?.content.includes('Moss covers')).map(event => event.message!.content)).toEqual([`${texts.at(-1)}.`])
    // The first save appends the 40 stored messages once; later saves append only the message that is new or changed:
    // the user message, the same message once its attachments are read, the reply.
    expect(history[0].filter(event => event.type === 'message')).toHaveLength(40)
    expect(history.slice(1).map(events => events.filter(event => event.type === 'message').map(event => event.index)).filter(indexes => indexes.length)).toEqual([[40], [40], [41]])
    for (const events of history.slice(1)) expect(JSON.stringify(events).length).toBeLessThan(4096)
    const store = runtime.store, live = runtime.coordinator.snapshot(thread.id)!
    expect(await store.run(thread.id)).toMatchObject({ state: 'IDLE', queue: [], revision: live.revision })
    expect((await memoryStore(files).log(thread.id)).messages).toEqual(live.thread!.messages)
  }, 40000)
})
