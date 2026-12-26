import { readdirSync, readFileSync as readStyleFile } from 'node:fs'
import { join as joinStylePath } from 'node:path'
import { DEFAULT_PALETTE } from '@valley/plugin-sdk/palette'
import type { ValleyPluginManifest } from '@valley/plugin-sdk/types'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { METADATA_PANEL_SEGMENT_V1, PLUGIN_SURFACE_V1, SEARCH_RESULT_ACTION_V1 } from '@valley/plugin-sdk'
import { createMockValleyApi } from '@valley/plugin-testkit'
import * as plugin from '../src/index'
import manifest from '../manifest.json'
import config from '../config.json'
import { injectStyles } from '../src/styles'

const declared = { ...manifest, ...config } as unknown as ValleyPluginManifest

afterEach(() => { document.head.querySelectorAll('style[id]').forEach((style) => style.remove()); delete document.documentElement.dataset.theme })

describe('package host contracts', () => {
  it('registers nothing Valley reads from the declarations and provides a surface for every slot', async () => {
    const mock = createMockValleyApi({ manifest: declared })
    const registered = vi.spyOn(mock.api.commands, 'register')
    const dispose = plugin.register(mock.api)
    try {
      await Promise.resolve()
      expect(registered).not.toHaveBeenCalled()
      expect(mock.api.registerView).not.toHaveBeenCalled()
      expect(mock.api.interop.extensions.providers(METADATA_PANEL_SEGMENT_V1)).toEqual([])
      expect(mock.api.interop.extensions.providers(SEARCH_RESULT_ACTION_V1)).toEqual([])
      expect(config.provides).toEqual([expect.objectContaining({ id: PLUGIN_SURFACE_V1.id, kind: 'extension' })])
      const surfaces = mock.api.interop.extensions.providers(PLUGIN_SURFACE_V1).map(({ extension }) => extension.surface)
      for (const surface of Object.keys(config.uiSlots)) expect(surfaces, surface).toContain(surface)
      const edit = config.ui.propertiesSegments.flatMap(segment => 'editCommand' in segment && segment.editCommand ? [segment.editCommand] : [])
      expect(edit).toEqual(['update-properties'])
      expect(config.ui.commands.find(command => command.id === edit[0])).toMatchObject({ sideEffect: 'write' })
      expect(config.searchSources[0]).toMatchObject({ dataset: 'chat_search', fields: ['title', 'content'], cardKind: config.ui.searchCards[0].cardKind })
    } finally { await dispose() }
  })
  it('owns and disposes its stylesheet in every theme', () => {
    for (const theme of ['dark', 'light']) {
      document.documentElement.dataset.theme = theme
      for (let pass = 0; pass < 2; pass++) {
        const dispose = injectStyles()
        expect(document.querySelectorAll('#assistant-plugin-styles')).toHaveLength(1)
        dispose()
        expect(document.querySelectorAll('#assistant-plugin-styles')).toHaveLength(0)
      }
    }
  })
  it('uses shared visual-role tokens without a feature-specific palette', () => {
    const dispose = injectStyles()
    try {
      const css = document.getElementById('assistant-plugin-styles')!.textContent!
      expect(css).not.toMatch(/--(?:chat|assistant|ai)-/)
      expect(css).not.toContain('light-dark(')
      expect(css).toContain('var(--surface-color-alt)')
      expect(css).toContain('var(--input-elevated-bg)')
      expect(css).toContain('var(--input-elevated-shadow)')
    } finally { dispose() }
  })
})

function styleSources(root: string): string[] {
  return readdirSync(root, { withFileTypes: true }).flatMap((entry) => {
    if (entry.isSymbolicLink() || /claude/i.test(entry.name) || ['tests', '__tests__', 'node_modules'].includes(entry.name)) return []
    const file = joinStylePath(root, entry.name)
    return entry.isDirectory() ? styleSources(file) : /\.(?:css|ts|tsx)$/.test(entry.name) ? [file] : []
  })
}

it('keeps package styles tokenized, scalable, and consistent with SDK drop markers', () => {
  const hexes = new Set(DEFAULT_PALETTE.flatMap((color) => [color.light, color.dark]))
  hexes.delete('#3b82f6')
  const fixedGlyph = new RegExp('assistant-perm-chevrons')
  const retired = /var\(--(?:pink-color|danger-color|red-color|red|monospace-font|font-monospace|font-mono|code-font|ui-font|tint-blue-(?:bg|text))\b|--(?:pink-color|danger-color|red-color|red|monospace-font|font-monospace|font-mono|code-font|ui-font|tint-blue-(?:bg|text))\s*:/
  for (const file of styleSources(joinStylePath(process.cwd(), 'src'))) {
    const source = readStyleFile(file, 'utf8')
    expect(source, file).not.toMatch(retired)
    for (const hex of hexes) expect(source.toLowerCase(), file).not.toContain(hex)
    for (const [, selector, body] of source.matchAll(/([^{}]*)\{([^{}]*)\}/g)) {
      if (/\.drop-(?:before|after)\b|\[data-drop-position|is-drop-target/.test(selector) && /\bheight:/.test(body)) expect(body, `${file}: ${selector}`).toContain('var(--drop-indicator-fill)')
      if (/(?<![-\w])font-size:\s*[0-9.]+px/.test(body)) expect(selector, file).toMatch(fixedGlyph)
    }
  }
})
