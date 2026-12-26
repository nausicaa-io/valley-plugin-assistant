import { describe, expect, it } from 'vitest'
import type { AiProviderStatus } from '../src/types'
import { modelPickerButtons, parseModelPickerCallback, providerPickerButtons } from '../src/channelCallbacks'

/** The callback-data protocol of the two-step `/model` picker's channel buttons. */
const provider = (id: AiProviderStatus['provider'], models: string[]): AiProviderStatus => ({
  provider: id,
  configured: true,
  authMode: 'key',
  authSources: { envKey: false, savedKey: true },
  baseUrl: '',
  models: models.map((m) => ({ provider: id, id: m, tools: true }))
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
    expect(parseModelPickerCallback('allow:r123')).toBeNull() // a tap on an approval button an older version sent
    expect(parseModelPickerCallback('mdlp:')).toBeNull()
    expect(parseModelPickerCallback('mdls:deepseek:')).toBeNull()
    expect(parseModelPickerCallback('mdls:deepseek')).toBeNull()
  })
})
