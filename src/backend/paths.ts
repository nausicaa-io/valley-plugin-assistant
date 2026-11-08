import path from 'path-browserify'
import { CONFIG_DIR } from './constants'

export function assistantDir(realmRoot: string): string {
  return path.join(realmRoot, CONFIG_DIR, 'plugins', 'data', 'assistant')
}

export function rulesDir(realmRoot: string): string {
  return path.join(assistantDir(realmRoot), 'rules')
}

export function runtimeDir(realmRoot: string): string {
  return path.join(assistantDir(realmRoot), 'runtime')
}

export function chorusDir(realmRoot: string): string {
  return assistantDir(realmRoot)
}

export function chorusChatsDir(realmRoot: string): string {
  return path.join(chorusDir(realmRoot), 'chats')
}

export function chorusChannelsDir(realmRoot: string): string {
  return path.join(chorusDir(realmRoot), 'channels')
}

export function personalitiesDir(realmRoot: string): string {
  return path.join(chorusDir(realmRoot), 'personalities')
}

export function personalityDir(realmRoot: string, id: string): string {
  return path.join(personalitiesDir(realmRoot), id)
}

export function chorusCommandsPath(realmRoot: string): string {
  return path.join(chorusDir(realmRoot), 'commands.json')
}

export function chatDir(realmRoot: string, meta: { id: string; source?: string; channelId?: string; chatRef?: string }): string {
  if (meta.source && meta.channelId && meta.chatRef) {
    return path.join(chorusChannelsDir(realmRoot), safeSegment(meta.channelId), safeSegment(meta.id))
  }
  return path.join(chorusChatsDir(realmRoot), safeSegment(meta.id))
}

export function safeSegment(value: string): string {
  return value.replace(/[^A-Za-z0-9._ -]/g, '_').replace(/\.\.+/g, '_') || '_'
}

export function readmePath(realmRoot: string): string {
  return path.join(assistantDir(realmRoot), 'README.md')
}

export const SAFE_NAME = /^[A-Za-z0-9][A-Za-z0-9._ -]*$/

export function isSafeName(name: string): boolean {
  return SAFE_NAME.test(name) && !name.includes('..')
}
