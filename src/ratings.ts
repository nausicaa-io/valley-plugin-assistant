import { api, React } from './runtime'

export type MessageRating = 'up' | 'down'
export type MessageRatings = Record<string, MessageRating>

const RATINGS_CHANGED_EVENT = 'ratings.changed'

/** The user's thumbs up/down per assistant message of one conversation, kept beside the chat and never sent to a model. */
export function useMessageRatings(conversationId: string | undefined): { ratings: MessageRatings; rate(messageId: string, rating: MessageRating | null): void } {
  const [state, setState] = React.useState<{ conversationId?: string; ratings: MessageRatings }>({ conversationId, ratings: {} })
  React.useEffect(() => {
    let current = true, changed = false
    setState({ conversationId, ratings: {} })
    if (!conversationId) return
    const off = api.backend.on(RATINGS_CHANGED_EVENT, value => {
      const message = value as { conversationId?: string; ratings?: MessageRatings } | null
      if (!current || message?.conversationId !== conversationId || !message.ratings) return
      changed = true
      setState({ conversationId, ratings: message.ratings })
    })
    void api.backend.call<MessageRatings>('ratings.read', { conversationId }).then(ratings => { if (current && !changed) setState({ conversationId, ratings }) }).catch(() => {})
    return () => { current = false; off() }
  }, [conversationId])
  const rate = React.useCallback((messageId: string, rating: MessageRating | null): void => {
    if (!conversationId) return
    let previous: MessageRatings = {}
    setState(current => {
      previous = current.ratings
      const ratings = { ...current.ratings }
      if (rating) ratings[messageId] = rating
      else delete ratings[messageId]
      return { conversationId, ratings }
    })
    void api.backend.call<MessageRatings>('ratings.set', { conversationId, messageId, rating })
      .then(ratings => setState(current => current.conversationId === conversationId ? { conversationId, ratings } : current))
      .catch(() => setState(current => current.conversationId === conversationId ? { conversationId, ratings: previous } : current))
  }, [conversationId])
  return { ratings: state.conversationId === conversationId ? state.ratings : {}, rate }
}
