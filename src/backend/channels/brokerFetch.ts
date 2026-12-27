import type { PluginBackendOperationContext } from '@valley/plugin-sdk'
type OwnerApi = PluginBackendOperationContext['api']
import type { PluginFetchRequest } from '@valley/plugin-sdk/pluginNetwork'
import { backendApi } from '../runtime'
import { errorWithoutToken, networkError } from './outcome'

/** How long a request may take that nobody waits for, such as a typing sign: a silent provider must not collect them. */
export const UNATTENDED_MS = 30_000

interface BrokerRequest extends Omit<RequestInit, 'headers'> {
  headers?: Record<string, string>
  credential?: PluginFetchRequest['credential']
  timeoutMs?: number
}

function base64(bytes: Uint8Array): string {
  let value = ''
  for (let offset = 0; offset < bytes.length; offset += 32_768) value += String.fromCharCode(...bytes.subarray(offset, offset + 32_768))
  return btoa(value)
}

function decode(value: string): Uint8Array<ArrayBuffer> {
  return Uint8Array.from(atob(value), (character) => character.charCodeAt(0))
}

/**
 * Sends a request and hands its answer to `read`, and to nobody else. Valley gives a plugin 16 requests at once and counts
 * an answer until it is read to its end or closed, so it is closed here once `read` is done, whatever `read` made of it.
 */
export async function brokerFetch<T>(url: string, input: BrokerRequest, read: (response: Response) => Promise<T>, api: OwnerApi = backendApi()): Promise<T> {
  const network = api.network
  const requestId = crypto.randomUUID()
  const signal = input.signal
  signal?.throwIfAborted()
  const encoded = new Request(url, { method: input.method ?? 'GET', headers: input.headers, body: input.body })
  const request: PluginFetchRequest & { requestId: string } = {
    url, requestId, method: encoded.method as PluginFetchRequest['method'],
    headers: Object.fromEntries(encoded.headers), credential: input.credential,
    timeoutMs: input.timeoutMs ?? 900_000,
    ...(input.body === undefined || input.body === null ? {} : { bodyBase64: base64(new Uint8Array(await encoded.arrayBuffer())) })
  }
  let ended = false
  const cancel = (): Promise<void> => network.cancel(requestId).then(() => undefined, () => undefined)
  const abort = (): void => { void cancel() }
  signal?.throwIfAborted()
  signal?.addEventListener('abort', abort, { once: true })
  try {
    const answer = await network.fetchStream(request).catch(error => { throw networkError(error) })
    signal?.throwIfAborted()
    const body = [204, 205, 304].includes(answer.status) ? null : new ReadableStream<Uint8Array>({
      async pull(controller) {
        try {
          signal?.throwIfAborted()
          const chunk = await network.readStream(answer.streamId, { maxBytes: 64 * 1024 })
          if (chunk.done) ended = true
          signal?.throwIfAborted()
          if (chunk.bodyBase64) controller.enqueue(decode(chunk.bodyBase64))
          if (chunk.done) controller.close()
        } catch (error) { controller.error(errorWithoutToken(error)) }
      },
      cancel
    })
    return await read(new Response(body, { status: answer.status, headers: answer.headers }))
  } finally {
    signal?.removeEventListener('abort', abort)
    // Always its own cancel: the one of an abort may have come before the host knew of the request, and then ended nothing.
    if (!ended) await cancel()
  }
}
