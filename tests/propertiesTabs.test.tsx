import { expect, it } from 'vitest'
import { METADATA_PANEL_SEGMENT_V1 } from '@valley/plugin-sdk'
import { createMockValleyApi } from './mock'
import { initRuntime } from '../src/runtime'
import { initLocalization } from '../src/localization'
import { registerAssistantSurfaces } from '../src/surfaces'
import { disposeStore } from '../src/store'

it('registers exactly the Info, Conversation, Usage and Step Properties tabs, in that order', async () => {
  const mock = createMockValleyApi()
  initRuntime(mock.api)
  initLocalization(mock.api)
  const off = registerAssistantSurfaces(mock.api)
  expect(mock.api.interop.extensions.providers(METADATA_PANEL_SEGMENT_V1).map(entry => entry.extension.id)).toEqual(['assistant.info', 'assistant.properties', 'assistant.usage', 'assistant.step'])
  off()
  disposeStore()
})
