import * as React from 'react'
import { render } from '@testing-library/react'
import { expect, it } from 'vitest'
import type { PluginSegmentViewProps } from '@valley/plugin-sdk'
import config from '../config.json'
import en from '../locales/en.json'
import * as plugin from '../src/index'
import { createMockValleyApi } from './mock'
import { getStore } from '../src/store'

it('declares exactly the Info, Conversation, Usage and Step Properties tabs, in that order', () => {
  expect(config.ui.propertiesSegments.map(segment => [segment.id, en[segment.labelKey as keyof typeof en], segment.icon])).toEqual([['assistant.info', 'Info', 'info'], ['assistant.properties', 'Conversation', 'chat'], ['assistant.usage', 'Usage', 'layers'], ['assistant.step', 'Step', 'workflow']])
  expect(config.ui.propertiesSegments.map(segment => 'editCommand' in segment ? segment.editCommand : undefined)).toEqual([undefined, 'update-properties', undefined, undefined])
})

it('draws the tab of the conversation the panel is for, also when another chat is open', async () => {
  const mock = createMockValleyApi()
  for (const [id, title] of [['canopy', 'Canopy report'], ['meadow', 'Meadow report']]) mock.chatThreads.set(id, { id, title, createdAt: 1, updatedAt: 1, messages: [{ role: 'user', content: 'Count.' }] })
  const dispose = plugin.register(mock.api)
  try {
    const store = getStore(mock.api)
    await store.whenReady
    await store.openChat('canopy')
    const subject = { relPath: '', kind: 'unsupported', subject: { pluginId: mock.api.pluginId, surface: 'main_workspace', view: {}, item: { id: 'meadow', title: 'Meadow report', state: { chatId: 'meadow' } } } } as unknown as PluginSegmentViewProps['subject']
    const view = render(<plugin.InfoView surfaceId="fixture" subject={subject} />)
    expect(await view.findByText('Meadow report')).toBeVisible()
    expect(view.queryByText('Canopy report')).toBeNull()
    view.unmount()
  } finally { await dispose() }
})
