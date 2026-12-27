import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { PluginBackendApi } from '@valley/plugin-sdk'
import { initBackend } from '../../src/backend/runtime'
import { InboundMediaQueue, type InboundMediaJob, type IngestionDependencies } from '../../src/backend/channels/ingestionQueue'
import { memoryChannels } from '../memoryFiles'
import type { ChannelInboundMessage, ChannelLifecycleEvent } from '../../src/backend/channels/types'

const imported = vi.hoisted(() => vi.fn(async (input: { fileName: string; fileHandle: string }) => ({ id: crypto.randomUUID(), path: `attachment/${input.fileHandle}`, fileName: input.fileName, kind: 'image' as const, mime: 'image/webp' })))
vi.mock('../../src/backend/attachments', () => ({ importAttachmentFile: imported }))
let files: Map<string, Uint8Array>, writes: number[]
beforeEach(() => {
  files = new Map(); writes = []; imported.mockClear()
  initBackend({ storage: {
    open: async () => ({ handle: 'fixture' }), mkdir: async () => {},
    stat: async (location: { path: string }) => files.has(location.path) ? { size: files.get(location.path)!.length, kind: 'file' } : null,
    writeBytes: async (location: { path: string }, base64: string, append: boolean) => {
      const bytes = Uint8Array.from(atob(base64), char => char.charCodeAt(0)); writes.push(bytes.length)
      const before = append ? files.get(location.path) ?? new Uint8Array() : new Uint8Array()
      const next = new Uint8Array(before.length + bytes.length); next.set(before); next.set(bytes, before.length); files.set(location.path, next)
    },
    move: async (from: { path: string }, to: { path: string }) => { files.set(to.path, files.get(from.path)!); files.delete(from.path) },
    remove: async (location: { path: string }) => { files.delete(location.path) },
    exportFile: async (location: { path: string }) => ({ handle: location.path })
  }, files: { release: async () => {} } } as unknown as PluginBackendApi)
})
const message = (id: string): ChannelInboundMessage => ({ providerEventId: id, providerMessageId: id, chatRef: 'fern', senderId: 'fern', text: '', media: [{ provider: 'telegram', mediaId: 'sticker', kind: 'image', fileName: 'fern.webp', mime: 'image/webp', metadata: { media: 'sticker' } }] })
const downloaded = () => ({ response: new Response(new Uint8Array(200000).fill(1)), fileName: 'fern.webp', mime: 'image/webp', maxBytes: 500000 })
const handing = (load: (channelId: string, media: unknown, signal: AbortSignal) => Promise<ReturnType<typeof downloaded>>): IngestionDependencies['download'] => async (channelId, media, signal, read) => read(await load(channelId, media, signal))

