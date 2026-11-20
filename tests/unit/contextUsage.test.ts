// @vitest-environment node
import { describe, expect, it } from 'vitest'
import { contextWindowUsage, modelContextWindow } from '../../src/contextUsage'
import type { AssistantConfig } from '../../src/types'

describe('contextWindowUsage', () => {
  it('reports the used share of the window', () => {
    expect(contextWindowUsage(50_000, 200_000)).toEqual({ usedTokens: 50_000, windowTokens: 200_000, fraction: 0.25, percent: 25 })
    expect(contextWindowUsage(1, 200_000)?.percent).toBe(0)
    expect(contextWindowUsage(199_500, 200_000)?.percent).toBe(100)
  })

  it('caps an overfull window at 100 percent', () => {
    expect(contextWindowUsage(300_000, 200_000)).toMatchObject({ fraction: 1, percent: 100 })
  })

  it('returns null whenever either number is unknown', () => {
    for (const [used, window] of [[undefined, 200_000], [null, 200_000], [0, 200_000], [-5, 200_000], [Number.NaN, 200_000], [10_000, undefined], [10_000, null], [10_000, 0], [10_000, Infinity]] as const) {
      expect(contextWindowUsage(used, window)).toBeNull()
    }
  })
})

describe('modelContextWindow', () => {
  const config = {
    connections: [
      { id: 'forest', provider: 'openai', models: [{ provider: 'openai', id: 'fern', contextWindow: 128_000 }, { provider: 'openai', id: 'moss' }] },
      { id: 'meadow', provider: 'openai', models: [{ provider: 'openai', id: 'fern', contextWindow: 64_000 }] }
    ],
    providers: [{ provider: 'openai', configured: true, models: [{ provider: 'openai', id: 'moss', contextWindow: 32_000 }] }]
  } as unknown as Pick<AssistantConfig, 'connections' | 'providers'>

  it('uses the window of the chosen connection, then the provider model list', () => {
    expect(modelContextWindow({ provider: 'openai', model: 'fern', connectionId: 'meadow' }, config)).toBe(64_000)
    expect(modelContextWindow({ provider: 'openai', model: 'fern', connectionId: 'forest' }, config)).toBe(128_000)
    expect(modelContextWindow({ provider: 'openai', model: 'moss', connectionId: 'forest' }, config)).toBe(32_000)
  })

  it('returns null for an unknown model, a missing window or no configuration', () => {
    expect(modelContextWindow({ provider: 'openai', model: 'oak', connectionId: 'forest' }, config)).toBeNull()
    expect(modelContextWindow(null, config)).toBeNull()
    expect(modelContextWindow({ provider: 'openai', model: 'fern', connectionId: 'forest' }, null)).toBeNull()
  })
})
