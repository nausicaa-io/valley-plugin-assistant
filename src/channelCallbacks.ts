import type { AiProviderId, AiProviderStatus } from './types'
import { capitalize } from '@valley/plugin-sdk/normalize'
import { uiText } from './localization'

/**
 * The callback-data protocols of channel buttons (approvals, the `/model` picker). Typed commands are parsed and resolved by
 * the one command registry, `src/commands/registry.ts`.
 */

// ── Inline approval callback protocol (Telegram, C9) ─────────────────────────
// callback_data is hard-capped at 64 bytes, so it carries only `<action>:<id>`;
// the request is looked up server-side (the store's pending map). The short
// action codes + a ~13-char requestId stay well under the limit.

/** The tappable choices on a channel approval prompt. */
export type ChannelApprovalAction =
  | 'allow' //   allow once
  | 'skip' //    skip this once
  | 'aallow' //  always allow here (remember allow)
  | 'aask' //    always ask here (remember confirm)
  | 'block' //   block here (remember deny)

const APPROVAL_ACTIONS: readonly ChannelApprovalAction[] = ['allow', 'skip', 'aallow', 'aask', 'block']

/** Parse an inline-button `callback_data` ("allow:r123") into its action + requestId. */
export function parseCallbackData(data: string): { action: ChannelApprovalAction; requestId: string } | null {
  const idx = data.indexOf(':')
  if (idx === -1) return null
  const action = data.slice(0, idx) as ChannelApprovalAction
  const requestId = data.slice(idx + 1)
  if (!requestId || !APPROVAL_ACTIONS.includes(action)) return null
  return { action, requestId }
}

/** The approval buttons for one request; "Always allow" only when remembering is allowed. */
export function approvalButtons(requestId: string, canRemember: boolean, text = uiText): { label: string; value: string }[] {
  const buttons = [
    { label: `✅ ${text('auto.c551e6cf17a5')}`, value: `allow:${requestId}` },
    { label: `✋ ${text('auto.3da474537ac3')}`, value: `skip:${requestId}` }
  ]
  if (canRemember) buttons.push({ label: `♾️ ${text('auto.611a1cce4ffe')}`, value: `aallow:${requestId}` })
  buttons.push({ label: `🔔 ${text('auto.065b047a8bc3')}`, value: `aask:${requestId}` })
  buttons.push({ label: `⛔ ${text('auto.08991ac33209')}`, value: `block:${requestId}` })
  return buttons
}

// ── /model inline-keyboard picker (Telegram, deepseek/kimi/ollama only) ─────
// Two-step picker so each keyboard stays short: a provider tap (`mdlp:`) sends
// back that provider's model buttons (`mdls:`). Distinct prefixes from the
// approval protocol above (`allow`/`skip`/…) so `parseCallbackData` safely
// returns null for these and the two protocols never collide.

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

/** Parse a `mdlp:`/`mdls:` callback_data value; null for anything else (incl. approval taps). */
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
