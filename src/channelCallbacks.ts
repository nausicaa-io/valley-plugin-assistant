import type { AiProviderId, AiProviderStatus } from './types'
import { capitalize } from '@valley/plugin-sdk/normalize'

/**
 * The callback-data protocol of the `/model` picker's channel buttons. Typed commands are parsed and resolved by the one
 * command registry, `src/commands/registry.ts`. Approvals have no buttons here: they are answered in Valley's own window.
 */

// ── /model inline-keyboard picker (Telegram, deepseek/kimi/ollama only) ─────
// Two-step picker so each keyboard stays short: a provider tap (`mdlp:`) sends
// back that provider's model buttons (`mdls:`).

/** One button per allowed provider for the first picker step. */
export function providerPickerButtons(providers: AiProviderStatus[]): { label: string; value: string }[] {
  return providers.map((provider) => ({
    label: provider.name || capitalize(provider.provider),
    value: `mdlp:${provider.provider}`
  }))
}

/** One button per model the given provider exposes, for the second picker step. */
export function modelPickerButtons(provider: AiProviderId, providers: AiProviderStatus[]): { label: string; value: string }[] {
  const status = providers.find((p) => p.provider === provider)
  return (status?.models ?? []).map((m) => ({ label: m.id, value: `mdls:${provider}:${m.id}` }))
}

export type ModelPickerTap =
  | { kind: 'provider'; provider: AiProviderId }
  | { kind: 'set'; provider: AiProviderId; model: string }

/** Parse a `mdlp:`/`mdls:` callback_data value; null for anything else. */
export function parseModelPickerCallback(data: string): ModelPickerTap | null {
  if (data.startsWith('mdlp:')) {
    const provider = data.slice('mdlp:'.length) as AiProviderId
    return provider ? { kind: 'provider', provider } : null
  }
  if (data.startsWith('mdls:')) {
    const rest = data.slice('mdls:'.length)
    const idx = rest.indexOf(':')
    if (idx === -1) return null
    const provider = rest.slice(0, idx) as AiProviderId
    const model = rest.slice(idx + 1)
    return provider && model ? { kind: 'set', provider, model } : null
  }
  return null
}
