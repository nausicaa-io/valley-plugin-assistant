import { afterEach, describe, expect, it } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import type { ChannelAccessInfo, ChannelInfo } from '../src/types'
import { createMockValleyApi } from './mock'
import { initRuntime } from '../src/runtime'
import { getStore, disposeStore } from '../src/store'
import { Settings } from '../src/Settings'
import type { ValleyPluginApi } from '../src/api'
import en from '../locales/en.json'
import de from '../locales/de.json'
import es from '../locales/es.json'
import fr from '../locales/fr.json'
import zh from '../locales/zh-CN.json'

const catalogs = { en, de, es, fr, 'zh-CN': zh }

afterEach(() => { cleanup(); disposeStore() })

const connection = (patch: Partial<ChannelInfo> = {}): ChannelInfo => ({ id: 'garden', type: 'telegram', displayName: 'Field bot', configured: true, running: true, connected: true, allowFrom: ['4242'], commands: [], ...patch } as ChannelInfo)
const refused: ChannelAccessInfo['refused'] = [{ senderId: '5150', chatRef: '5150', name: 'Moss', count: 2, lastAt: 1 }, { senderId: '6160', chatRef: '-1001', name: 'Fern', count: 1, lastAt: 0 }]
const open = async (channel: ChannelInfo, access?: ChannelAccessInfo, translate?: ValleyPluginApi['ui']['t']) => {
  const mock = createMockValleyApi({ channels: [channel] })
  if (translate) mock.api.ui.t = translate
  if (access) mock.channelAccess.set(channel.id, access)
  initRuntime(mock.api)
  getStore(mock.api)
  const { container } = render(<Settings section={channel.type} />)
  await waitFor(() => expect(container.querySelector('.settings-list-row')).toBeTruthy())
  await act(async () => { fireEvent.click(container.querySelector('.settings-list-row')!) })
  return { container, mock }
}

describe('who may write, in the settings of a connection', () => {
  it('shows a code to send from the phone, and says that the list is not the one of approvals', async () => {
    const { container } = await open(connection())
    await act(async () => { fireEvent.click(await screen.findByRole('button', { name: 'Create code' })) })
    expect(container.querySelector('.assistant-pairing-code')?.textContent).toBe('/pair FERN2345')
    expect(screen.getByRole('button', { name: 'New code' })).toBeTruthy()
    expect(container.textContent).toContain('who may approve is set in Valley\'s Guards settings')
  })

  it('offers no code while the connection is off', async () => {
    await open(connection({ running: false, connected: false }))
    expect((await screen.findByRole('button', { name: 'Create code' }) as HTMLButtonElement).disabled).toBe(true)
  })

  it('lists who tried to write and allows one of them; a later Save keeps them', async () => {
    const { container, mock } = await open(connection(), { pairing: null, refused })
    await screen.findByText('Tried to write')
    expect(container.textContent).toContain('ID 6160 in group -1001')
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Allow Moss' })) })
    expect(mock.driverCalls).toContainEqual(expect.objectContaining({ method: 'allow', payload: { channelId: 'garden', senderId: '5150', chatRef: '5150' } }))
    await waitFor(() => expect((screen.getByLabelText('Allowed senders') as HTMLInputElement).value).toBe('4242, 5150'))
    expect(screen.queryByRole('button', { name: 'Allow Moss' })).toBeNull()
    expect(screen.getByRole('button', { name: 'Allow Fern' })).toBeTruthy()
  })
})

it('says why somebody who writes anonymously or as a channel cannot be allowed', async () => {
  const { container } = await open(connection(), { pairing: null, refused: [], shared: [{ chatRef: '-1001', name: 'Moss news', count: 2 }] })
  await screen.findByText('Tried to write')
  expect(container.textContent).toContain('Moss news')
  expect(container.textContent).toContain('Anonymous or as a channel in group -1001. Several people can write under this name, so it cannot be allowed. Write there under your own name.')
  expect(screen.queryByRole('button', { name: /^Allow/ })).toBeNull()
})

