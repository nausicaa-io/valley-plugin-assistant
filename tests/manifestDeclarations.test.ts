// @vitest-environment node
import { expect, it } from 'vitest'
import config from '../config.json'
import { channelManager } from '../src/backend/channels/manager'

const permissions = config.permissions as Record<string, unknown>
const inventory = config.storageInventory as Array<{ id: string; location: { path?: string } }>

it('may reach only the hosts of the channels it speaks to itself: model requests are core\'s, on the connection the user set up', () => {
  const channelHosts = [...(channelManager as unknown as { endpointHosts: Map<string, string[]> }).endpointHosts.values()].flat()
  expect(permissions.network).toEqual({ hosts: channelHosts })
  expect(channelHosts).toEqual(['api.telegram.org', 'graph.facebook.com', 'lookaside.fbsbx.com'])
})

it('declares no permission it does not use: accounts, native tools, another runtime or a cache of its own', () => {
  expect(Object.keys(permissions).sort()).toEqual(['ai', 'approvals', 'credentials', 'incomingHttp', 'largeData', 'mcp', 'network', 'process', 'projectRoots', 'realm', 'storage'])
  // Its file tools read and write notes anywhere in the realm, each write past the Guards; it reads no index.
  expect(permissions.realm).toEqual({ read: 'all', write: 'all', index: false })
  // A turn runs in the plugin's backend: no program is shipped or started for it.
  expect(permissions.process).toEqual({ shell: true })
  expect(permissions.ai).toEqual(['discovery', 'chat', 'transcription'])
})

it('lists no storage of retired parts', () => {
  expect(inventory.map(entry => entry.id).filter(id => /harness|evaluation|toolbox|embedding|voice/.test(id))).toEqual([])
  expect(new Set(inventory.map(entry => entry.id)).size).toBe(inventory.length)
})