describe('durable eager channel ingestion', () => {
  it('commits before slow download and deduplicates the event, with bounded spool writes', async () => {
    const repository = memoryChannels()
    let release!: (value: ReturnType<typeof downloaded>) => void
    const download = vi.fn(() => new Promise<ReturnType<typeof downloaded>>(resolve => { release = resolve }))
    const receive = vi.fn(async (_channelId: string, _message: ChannelInboundMessage) => {}), error = vi.fn()
    const queue = new InboundMediaQueue(repository, { download: handing(download), receive, error })
    await queue.accept('bot', message('1')); await queue.accept('bot', message('1'))
    await vi.waitFor(() => expect(download).toHaveBeenCalledOnce())
    expect(await repository.all('bot', 'media')).toHaveLength(1)
    expect(receive).not.toHaveBeenCalled()
    release(downloaded())
    await vi.waitFor(() => expect(receive).toHaveBeenCalledOnce())
    await vi.waitFor(async () => expect((await repository.all<InboundMediaJob>('bot', 'media'))[0].state).toBe('COMPLETE'))
    expect(Math.max(...writes)).toBeLessThanOrEqual(65536)
    expect(receive.mock.calls[0][1]).toMatchObject({ attachments: [{ fileName: 'fern.webp', metadata: { media: 'sticker' } }] })
    expect(files.size).toBe(0)
    await queue.stop()
  })
  it('records download failure without an empty turn and retries the original event', async () => {
    const repository = memoryChannels()
    const download = vi.fn().mockRejectedValueOnce(new Error('expired media')).mockImplementationOnce(async () => downloaded())
    const receive = vi.fn(async () => {}), error = vi.fn()
    const queue = new InboundMediaQueue(repository, { download: handing(download), receive, error })
    await queue.accept('bot', message('1'))
    await vi.waitFor(() => expect(error).toHaveBeenCalledOnce())
    expect(receive).not.toHaveBeenCalled()
    await queue.retry(JSON.stringify(['bot', '1']))
    await vi.waitFor(() => expect(receive).toHaveBeenCalledOnce())
    expect(download).toHaveBeenCalledTimes(2)
    await queue.stop()
  })
  it('reports a failed message to its sender once per attempt, and not when the queue stops', async () => {
    const repository = memoryChannels()
    const receive = vi.fn(async () => { throw new Error('Assistant is stopping') }), error = vi.fn(), failed = vi.fn(async () => {})
    const queue = new InboundMediaQueue(repository, { download: handing(async () => downloaded()), receive, error, failed })
    await queue.accept('bot', message('1'))
    await vi.waitFor(() => expect(failed).toHaveBeenCalledOnce())
    expect(failed).toHaveBeenCalledWith('bot', expect.objectContaining({ providerEventId: '1', chatRef: 'fern' }), 'Assistant is stopping')
    const stalledDownload = vi.fn((_id: string, _media: unknown, signal: AbortSignal) => new Promise<ReturnType<typeof downloaded>>((_resolve, reject) => signal.addEventListener('abort', () => reject(signal.reason))))
    const stalled = new InboundMediaQueue(repository, { download: handing(stalledDownload), receive, error, failed })
    await stalled.accept('bot', message('2'))
    await vi.waitFor(() => expect(stalledDownload).toHaveBeenCalledOnce())
    await stalled.stop()
    expect(failed).toHaveBeenCalledOnce()
    await queue.stop()
  })
  it('recovers a promoted attachment without re-downloading after dispatch interruption', async () => {
    const repository = memoryChannels(), id = JSON.stringify(['bot', '1'])
    const job: InboundMediaJob = { id, channelId: 'bot', message: { ...message('1'), attachments: [{ id: 'attachment', path: 'attachment/fern', fileName: 'fern.webp', kind: 'image', metadata: { media: 'sticker' } }] }, state: 'DISPATCHING', attempts: 1, spool: {} }
    await repository.put('bot', 'media', job)
    const download = vi.fn(async () => downloaded()), receive = vi.fn(async () => {})
    const queue = new InboundMediaQueue(repository, { download: handing(download), receive, error: vi.fn() })
    await queue.recover(); await vi.waitFor(() => expect(receive).toHaveBeenCalledOnce())
    expect(download).not.toHaveBeenCalled(); expect(imported).not.toHaveBeenCalled()
    await queue.stop()
  })
  it('rejects oversized streams before attachment promotion', async () => {
    const repository = memoryChannels(), receive = vi.fn(async () => {}), error = vi.fn()
    const queue = new InboundMediaQueue(repository, { download: handing(async () => ({ ...downloaded(), maxBytes: 10 })), receive, error })
    await queue.accept('bot', message('large'))
    await vi.waitFor(() => expect(error).toHaveBeenCalledOnce())
    expect(receive).not.toHaveBeenCalled(); expect(imported).not.toHaveBeenCalled(); expect(files.size).toBe(0)
    await queue.stop()
  })
})

