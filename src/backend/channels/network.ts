import type { PluginBackendOperationContext } from '@valley/plugin-sdk'
type OwnerApi = PluginBackendOperationContext['api']
import { t } from '../runtime'
import path from 'path-browserify'
import type { PluginFetchRequest } from '@valley/plugin-sdk/pluginNetwork'
import { backendApi, REALM_ROOT } from '../runtime'
import { brokerFetch } from './brokerFetch'
import { errorWithoutToken } from './outcome'
import { credentialForEndpoint } from '../secrets'
import { openOwnedAttachment, findAttachment } from '../attachments'

export type ChannelRequest = RequestInit & { timeoutMs?: number }
type Reader<T> = (response: Response) => Promise<T>
/** The whole answer in memory: whoever gets it holds nothing open. */
const whole: Reader<Response> = async response => new Response(response.body ? await response.arrayBuffer() : null, { status: response.status, headers: response.headers })

async function telegram<T>(url: string, input: ChannelRequest, read: Reader<T>, api: OwnerApi): Promise<T> {
  const target = new URL(url)
  const parts = target.pathname.split('/')
  const index = parts.findIndex((part) => /^bot[0-9a-f-]{36}$/.test(part))
  if (index < 0 || target.origin !== 'https://api.telegram.org') throw new Error(t('assistant.backend.invalidEndpoint'))
  const handle = parts[index].slice(3)
  parts[index] = ':token'
  target.pathname = parts.join('/')
  return brokerFetch(target.toString(), { ...input, headers: Object.fromEntries(new Headers(input.headers)), credential: { handle, placement: 'path', name: 'token', prefix: 'bot' } }, read, api)
}
async function whatsapp<T>(url: string, input: ChannelRequest, read: Reader<T>, api: OwnerApi): Promise<T> {
  const headers = new Headers(input.headers)
  const handle = headers.get('authorization')?.replace(/^Bearer /, '')
  if (!handle) throw new Error(t('assistant.backend.missingChannelCredential'))
  headers.delete('authorization')
  return brokerFetch(url, { ...input, headers: Object.fromEntries(headers), credential: { handle: await credentialForEndpoint(handle, url, api), placement: 'header', name: 'Authorization', prefix: 'Bearer ' } }, read, api)
}
export const telegramFetch = (url: string, input: ChannelRequest = {}, api: OwnerApi = backendApi()): Promise<Response> => telegram(url, input, whole, api)
export const whatsappFetch = (url: string, input: ChannelRequest = {}, api: OwnerApi = backendApi()): Promise<Response> => whatsapp(url, input, whole, api)
/** A file is not taken into memory: `read` gets the open answer, which is closed after it. */
export const telegramDownload = <T>(url: string, input: ChannelRequest, read: Reader<T>, api: OwnerApi = backendApi()): Promise<T> => telegram(url, input, read, api)
export const whatsappDownload = <T>(url: string, input: ChannelRequest, read: Reader<T>, api: OwnerApi = backendApi()): Promise<T> => whatsapp(url, input, read, api)
export async function uploadFile(url: string, credential: NonNullable<PluginFetchRequest['credential']>, absolutePath: string, fields: Record<string, string>, field: string, options?: { fileName?: string; mimeType?: string; maxBytes?: number }, api: OwnerApi = backendApi()): Promise<Response> {
  const relative = path.relative(REALM_ROOT, absolutePath)
  if (relative.startsWith('../') || path.isAbsolute(relative)) throw new Error(t('assistant.backend.outsideRealm'))
  const file = await openOwnedAttachment(relative, api) ?? await api.files.openRealm(relative)
  const attachment = await findAttachment(relative, api)
  try {
    if (file.size > (options?.maxBytes ?? 32 * 1024 * 1024)) throw new Error('Attachment exceeds the destination size limit')
    const part = { name: field, handle: file.handle, ...(attachment ? { fileName: attachment.fileName, mimeType: attachment.mime } : {}), ...(options?.fileName ? { fileName: options.fileName } : {}), ...(options?.mimeType ? { mimeType: options.mimeType } : {}) }
    const result = await api.network.fetch({ url, method: 'POST', requestId: crypto.randomUUID(), credential, multipart: { fields, files: [part] } }).catch(error => { throw errorWithoutToken(error) })
    return new Response(Uint8Array.from(atob(result.bodyBase64), (character) => character.charCodeAt(0)), { status: result.status, headers: result.headers })
  } finally { await api.files.release([file.handle]) }
}
