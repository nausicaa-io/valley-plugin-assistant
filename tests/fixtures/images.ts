// Synthetic PNG images written in the test (zlib from Node): screenshots, photos (noise), transparent pictures.
import { deflateSync } from 'node:zlib'
import { crc32 } from './officeDocuments'

const chunk = (type: string, data: Uint8Array) => {
  const out = new Uint8Array(12 + data.length), view = new DataView(out.buffer)
  view.setUint32(0, data.length)
  out.set(new TextEncoder().encode(type), 4); out.set(data, 8)
  view.setUint32(8 + data.length, crc32(out.subarray(4, 8 + data.length)))
  return out
}

/** A PNG of `width`×`height`; `pixel(x, y)` gives [r, g, b] or [r, g, b, a] (then the PNG has an alpha channel). */
export function png(width: number, height: number, pixel: (x: number, y: number) => number[], alpha = false): Uint8Array {
  const channels = alpha ? 4 : 3, row = 1 + width * channels, raw = new Uint8Array(row * height)
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
    const value = pixel(x, y), at = y * row + 1 + x * channels
    for (let c = 0; c < channels; c++) raw[at + c] = value[c] ?? 255
  }
  const header = new Uint8Array(13), view = new DataView(header.buffer)
  view.setUint32(0, width); view.setUint32(4, height); header[8] = 8; header[9] = alpha ? 6 : 2
  const parts = [new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', header), chunk('IDAT', new Uint8Array(deflateSync(raw, { level: 1 }))), chunk('IEND', new Uint8Array())]
  const out = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0))
  let at = 0
  for (const part of parts) { out.set(part, at); at += part.length }
  return out
}

/** A UI-like screenshot: flat panels, lines of "text", a few colours. */
export const screenshot = (width = 2880, height = 1800) => png(width, height, (x, y) => (y % 40 < 2 || x % 300 < 2) ? [40, 40, 48] : (y % 40 > 12 && y % 40 < 20 && x % 300 > 20 && (x * 7 + y) % 11 < 6) ? [30, 30, 30] : x < 480 ? [32, 32, 36] : [250, 250, 252])
/** A photo-like picture: noise that compresses badly as PNG. */
export const photo = (width = 2880, height = 1800) => { let seed = 7; const next = () => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) & 0xff; return png(width, height, (x, y) => [(x + next()) & 0xff, (y + next()) & 0xff, next()]) }
