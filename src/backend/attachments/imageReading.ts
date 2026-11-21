import type { PluginBackendOperationContext } from '@valley/plugin-sdk'
import { route, resolveRouting } from '../../router'
import { effectiveSettings } from '../configuration/settings'
import { readConfig } from '../store'
import { backendApi, REALM_ROOT } from '../runtime'
import { connectionSeesImages } from './visualPipeline'

type OwnerApi = PluginBackendOperationContext['api']

/** What Settings → Chat → Attachments needs for "Read images with": whether the field matters and its choices. */
export interface ImageReading {
  /** The default model of new chats cannot see images, or a reader is saved: the field is shown. */
  needed: boolean
  defaultSeesImages: boolean
  value: string
  /** The configured connections whose models accept images, as `<connection id>:<model>` with the model's name. */
  choices: Array<{ value: string; label: string }>
}

export async function imageReading(api: OwnerApi = backendApi()): Promise<ImageReading> {
  const [config, settings] = await Promise.all([readConfig(REALM_ROOT, api), effectiveSettings(REALM_ROOT, api)])
  const connections = config.connections.filter(connection => connection.configured)
  const separator = settings.defaultModel.indexOf(':')
  const chosen = separator > 0 ? connections.find(connection => connection.id === settings.defaultModel.slice(0, separator)) : undefined
  let model: { provider: string; connectionId?: string } | undefined = chosen ? { provider: chosen.provider, connectionId: chosen.id } : undefined
  if (!model) try { model = route({ text: '', connections: config.connections, configured: config.providers.filter(value => value.configured).map(value => value.provider) }, resolveRouting(config.routing, {})) } catch { model = undefined }
  const defaultSeesImages = Boolean(model && connectionSeesImages(config.connections, model))
  const choices = connections.filter(connection => connection.providerCapabilities.includes('vision-image')).flatMap(connection => connection.models.map(item => ({ value: `${connection.id}:${item.id}`, label: item.label || item.id })))
  // A duplicate model name across connections carries its connection.
  for (const choice of choices) if (choices.filter(other => other.label === choice.label).length > 1) choice.label = `${choice.label} · ${choice.value.slice(0, choice.value.indexOf(':'))}`
  return { needed: !defaultSeesImages || Boolean(settings.imageReader), defaultSeesImages, value: settings.imageReader, choices }
}
