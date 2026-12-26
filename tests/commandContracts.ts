import Ajv from 'ajv'
import config from '../config.json'

interface DeclaredCommand { id: string; sideEffect: string; run: { kind: string; handler?: string; route?: string }; input?: { schema: Record<string, unknown> }; outputSchema?: Record<string, unknown> }
export const declaredCommands = config.ui.commands as unknown as DeclaredCommand[]
const compile = (schema: Record<string, unknown>) => new Ajv({ strict: false, strictSchema: true, allowUnionTypes: true, ownProperties: true, validateFormats: false }).compile({ ...schema, definitions: config.definitions })

/** The declared commands that run in the backend, with their schemas compiled the way Valley reads them. */
export const commandContracts = declaredCommands.filter(command => command.run.kind === 'backend').map(command => {
  if (!command.outputSchema) throw new Error(`Command ${command.id} must declare an output schema`)
  return { command, input: compile(command.input?.schema ?? { type: 'object', additionalProperties: false }), output: compile(command.outputSchema) }
})

/** Checks what a command's handler answered against its declared output, and gives the answer back. */
export function assertCommandOutput<T>(id: string, value: T): T {
  const contract = commandContracts.find(entry => entry.command.id === id)
  if (!contract) throw new Error(`No command ${id} is declared`)
  if (!contract.output(JSON.parse(JSON.stringify(value ?? null)))) throw new Error(`Invalid ${id} output: ${JSON.stringify(contract.output.errors)}`)
  return value
}
