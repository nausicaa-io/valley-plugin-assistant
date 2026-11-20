import { describe, expect, it } from 'vitest'
import { minimumWindow, panWindow, revealWindow, zoomWindow } from '../src/trajectory/timeline'

const full = { start: 0, end: 100 }

describe('overview zoom', () => {
  it('keeps the step under the pointer in place while zooming in and out', () => {
    const inward = zoomWindow(full, full, 0.25, 0.5, 8)!
    expect(inward).toEqual({ start: 12.5, end: 62.5 })
    const under = (window: { start: number; end: number }, anchor: number) => window.start + anchor * (window.end - window.start)
    expect(under(inward, 0.25)).toBe(under(full, 0.25))
    const outward = zoomWindow(inward, full, 0.25, 1.5, 8)!
    expect(under(outward, 0.25)).toBeCloseTo(under(inward, 0.25), 9)
  })
  it('clamps to the timeline, stops at the narrowest window and returns null once everything fits', () => {
    expect(zoomWindow(full, full, 0, 0.5, 8)).toEqual({ start: 0, end: 50 })
    expect(zoomWindow(full, full, 1, 0.5, 8)).toEqual({ start: 50, end: 100 })
    expect(zoomWindow({ start: 40, end: 50 }, full, 0.5, 0.1, 8)).toEqual({ start: 41, end: 49 })
    expect(zoomWindow({ start: 40, end: 60 }, full, 0.5, 10, 8)).toBeNull()
    expect(zoomWindow({ start: 90, end: 100 }, full, 2, 0.5, 8)).toEqual({ start: 92, end: 100 })
    expect(minimumWindow(full, 'sequence')).toBe(8)
    expect(minimumWindow({ start: 0, end: 5 }, 'sequence')).toBe(5)
    expect(minimumWindow(full, 'duration')).toBe(20)
  })
  it('pans within the timeline and reveals a step outside the window', () => {
    expect(panWindow({ start: 10, end: 30 }, full, 15)).toEqual({ start: 25, end: 45 })
    expect(panWindow({ start: 10, end: 30 }, full, -50)).toEqual({ start: 0, end: 20 })
    expect(panWindow({ start: 10, end: 30 }, full, 500)).toEqual({ start: 80, end: 100 })
    expect(revealWindow({ start: 10, end: 30 }, full, { start: 40, end: 41 })).toEqual({ start: 21, end: 41 })
    expect(revealWindow({ start: 10, end: 30 }, full, { start: 2, end: 3 })).toEqual({ start: 2, end: 22 })
    const inside = { start: 10, end: 30 }
    expect(revealWindow(inside, full, { start: 12, end: 13 })).toBe(inside)
  })
})
