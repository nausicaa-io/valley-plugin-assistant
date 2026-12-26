import { id } from '../manifest.json'

export const PLUGIN_ID: string = id
/** The plugin's data folder inside `.valley`, as a storage grant names it. */
export const DATA_AREA = `plugins/data/${PLUGIN_ID}`
/** The same folder as a path in the realm, without a trailing slash. */
export const ASSISTANT_DATA = `.valley/${DATA_AREA}`

/** Up to 2.2.0 the id was `assistant`. The move to the present id renames the folder; a text the move did not reach still names it so. */
const FORMER_DATA = '.valley/plugins/data/assistant/'
/** A path under the former data folder, as it is in the present one. Every other path stays as it is. */
export const presentPath = (path: string): string => path.startsWith(FORMER_DATA) ? `${ASSISTANT_DATA}/${path.slice(FORMER_DATA.length)}` : path
