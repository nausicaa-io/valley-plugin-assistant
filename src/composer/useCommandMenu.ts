import { React, api } from '../runtime'
import type { SkillEntry } from '../commands/registry'
import type { CustomCommand } from '../types'

export interface CommandMenuData { skills: SkillEntry[]; custom: CustomCommand[]; loaded: boolean }
const EMPTY: CommandMenuData = { skills: [], custom: [], loaded: false }

/**
 * The skills and custom commands of the slash menu. The skills follow the chat's model (web access) and project, so the
 * list is read from the backend for that pair, once the composer text starts with `/`, and again when a skill, a custom
 * command note or the settings change.
 */
export function useCommandMenu(active: boolean, projectId: string | undefined, model: { provider: string; model: string; connectionId?: string } | null | undefined): CommandMenuData {
  const key = JSON.stringify([projectId ?? null, model ? [model.connectionId ?? model.provider, model.model] : null])
  const [data, setData] = React.useState<{ key: string; value: CommandMenuData }>()
  const wanted = React.useRef({ projectId, model })
  wanted.current = { projectId, model }
  React.useEffect(() => {
    if (!active) return
    let live = true
    const load = (): void => {
      void api.backend.call<{ skills: SkillEntry[]; custom: CustomCommand[] }>('commands.menu', { ...(wanted.current.projectId ? { projectId: wanted.current.projectId } : {}), model: wanted.current.model ?? null })
        .then(value => { if (live) setData({ key, value: { ...value, loaded: true } }) }).catch(() => undefined)
    }
    if (data?.key !== key) load()
    // Valley names the file inside the plugin's own data folder.
    const offs = [api.backend.on('configuration.changed', load), api.data.files.onChanged(path => { if (/^(skills|commands)\//.test(path)) load() })]
    return () => { live = false; for (const off of offs) off() }
  }, [active, key])
  return data?.key === key ? data.value : data ? { ...data.value, loaded: false } : EMPTY
}