describe('no state of a connection\'s page shows the name of a text instead of the text', () => {
  const each = <T,>(name: keyof ChannelInfo, values: T[]) => (patches: Partial<ChannelInfo>[]) => patches.flatMap(patch => values.map(value => ({ ...patch, [name]: value })))
  const states = [each('connected', [true, false]), each('running', [true, false]), each('configured', [true, false]), each('error', [undefined, 'Port in use'])].reduce((patches, add) => add(patches), [{}] as Partial<ChannelInfo>[])
  const pages: Array<[string, Partial<ChannelInfo>[]]> = [
    ['telegram', states.map(state => ({ ...state, allowFrom: ['4242', '-1001'] }))],
    ['whatsapp', each('publicCallbackUrl', [undefined, 'https://garden.example.com', 'no address'])(states).map(state => ({ ...state, type: 'whatsapp', webhookLocalUrl: 'http://127.0.0.1:8788/whatsapp/garden' }))]
  ]
  const access: ChannelAccessInfo[] = [{ pairing: null, refused: [] }, { pairing: { code: 'FERN2345', expiresAt: Date.now() + 600_000 }, refused, shared: [{ chatRef: '-1001', name: 'Moss news', count: 2 }], problem: 'Port in use' }]
  /** Everything a person or a screen reader gets, one entry per text. */
  const shown = (container: HTMLElement) => [container, ...container.querySelectorAll('*')].flatMap(node => [...[...node.childNodes].filter(child => child.nodeType === 3).map(child => child.textContent!), ...['title', 'aria-label', 'placeholder'].map(name => node.getAttribute(name) ?? '')]).filter(Boolean)

  it.each(pages.flatMap(([type, patches]) => Object.keys(catalogs).map(language => [type, language, patches] as const)))('%s in %s', async (_type, language, patches) => {
    const catalog = catalogs[language as keyof typeof catalogs] as Record<string, string>, asked = new Set<string>()
    for (const patch of patches) for (const info of access) {
      const { container } = await open(connection(patch), info, (key, params) => { asked.add(key); return catalog[key]?.replace(/\{\{(\w+)\}\}/g, (_match, name: string) => String(params?.[name] ?? '')) ?? key })
      await waitFor(() => expect(container.querySelector('.assistant-pairing-code') !== null).toBe(info.pairing !== null))
      expect(shown(container).filter(text => /\b(?:assistant|auto|connectionProviders)\.\w/.test(text)), JSON.stringify(patch)).toEqual([])
      cleanup(); disposeStore()
    }
    expect([...asked].filter(key => !(key in catalog))).toEqual([])
  }, 60_000)
})

describe('setting up WhatsApp', () => {
  const whatsapp = (patch: Partial<ChannelInfo> = {}) => connection({ type: 'whatsapp', displayName: 'Greenhouse', connected: false, webhookLocalUrl: 'http://127.0.0.1:8788/whatsapp/garden', ...patch })

  it('says what it waits for instead of "Not connected", and leads through the steps', async () => {
    const { container } = await open(whatsapp())
    expect(container.textContent).toContain('On, waiting for Meta to call')
    expect(container.textContent).toContain('Point an HTTPS tunnel to http://127.0.0.1:8788/whatsapp/garden')
    expect(container.textContent).toContain('appears here once the public address is saved')
    expect([...container.querySelectorAll('.assistant-readonly-value')].map(node => node.textContent)).toEqual(expect.arrayContaining(['Done', 'To do']))
  })

  it('names the whole address to enter at Meta', async () => {
    const { container } = await open(whatsapp({ publicCallbackUrl: 'https://garden.example.com' }))
    expect(container.textContent).toContain('enter https://garden.example.com/whatsapp/garden as the callback URL')
  })

  it('says that nothing is approved through WhatsApp, and never who may approve', async () => {
    const { container } = await open(whatsapp({ connected: true }))
    expect(container.textContent).toContain('Nothing can be approved through WhatsApp')
    expect(container.textContent).not.toMatch(/may approve|Guards/i)
  })

  it('says what WhatsApp does differently, and only there', async () => {
    const { container } = await open(whatsapp({ connected: true }))
    for (const part of ['What is different in WhatsApp', 'one finished message', 'edits there does not reach Valley', 'as single messages', 'cannot be changed', 'within 24 hours', 'Meta sends it again']) expect(container.textContent).toContain(part)
    cleanup()
    const telegram = await open(connection())
    expect(telegram.container.textContent).not.toContain('What is different in WhatsApp')
  })

  it('does not start over when a connection that worked breaks: it says "Not connected" and why', async () => {
    const { container } = await open(whatsapp({ error: 'Invalid OAuth access token' }))
    expect(container.textContent).toContain('Not connected')
    expect(container.textContent).toContain('Invalid OAuth access token')
    expect(container.textContent).not.toContain('Create a Meta app')
    cleanup()
    // One that could not start still shows the steps.
    const never = await open(whatsapp({ running: false, error: 'Port in use' }))
    expect(never.container.textContent).toContain('Create a Meta app')
  })

  it('is gone once the connection works, and an error is not called waiting', async () => {
    const working = await open(whatsapp({ connected: true }))
    expect(working.container.textContent).not.toContain('Create a Meta app')
    cleanup()
    const broken = await open(whatsapp({ error: 'Port in use' }))
    expect(broken.container.textContent).toContain('Not connected')
    expect(broken.container.textContent).toContain('Port in use')
  })
})
