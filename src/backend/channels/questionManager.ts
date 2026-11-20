import { z } from 'zod'
import type { ChatStore } from '../persistence/chatStore'

const inputSchema = z.object({ conversationId: z.string().min(1), connectionId: z.string().min(1), recipientId: z.string().min(1), text: z.string().min(1).max(10000), choices: z.array(z.object({ value: z.string().min(1).max(64), label: z.string().min(1).max(256) }).strict()).max(20).default([]) }).strict()
export interface Question extends z.infer<typeof inputSchema> {
  id: string
  expiresAt: number
  state: 'OPEN' | 'ANSWERED' | 'EXPIRED'
  answer?: string
}

/** A question the model asked with `ask_user`; it is saved in its conversation's history and answered by the next turn. */
export class QuestionManager {
  constructor(private store: ChatStore) {}
  async create(input: z.input<typeof inputSchema>): Promise<Question> {
    const question: Question = { ...inputSchema.parse(input), id: crypto.randomUUID(), expiresAt: Date.now() + 24 * 60 * 60 * 1000, state: 'OPEN' }
    await this.store.append(question.conversationId, [{ type: 'question', question }])
    return question
  }
}
