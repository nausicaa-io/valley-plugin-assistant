import type { ChannelRecord, ChannelStore } from '../persistence/channelStore'

interface PositionRecord extends ChannelRecord { bot: string; offset: number; at: number }

/** Where a connection stopped reading Telegram. It counts only for the bot it was read from: another bot numbers its updates differently. */
export interface TelegramPosition {
  load(bot: string): Promise<{ offset: number; at: number } | undefined>
  save(bot: string, offset: number): Promise<void>
}

export function telegramPosition(channels: ChannelStore, channelId: string): TelegramPosition {
  return {
    async load(bot) {
      const record = await channels.get<PositionRecord>(channelId, 'position', 'telegram')
      return record?.bot === bot ? { offset: record.offset, at: record.at } : undefined
    },
    save: (bot, offset) => channels.put<PositionRecord>(channelId, 'position', { id: 'telegram', bot, offset, at: Date.now() })
  }
}
