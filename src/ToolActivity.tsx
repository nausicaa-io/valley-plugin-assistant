import type { ProjectActivity } from '@valley/plugin-sdk/pluginExecution'
import { api, React } from './runtime'
import { uiText } from './localization'
export function formatWorkDuration(milliseconds: number): string {
  const seconds = Math.max(0, Math.floor(milliseconds / 1000))
  const hours = Math.floor(seconds / 3600)
  const minutes = Math.floor(seconds % 3600 / 60)
  const remainder = seconds % 60
  return [hours ? uiText('assistant.activity.hours', { count: hours }) : '', minutes || hours ? uiText('assistant.activity.minutes', { count: minutes }) : '', uiText('assistant.activity.seconds', { count: remainder })].filter(Boolean).join(' ')
}

export interface ActivityStep extends ProjectActivity { startedAt: number }
const key = (event: ProjectActivity) => `${event.runId}:${event.callId}`
export function useToolActivity(chatId?: string): { steps: ActivityStep[]; error: string } {
  const [activity, setActivity] = React.useState<{ chatId?: string; steps: ActivityStep[]; error: string }>({ chatId, steps: [], error: '' })
  React.useEffect(() => {
    let current = true, loading = true
    const rows = new Map<string, ActivityStep>(), buffered: ProjectActivity[] = []
    const add = (event: ProjectActivity) => { const previous = rows.get(key(event)); rows.set(key(event), { ...previous, ...event, startedAt: previous?.startedAt ?? event.timestamp }) }
    const publish = (error = '') => setActivity({ chatId, steps: [...rows.values()], error })
    publish()
    const off = api.backend.on('activity', value => {
      const message = value as { chatId: string; event: ProjectActivity }
      if (!current || message.chatId !== chatId) return
      if (loading) buffered.push(message.event)
      else { add(message.event); publish() }
    })
    if (chatId) void (async () => {
      let offset = 0
      for (;;) {
        const page = await api.backend.call<{ events: ProjectActivity[]; nextOffset: number; done: boolean }>('activity.request', { method: 'list', payload: { chatId, offset } })
        if (!current) return
        for (const event of page.events) add(event)
        if (page.done) break
        if (page.nextOffset <= offset) throw new Error('Activity loading stalled')
        offset = page.nextOffset
      }
      for (const event of buffered) add(event)
      loading = false
      publish()
    })().catch(error => { if (current) { loading = false; for (const event of buffered) add(event); publish(String(error)) } })
    return () => { current = false; off() }
  }, [chatId])
  return activity.chatId === chatId ? { steps: activity.steps, error: activity.error } : { steps: [], error: '' }
}
