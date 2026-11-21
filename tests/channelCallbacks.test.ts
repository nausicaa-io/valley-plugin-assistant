import { describe, expect, it } from 'vitest'
import type { AiProviderStatus } from '../src/types'
import { approvalButtons, modelPickerButtons, parseCallbackData, parseModelPickerCallback, providerPickerButtons } from '../src/channelCallbacks'

/** The callback-data protocols of channel buttons: approvals and the two-step `/model` picker. */
const provider = (id: AiProviderStatus['provider'], models: string[]): AiProviderStatus => ({
  provider: id,
  configured: true,
  authMode: 'key',
  authSources: { envKey: false, savedKey: true },
  baseUrl: '',
  models: models.map((m) => ({ provider: id, id: m, tools: true }))
})

describe('approval callback protocol (C9)', () => {
  it('parses <action>:<requestId> and rejects junk', () => {
    expect(parseCallbackData('allow:r123')).toEqual({ action: 'allow', requestId: 'r123' })
    expect(parseCallbackData('block:r9')).toEqual({ action: 'block', requestId: 'r9' })
    expect(parseCallbackData('yes')).toBeNull() // legacy/no colon
    expect(parseCallbackData('frob:r1')).toBeNull() // unknown action
    expect(parseCallbackData('allow:')).toBeNull() // empty id
  })

  it('builds buttons that stay under the 64-byte limit; remember only when allowed', () => {
    const without = approvalButtons('r1234567890', false)
    expect(without.map((b) => b.value)).toEqual(['allow:r1234567890', 'skip:r1234567890', 'aask:r1234567890', 'block:r1234567890'])
    const withRemember = approvalButtons('r1234567890', true)
    expect(withRemember.some((b) => b.value.startsWith('aallow:'))).toBe(true)
    expect([...without, ...withRemember].every((b) => b.value.length <= 64)).toBe(true)
  })
})

describe('/model inline button picker', () => {
  it('offers every dynamically discovered provider', () => {
    expect(providerPickerButtons([
      provider('community-ai', ['community-model']),
      provider('ollama', ['llama3.1'])
    ])).toEqual([
      { label: 'Community-ai', value: 'mdlp:community-ai' },
      { label: 'Ollama', value: 'mdlp:ollama' }
    ])
  })

  it('lists a provider\'s seeded models for the second step', () => {
    const providers = [provider('ollama', ['llama3.1', 'qwen2.5']), provider('deepseek', ['deepseek-v4-flash'])]
    expect(modelPickerButtons('ollama', providers)).toEqual([
      { label: 'llama3.1', value: 'mdls:ollama:llama3.1' },
      { label: 'qwen2.5', value: 'mdls:ollama:qwen2.5' }
    ])
    expect(modelPickerButtons('kimi', providers)).toEqual([])
  })

  it('round-trips mdlp:/mdls: callback values and rejects everything else', () => {
    expect(parseModelPickerCallback('mdlp:deepseek')).toEqual({ kind: 'provider', provider: 'deepseek' })
    expect(parseModelPickerCallback('mdls:deepseek:deepseek-v4-flash')).toEqual({ kind: 'set', provider: 'deepseek', model: 'deepseek-v4-flash' })
    expect(parseModelPickerCallback('allow:r123')).toBeNull() // approval protocol, not the model picker
    expect(parseModelPickerCallback('mdlp:')).toBeNull()
    expect(parseModelPickerCallback('mdls:deepseek:')).toBeNull()
    expect(parseModelPickerCallback('mdls:deepseek')).toBeNull()
  })
})