describe('the order of what comes in', () => {
  const said = (id: string, text: string, chatRef = 'fern'): ChannelInboundMessage => ({ providerEventId: id, providerMessageId: id, chatRef, senderId: chatRef, text })
  const photo = (id: string, caption = '', albumId = 'walk'): ChannelInboundMessage => ({ ...message(id), text: caption, albumId, media: [{ provider: 'telegram', mediaId: `photo-${id}`, kind: 'image', fileName: `${id}.jpg`, metadata: { media: 'image' } }] })
  function fixture(repository = memoryChannels(), quietMs = 20) {
    const waiting: Array<() => void> = [], seen: string[] = [], received: ChannelInboundMessage[] = []
    const download = vi.fn((_channelId: string, _media: unknown, _signal: AbortSignal) => new Promise<ReturnType<typeof downloaded>>(resolve => waiting.push(() => resolve(downloaded()))))
    const receive = vi.fn(async (_channelId: string, value: ChannelInboundMessage) => { received.push(value); seen.push(value.text || value.providerEventId!) })
    const event = vi.fn(async (_channelId: string, value: ChannelLifecycleEvent) => { seen.push(`${value.type}:${value.providerMessageId}`) })
    const queue = new InboundMediaQueue(repository, { download: handing(download), receive, event, error: vi.fn() }, quietMs)
    return { queue, repository, download, receive, event, seen, received, arrive: () => waiting.splice(0).forEach(release => release()) }
  }

  it('keeps the order of one chat while a file loads, and does not hold up another chat', async () => {
    const { queue, download, seen, arrive } = fixture()
    await queue.accept('bot', message('voice')); await queue.accept('bot', said('2', 'And this too'))
    await queue.accept('bot', said('3', 'Hello from the moss', 'moss'))
    await vi.waitFor(() => expect(seen).toEqual(['Hello from the moss']))
    expect(download).toHaveBeenCalledOnce()
    arrive()
    await vi.waitFor(() => expect(seen).toEqual(['Hello from the moss', 'voice', 'And this too']))
    await queue.stop()
  })

  it('lets /stop pass what is still loading, in its chat and in the others', async () => {
    const { queue, download, seen, arrive } = fixture()
    for (const chat of ['a', 'b', 'c', 'd']) await queue.accept('bot', { ...message(`file-${chat}`), chatRef: chat, senderId: chat })
    await vi.waitFor(() => expect(download).toHaveBeenCalledTimes(4))
    await queue.accept('bot', said('s1', '/stop', 'a')); await queue.accept('bot', said('s2', '/stop ', 'e'))
    await vi.waitFor(() => expect(seen).toEqual(['/stop', '/stop ']))
    arrive(); await queue.stop()
  })

  const states = async (repository: ReturnType<typeof memoryChannels>) => (await repository.all<InboundMediaJob>('bot', 'media')).map(job => [job.message.text || job.event?.type || job.id, job.state])

  it('/stop ends what its chat was sent before it and has not started, and nothing else', async () => {
    const { queue, repository, download, seen, received, arrive } = fixture()
    await queue.accept('bot', message('voice')); await queue.accept('bot', said('2', 'Delete the old lists'))
    await queue.acceptEvent('bot', { type: 'reaction', providerEventId: '3', chatRef: 'fern', senderId: 'fern', providerMessageId: '0', emoji: '👍' })
    await queue.accept('bot', { ...said('4', 'In another topic'), topicId: 'beds' })
    await queue.accept('bot', { ...message('5'), chatRef: 'moss', senderId: 'moss' })
    await vi.waitFor(() => expect(download).toHaveBeenCalledTimes(2))
    await queue.accept('bot', said('6', '/stop')); await queue.accept('bot', said('7', 'Water the beds'))
    await vi.waitFor(() => expect(seen[0]).toBe('/stop'))
    expect(received[0].stoppedWaiting).toBe(true)
    arrive()
    await vi.waitFor(() => expect(seen).toHaveLength(5))
    expect(seen.filter(text => text !== '5')).toEqual(['/stop', 'reaction:0', 'In another topic', 'Water the beds'])
    expect(await states(repository)).toEqual([[JSON.stringify(['bot', 'voice']), 'COMPLETE'], ['Delete the old lists', 'COMPLETE'], ['reaction', 'COMPLETE'], ['In another topic', 'COMPLETE'], [JSON.stringify(['bot', '5']), 'COMPLETE'], ['/stop', 'COMPLETE'], ['Water the beds', 'COMPLETE']])
    expect(files.size).toBe(0)
    await queue.stop()
    // Nor after a restart.
    const after = fixture(repository)
    await after.queue.recover(); await after.queue.accept('bot', said('8', 'Hello'))
    await vi.waitFor(() => expect(after.seen).toEqual(['Hello']))
    await after.queue.stop()
  })

  it('/stop that waited with older messages while Valley was closed ends them too', async () => {
    const repository = memoryChannels(), before = fixture(repository)
    await before.queue.accept('bot', message('voice')); await vi.waitFor(() => expect(before.download).toHaveBeenCalledOnce())
    await before.queue.accept('bot', said('2', 'Delete the old lists'))
    before.receive.mockImplementation(async () => { throw new Error('unused') })
    // Valley stops before /stop could say anything.
    const stored = repository.put.bind(repository)
    vi.spyOn(repository, 'put').mockImplementationOnce(async (...args) => { await stored(...args); void before.queue.stop() })
    await before.queue.accept('bot', said('3', '/stop'))
    before.arrive(); await before.queue.stop()
    const after = fixture(repository)
    after.download.mockImplementation(async () => downloaded())
    await after.queue.recover(); await after.queue.accept('bot', said('4', 'Water the beds'))
    await vi.waitFor(() => expect(after.seen).toHaveLength(2))
    expect(after.received.map(value => [value.text, value.stoppedWaiting])).toEqual(expect.arrayContaining([['/stop', true], ['Water the beds', undefined]]))
    await after.queue.stop()
  })

  it('/stop waits for a message that is just being handed on, so that its turn can be stopped', async () => {
    const { queue, receive, seen } = fixture()
    let handedOn!: () => void
    receive.mockImplementationOnce(async (_channelId, value) => { await new Promise<void>(resolve => { handedOn = resolve }); seen.push(value.text) })
    await queue.accept('bot', said('1', 'Delete the old lists'))
    await vi.waitFor(() => expect(receive).toHaveBeenCalledOnce())
    await queue.accept('bot', said('2', '/stop'))
    await new Promise(resolve => setTimeout(resolve, 20))
    expect(receive).toHaveBeenCalledOnce()
    handedOn()
    await vi.waitFor(() => expect(seen).toEqual(['Delete the old lists', '/stop']))
    expect(receive.mock.calls[1][1].stoppedWaiting).toBeUndefined()
    await queue.stop()
  })

  it('goes on with the next message after one that failed', async () => {
    const { queue, receive, seen } = fixture()
    receive.mockRejectedValueOnce(new Error('Conversation is busy'))
    await queue.accept('bot', said('1', 'first')); await queue.accept('bot', said('2', 'second'))
    await vi.waitFor(() => expect(seen).toEqual(['second']))
    await queue.stop()
  })

  it('makes one message of an album, with its caption and all its files, and takes no part twice', async () => {
    const { queue, repository, seen, received, download, arrive } = fixture()
    await queue.accept('bot', photo('1', 'Our walk')); await queue.accept('bot', photo('2')); await queue.accept('bot', photo('3', 'and the lake'))
    await queue.accept('bot', said('4', 'Which one is best?')); await queue.accept('bot', photo('2'))
    for (let file = 1; file <= 3; file++) { await vi.waitFor(() => expect(download).toHaveBeenCalledTimes(file)); arrive() }
    await vi.waitFor(() => expect(seen).toEqual(['Our walk\nand the lake', 'Which one is best?']))
    expect(received[0]).toMatchObject({ providerEventId: '1', attachments: [{}, {}, {}] })
    expect((await repository.all<InboundMediaJob>('bot', 'media')).map(job => [job.message.providerMessageId, job.state, job.mergedInto])).toEqual([
      ['1', 'COMPLETE', undefined], ['2', 'COMPLETE', JSON.stringify(['bot', '1'])], ['3', 'COMPLETE', JSON.stringify(['bot', '1'])], ['4', 'COMPLETE', undefined]
    ])
    await queue.stop()
  })

  it('completes an album after a restart, also when its last part arrives only then', async () => {
    const repository = memoryChannels(), before = fixture(repository, 60_000)
    await before.queue.accept('bot', photo('1', 'Our walk')); await before.queue.accept('bot', photo('2'))
    await before.queue.stop()
    expect(before.seen).toEqual([])
    const after = fixture(repository)
    after.download.mockImplementation(async () => downloaded())
    await after.queue.recover(); await after.queue.accept('bot', photo('2')); await after.queue.accept('bot', photo('3'))
    await vi.waitFor(() => expect(after.received).toMatchObject([{ text: 'Our walk', attachments: [{}, {}, {}] }]))
    await after.queue.stop()
  })

  it('handles an edit or a reaction once, after the message it belongs to', async () => {
    const { queue, seen, event, arrive, download } = fixture()
    await queue.accept('bot', message('1'))
    const edited: ChannelLifecycleEvent = { type: 'edited', providerEventId: '9', chatRef: 'fern', senderId: 'fern', providerMessageId: '1', text: 'The left one' }
    await queue.acceptEvent('bot', edited); await queue.acceptEvent('bot', edited)
    await vi.waitFor(() => expect(download).toHaveBeenCalledOnce())
    expect(event).not.toHaveBeenCalled()
    arrive()
    await vi.waitFor(() => expect(seen).toEqual(['1', 'edited:1']))
    await queue.stop()
  })

  it('marks what waited while Valley was closed', async () => {
    const { queue, received } = fixture()
    await queue.accept('bot', { ...said('1', 'Good morning'), receivedAt: Date.now() - 3_600_000 }); await queue.accept('bot', { ...said('2', 'Now'), receivedAt: Date.now() - 1_000 })
    await vi.waitFor(() => expect(received.map(value => Boolean(value.late))).toEqual([true, false]))
    await queue.stop()
  })
})
