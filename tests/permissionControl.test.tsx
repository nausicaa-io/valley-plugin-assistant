import * as React from 'react'
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { createMockValleyApi } from './mock'
import { initRuntime } from '../src/runtime'

// The plugin's components read React + api off the shared runtime module (set in
// `register()` at runtime); seed it with the mock's real React before any render.
const mock = createMockValleyApi()
beforeAll(() => initRuntime(mock.api))

// Imported after initRuntime so the module's `runtime.React` is already assigned.
import { PermissionControl, menuAboveTarget, modelMenuItems } from '../src/Page'

afterEach(cleanup)

describe('PermissionControl', () => {
  it('uses the compact host-owned access widget without supplying policy or a selected mode', () => {
    const host = mock.accessControl, onChanged = vi.fn()
    render(<PermissionControl onChanged={onChanged} />)
    expect(host).toHaveBeenCalled()
    expect(Object.keys(host.mock.calls.at(-1)![0]).sort()).toEqual(['disabled', 'iconOnly', 'onChange', 'variant'])
    expect(host.mock.calls.at(-1)![0]).toMatchObject({ variant: 'compact' })
    fireEvent.click(screen.getByRole('button', { name: 'Host access control' }))
    expect(onChanged).toHaveBeenCalledOnce()
    expect(mock.driverCalls.some(call => call.method === 'saveGuard')).toBe(false)
    host.mockClear()
  })
  it('collapses to the icon on a narrow page, observed through the document that renders it', () => {
    const frame = document.createElement('iframe')
    document.body.append(frame)
    const view = frame.contentWindow! as Window & typeof globalThis
    let width = 400, notify = (): void => {}
    const callbacks: (() => void)[] = []
    notify = () => callbacks.forEach(callback => callback())
    view.ResizeObserver = class { constructor(callback: () => void) { callbacks.push(callback) } observe(): void {} unobserve(): void {} disconnect(): void {} } as unknown as typeof ResizeObserver
    const page = view.document.createElement('div')
    page.className = 'assistant-page'
    page.getBoundingClientRect = () => ({ width }) as DOMRect
    view.document.body.append(page)
    const container = view.document.createElement('div')
    page.append(container)
    const host = mock.accessControl
    host.mockClear()
    const { unmount } = render(<PermissionControl onChanged={vi.fn()} />, { container })
    const wrapper = container.querySelector('.assistant-perm')!
    expect(host.mock.calls.at(-1)![0].iconOnly).toBe(true)
    expect(wrapper.classList.contains('is-icon-only')).toBe(true)
    width = 700
    act(() => notify())
    expect(host.mock.calls.at(-1)![0].iconOnly).toBe(false)
    expect(container.querySelector('.assistant-perm')).toBe(wrapper)
    expect(wrapper.classList.contains('is-icon-only')).toBe(false)
    ;(wrapper as HTMLElement).getBoundingClientRect = () => ({ left: 120, width: 140 }) as DOMRect
    act(() => notify())
    expect((wrapper as HTMLElement).style.getPropertyValue('--assistant-perm-left')).toBe('120')
    unmount()
    frame.remove()
  })
  it('passes disabled state through to the host control', () => {
    render(<PermissionControl disabled onChanged={vi.fn()} />)
    expect(screen.getByRole('button', { name: 'Host access control' })).toBeDisabled()
  })
})

const options = [
  { value: 'auto', label: 'Auto' },
  { value: 'forest:fern', label: 'Fern' },
  { value: 'forest:moss', label: 'Moss' }
]

it('lists the models with the current one checked, then an effort submenu of the supported levels', () => {
  const onModel = vi.fn(), onEffort = vi.fn()
  const items = modelMenuItems({ options, value: 'forest:fern', efforts: ['low', 'high', 'max'], effort: 'high', onModel, onEffort })
  expect(items.map(item => item.type === 'separator' ? '—' : item.label)).toEqual(['Auto', 'Fern', 'Moss', '—', 'Reasoning effort'])
  expect(items.filter(item => item.checked).map(item => item.label)).toEqual(['Fern'])
  expect(items.slice(0, 3).every(item => item.type === 'radio' && item.id)).toBe(true)
  items[2].onSelect!({ newTab: false })
  expect(onModel).toHaveBeenCalledWith('forest:moss')
  const effort = items[4]
  expect(items.some(item => item.description)).toBe(false)
  expect(effort.submenu!.map(item => [item.label, Boolean(item.checked)])).toEqual([['Default', false], ['Low', false], ['High', true], ['Max', false]])
  effort.submenu![3].onSelect!({ newTab: false })
  expect(onEffort).toHaveBeenLastCalledWith('max')
  effort.submenu![0].onSelect!({ newTab: false })
  expect(onEffort).toHaveBeenLastCalledWith(undefined)
})

it('omits the effort entry when the model supports no levels and checks Default when none is chosen', () => {
  const none = modelMenuItems({ options, value: 'auto', efforts: [], onModel: vi.fn(), onEffort: vi.fn() })
  expect(none.some(item => item.id === 'effort' || item.type === 'separator')).toBe(false)
  const unset = modelMenuItems({ options, value: 'auto', efforts: ['low', 'high'], onModel: vi.fn(), onEffort: vi.fn() })
  expect(unset.find(item => item.id === 'effort')!.submenu!.filter(item => item.checked).map(item => item.label)).toEqual(['Default'])
})

it('moves the less common models of a long list into a More models submenu while keeping the current one inline', () => {
  const many = [options[0], ...Array.from({ length: 10 }, (_, index) => ({ value: `forest:m${index}`, label: `Model ${index}` }))]
  const items = modelMenuItems({ options: many, value: 'forest:m9', efforts: [], onModel: vi.fn(), onEffort: vi.fn() })
  const inline = items.filter(item => item.type === 'radio').map(item => item.label)
  expect(inline).toEqual(['Auto', 'Model 0', 'Model 1', 'Model 2', 'Model 3', 'Model 4', 'Model 9'])
  const more = items.at(-1)!
  expect(more.label).toBe('More models')
  expect(more.submenu!.map(item => item.label)).toEqual(['Model 5', 'Model 6', 'Model 7', 'Model 8'])
  const short = modelMenuItems({ options: many.slice(0, 7), value: 'auto', efforts: [], onModel: vi.fn(), onEffort: vi.fn() })
  expect(short.some(item => item.id === 'more-models')).toBe(false)
})

it('places the model menu above the label, right edge on the label, from its rows and widest label', () => {
  const items = modelMenuItems({ options, value: 'auto', efforts: ['low', 'high'], onModel: vi.fn(), onEffort: vi.fn() })
  const width = (text: string) => text.length * 7
  expect(menuAboveTarget(items, { top: 600, right: 700 }, width)).toEqual({ x: 700 - (10 + 40 + 16 * 7 + 22), y: 600 - 6 - (10 + 4 * 28 + 9) })
  const long = modelMenuItems({ options: [...options, { value: 'forest:long', label: 'Forest canopy large reasoning model' }], value: 'auto', efforts: [], onModel: vi.fn(), onEffort: vi.fn() })
  expect(menuAboveTarget(long, { top: 600, right: 700 }, width)!.x).toBe(700 - (10 + 40 + 35 * 7))
  expect(menuAboveTarget(items, { top: 100, right: 700 }, width)).toBeUndefined()
})
