import path from 'path-browserify'
import { CONFIG_DIR } from './constants'

export function assistantDir(realmRoot: string): string {
  return path.join(realmRoot, CONFIG_DIR, 'plugins', 'data', 'assistant')
}

export function chorusDir(realmRoot: string): string {
  return assistantDir(realmRoot)
}

export function personalitiesDir(realmRoot: string): string {
  return path.join(chorusDir(realmRoot), 'personalities')
}

const SAFE_NAME = /^[A-Za-z0-9][A-Za-z0-9._ -]*$/

export function isSafeName(name: string): boolean {
  return SAFE_NAME.test(name) && !name.includes('..')
}
