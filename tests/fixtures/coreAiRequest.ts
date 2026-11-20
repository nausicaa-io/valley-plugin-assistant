// Core AI's request schema for `api.ai.complete` / `api.ai.stream`, copied from ValleyApp/Valley
// src/main/modules/ai/service.ts (20 Nov). It is strict: a key it does not name makes core refuse the whole request
// before any provider is reached, so every request the backend sends is checked against it here.
import { z } from 'zod'

const modelRef = z.object({ provider: z.string().min(1).max(64), connectionId: z.string().min(1).max(64).optional(), expectedConnectionRevision: z.string().regex(/^[a-f0-9]{64}$/).optional() })
const toolCall = z.object({ id: z.string().max(256), name: z.string().max(256), arguments: z.record(z.unknown()) }).strict()
const message = z.object({ role: z.enum(['system', 'user', 'assistant', 'tool']), content: z.string().max(4 * 1024 * 1024),
  continuation: z.object({ provider: z.string().min(1).max(64), model: z.string().min(1).max(512), reasoningContent: z.string().max(4 * 1024 * 1024) }).strict().optional(),
  toolCalls: z.array(toolCall).max(64).optional(), toolCallId: z.string().max(256).optional(), name: z.string().max(256).optional(),
  attachments: z.array(z.object({ mime: z.string().max(128), dataBase64: z.string().max(8 * 1024 * 1024) }).strict()).max(32).optional(),
  render: z.literal('quiz-image').optional(), ts: z.number().optional() }).passthrough()
export const coreAiRequest = modelRef.extend({ requestId: z.string().min(1).max(256), model: z.string().min(1).max(512), messages: z.array(message).max(10000),
  tools: z.array(z.object({ name: z.string().max(256), description: z.string().max(32000), parameters: z.record(z.unknown()) }).strict()).max(256).optional(),
  reasoningEffort: z.enum(['low', 'medium', 'high', 'xhigh', 'max']).optional(),
  web: z.boolean().optional(), temperature: z.number().finite().optional(), maxTokens: z.number().int().positive().max(1000000).optional(),
  origin: z.enum(['ui', 'channel', 'harness']).optional(), operation: z.string().max(256).optional(), conversationId: z.string().max(256).optional() }).strict()

/** The issues core would refuse the request with, or an empty list when it accepts it. */
export const coreRefusal = (request: unknown): string[] => { const parsed = coreAiRequest.safeParse(request); return parsed.success ? [] : parsed.error.issues.map(issue => `${issue.path.join('.')}: ${issue.message}`) }
