import { React, api } from '../runtime'
import type { FenceEntry } from '../backend/fences'

/** The last list this UI session sent, so remounting the chat sends nothing new. */
let sent: string | undefined

/**
 * The code-block fences of the installed plugins, as the plugins registered them (`api.markdown.listCodeBlocks()`), reported to the backend (`cache/fences.json`) so every turn, Telegram and WhatsApp included,
 * tells the model what it can draw. Read when a chat view mounts and again whenever the code blocks change.
 */
export async function reportFences(): Promise<void> {
  const markdown = api.markdown as Partial<typeof api.markdown> | undefined
  if (typeof markdown?.listCodeBlocks !== 'function') return
  const blocks = await markdown.listCodeBlocks()
  // Kept within what the backend accepts (`fenceUpdate`): longer examples and extra entries are left out, never cut.
  const entries: FenceEntry[] = blocks.filter(block => block.kind === 'renderer').slice(0, 96).map(block => ({
    language: block.language, aliases: block.aliases.slice(0, 16), pluginId: block.owner.kind === 'plugin' ? block.owner.pluginId : null,
    // The backend names the owning plugin from the installed plugins (`api.plugins.list()`).
    pluginName: block.owner.kind === 'plugin' ? '' : 'Valley',
    enabled: block.enabled, active: block.active,
    examples: block.examples.filter(example => example.code.length <= 20000).slice(0, 8).map(example => ({ label: example.label.slice(0, 200), code: example.code, ...(example.meta ? { meta: example.meta.slice(0, 500) } : {}) }))
  }))
  const text = JSON.stringify(entries)
  if (text === sent) return
  await api.backend.call('fences.update', { entries })
  sent = text
}

export function useFenceSync(): void {
  React.useEffect(() => {
    const markdown = api.markdown as Partial<typeof api.markdown> | undefined
    void reportFences().catch(() => undefined)
    const off = typeof markdown?.onCodeBlocksChanged === 'function' ? markdown.onCodeBlocksChanged(() => { void reportFences().catch(() => undefined) }) : undefined
    return () => off?.()
  }, [])
}
