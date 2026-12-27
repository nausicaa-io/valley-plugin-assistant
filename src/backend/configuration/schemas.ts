import { z } from 'zod'

export const modelSchema = z.object({ provider: z.string().min(1).max(64), model: z.string().min(1).max(512), connectionId: z.string().max(256).optional() }).strict()
const ruleSchema = z.object({ label: z.string().optional(), match: z.array(z.string()).optional(), kind: z.string().optional(), minComplexity: z.number().optional(), provider: z.string(), model: z.string(), connectionId: z.string().optional() }).strict()
export const routingSchema = z.object({ auto: z.boolean(), default: modelSchema, fast: modelSchema.optional(), rules: z.array(ruleSchema).max(100) }).strict()
/** Routing as a note holds it: keys of an older or newer version are not read, and never make the note invalid. */
export const savedRoutingSchema = z.object({ auto: z.boolean(), default: modelSchema.strip(), fast: modelSchema.strip().optional(), rules: z.array(ruleSchema.strip()).max(100) })
export const commandSchema = z.object({ name: z.string().regex(/^[a-z0-9][a-z0-9_-]*$/), description: z.string().optional(), argument: z.string().optional(), prompt: z.string().trim().min(1) }).strict()
export const includesSchema = z.array(z.string().min(1).max(4096)).max(64).default([])
export const conversationSettingsSchema = z.object({
  schemaVersion: z.literal(1).default(1),
  model: modelSchema.nullable().optional(), profileId: z.string().max(256).optional(),
  reasoningEffort: z.enum(['low', 'medium', 'high', 'xhigh', 'max']).optional(),
  commands: z.array(commandSchema).max(100).optional(),
  includes: includesSchema,
}).strict()

/** Keys of a saved note this version does not know (an older or newer version's): never read, kept by every save. */
export const foreignKeys = (schema: z.AnyZodObject, metadata: Record<string, unknown>): Record<string, unknown> => Object.fromEntries(Object.entries(metadata).filter(([key]) => !Object.hasOwn(schema.shape, key)))

/** In `disabledSkills` of the applied settings: every skill is off, because the list of the skills that are cannot be read. No note can hold it. */
export const EVERY_SKILL = '*'

/** A value a schema refused:`key`, or `key.nested` for one value of a group or one entry of a list. */
export interface RefusedValue { path: string; message: string }
/** The values a schema accepts; a value it refuses is left out (and so gets its default) and named in `dropped`. */
export function accepted<S extends z.ZodTypeAny>(schema: S, input: Record<string, unknown>): { value: z.output<S>; dropped: RefusedValue[] } {
  const value = structuredClone(input), dropped: RefusedValue[] = []
  for (;;) {
    const parsed = schema.safeParse(value)
    if (parsed.success) return { value: parsed.data as z.output<S>, dropped }
    const { path: [key, nested], message } = parsed.error.issues[0], inner = key === undefined ? undefined : value[key]
    if (key === undefined || !(key in value)) throw parsed.error
    if (Array.isArray(inner) && typeof nested === 'number' && nested < inner.length) { inner.splice(nested, 1); dropped.push({ path: `${key}.${nested}`, message }) }
    else if (nested !== undefined && inner && typeof inner === 'object' && !Array.isArray(inner) && nested in inner) { delete (inner as Record<string, unknown>)[nested]; dropped.push({ path: `${key}.${nested}`, message }) }
    else { delete value[key]; dropped.push({ path: String(key), message }) }
  }
}
/** What a save writes back: the refused values as `input` has them, since they stay in a note until a change names them. */
export function withRefused(value: Record<string, unknown>, input: Record<string, unknown>, dropped: RefusedValue[]): Record<string, unknown> {
  const next = { ...value }
  for (const [key, nested] of dropped.map(({ path }) => path.split('.'))) {
    const kept = input[key]
    next[key] = nested === undefined || Array.isArray(kept) ? kept : { ...next[key] as object, [nested]: (kept as Record<string, unknown>)[nested] }
  }
  return next
}

