// @vitest-environment node
// A text is asked for by its key. A key put together at run time ("assistant.access." + step + "Title") is found by no search for
// fixed keys, and a missing one is shown as it is. This follows every call back to all the keys it can ask for.
import { readFileSync } from 'node:fs'
import path from 'node:path'
import ts from 'typescript'
import { expect, it } from 'vitest'
import { BUILTIN_COMMANDS } from '../src/commands/registry'
import { defaultMarkdownSettings } from '../src/backend/configuration/settings'

const root = path.resolve(__dirname, '..'), src = path.join(root, 'src') + path.sep
const LANGUAGES = ['en', 'de', 'es', 'fr', 'zh-CN']
const catalogs = LANGUAGES.map(language => JSON.parse(readFileSync(path.join(root, 'locales', `${language}.json`), 'utf8')) as Record<string, string>)
const missing = (keys: Iterable<string>) => [...new Set(keys)].flatMap(key => LANGUAGES.filter((_language, index) => !catalogs[index][key]).map(language => `${language}: ${key}`))

const notes = Object.keys(defaultMarkdownSettings.instructions)
/** What only runs can tell, with every value it can have. A new place of this kind fails the test until it is listed here. */
const OPEN: Record<string, string[]> = {
  // `extra:` notes are named by their file (`isDropIn`); the settings of a project list its one note.
  'src/Settings.tsx `assistant.configuration.note.${note.id}`': [...notes, 'defaults', 'conversation', 'channel', 'project'].map(id => `assistant.configuration.note.${id}`),
  'src/Settings.tsx `assistant.instructions.help.${note.id}`': [...notes, 'conversation', 'channel'].map(id => `assistant.instructions.help.${id}`),
  // A tool without a text of its own is shown by its name.
  'src/transcript/tools.ts key': []
}
/** `builtinArgument` asks only for a command that takes one. */
const NOT_ASKED = new Set(BUILTIN_COMMANDS.filter(command => !command.argument).map(command => `assistant.command.slash.${command.name}.argument`))

function askedKeys(): { keys: Set<string>; open: Set<string>; calls: number } {
  const { fileNames, options } = ts.getParsedCommandLineOfConfigFile(path.join(root, 'tsconfig.json'), {}, { ...ts.sys, onUnRecoverableConfigFileDiagnostic: problem => { throw new Error(String(problem.messageText)) } })!
  const files = fileNames.map(file => path.normalize(file)).filter(file => file.startsWith(src))
  const program = ts.createProgram(files, { ...options, noEmit: true }), checker = program.getTypeChecker()
  const calls: ts.CallExpression[] = [], callsOf = new Map<ts.Symbol, ts.CallExpression[]>()
  const symbolOf = (node: ts.Node): ts.Symbol | undefined => {
    const symbol = checker.getSymbolAtLocation(ts.isPropertyAccessExpression(node) ? node.name : node)
    return symbol && symbol.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(symbol) : symbol
  }
  const collect = (node: ts.Node): void => {
    if (ts.isCallExpression(node)) {
      calls.push(node)
      const symbol = symbolOf(node.expression)
      if (symbol) callsOf.set(symbol, [...callsOf.get(symbol) ?? [], node])
    }
    ts.forEachChild(node, collect)
  }
  for (const file of files) collect(program.getSourceFile(file)!)

  /** Every string an expression can be; `undefined` stands for one that only a run can tell. */
  type Values = Array<string | undefined>
  const join = (parts: Values[]): Values => parts.reduce<Values>((all, part) => all.flatMap(before => part.map(after => before === undefined || after === undefined ? undefined : before + after)), [''])
  const initial = (node: ts.Expression): ts.Expression | undefined => {
    if (ts.isAsExpression(node) || ts.isParenthesizedExpression(node) || ts.isSatisfiesExpression(node)) return initial(node.expression)
    if (!ts.isIdentifier(node)) return node
    const declaration = symbolOf(node)?.valueDeclaration
    return declaration && ts.isVariableDeclaration(declaration) && declaration.initializer ? initial(declaration.initializer) : undefined
  }
  const returned = (body: ts.ConciseBody): ts.Expression[] => {
    if (!ts.isBlock(body)) return [body]
    const found: ts.Expression[] = []
    const visit = (node: ts.Node): void => { if (ts.isReturnStatement(node) && node.expression) found.push(node.expression); else if (!ts.isFunctionLike(node)) ts.forEachChild(node, visit) }
    visit(body)
    return found
  }
  const values = (node: ts.Expression, seen: readonly ts.Node[] = []): Values => {
    if (seen.includes(node)) return []
    const next = (inner: ts.Expression) => values(inner, [...seen, node])
    if (ts.isStringLiteralLike(node)) return [node.text]
    if (ts.isParenthesizedExpression(node) || ts.isAsExpression(node) || ts.isNonNullExpression(node) || ts.isSatisfiesExpression(node)) return next(node.expression)
    if (ts.isConditionalExpression(node)) return [...next(node.whenTrue), ...next(node.whenFalse)]
    if (ts.isTemplateExpression(node)) return join([[node.head.text], ...node.templateSpans.flatMap(span => [next(span.expression), [span.literal.text]])])
    if (ts.isBinaryExpression(node)) {
      if (node.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken) return next(node.right)
      if (node.operatorToken.kind === ts.SyntaxKind.PlusToken) return join([next(node.left), next(node.right)])
      if ([ts.SyntaxKind.QuestionQuestionToken, ts.SyntaxKind.BarBarToken].includes(node.operatorToken.kind)) return [...next(node.left), ...next(node.right)]
    }
    const declaration = ts.isIdentifier(node) ? symbolOf(node)?.valueDeclaration : undefined
    if (declaration && ts.isParameter(declaration)) {
      const owner = declaration.parent, index = owner.parameters.indexOf(declaration), name = owner.name ?? (ts.isVariableDeclaration(owner.parent) ? owner.parent.name : undefined)
      const uses = name && callsOf.get(checker.getSymbolAtLocation(name)!)
      if (uses) return uses.flatMap(use => use.arguments[index] ? next(use.arguments[index]) : [])
      // `['today', 'older'].map(group => …)`
      const over = index === 0 && ts.isCallExpression(owner.parent) && ts.isPropertyAccessExpression(owner.parent.expression) && initial(owner.parent.expression.expression)
      if (over && ts.isArrayLiteralExpression(over) && !over.elements.some(ts.isSpreadElement)) return over.elements.flatMap(next)
    }
    const type = checker.getTypeAtLocation(node), literals = (type.isUnion() ? type.types : [type]).filter(part => !(part.flags & (ts.TypeFlags.Undefined | ts.TypeFlags.Null)))
    if (literals.length && literals.every(part => part.isStringLiteral())) return literals.map(part => (part as ts.StringLiteralType).value)
    if (declaration && ts.isVariableDeclaration(declaration) && declaration.initializer) return next(declaration.initializer)
    if (ts.isElementAccessExpression(node)) {
      const table = initial(node.expression)
      if (table && ts.isObjectLiteralExpression(table) && table.properties.every(ts.isPropertyAssignment)) return table.properties.flatMap(property => next((property as ts.PropertyAssignment).initializer))
    }
    if (ts.isCallExpression(node)) {
      const body = (checker.getResolvedSignature(node)?.declaration as ts.FunctionLikeDeclaration | undefined)?.body
      if (body) return returned(body).flatMap(next)
    }
    return [undefined]
  }

  const found = { keys: new Set<string>(), open: new Set<string>(), calls: 0 }
  const isText = (type: ts.Type) => Boolean(type.flags & ts.TypeFlags.String)
  for (const call of calls) {
    const file = path.relative(root, call.getSourceFile().fileName).split(path.sep).join('/')
    // These two only pass a key on.
    if (['src/localization.ts', 'src/backend/runtime.ts'].includes(file) || !call.arguments[0]) continue
    const signature = checker.getResolvedSignature(call), declaration = signature?.declaration as ts.FunctionLikeDeclaration | undefined, first = declaration?.parameters?.[0]
    if (!signature || !declaration || !first || first.name.getText() !== 'key' || !isText(checker.getTypeAtLocation(first)) || !isText(checker.getReturnTypeOfSignature(signature))) continue
    // A helper such as `words(key)` asks through its own call, which is followed back to here.
    if (declaration.body && !/\/src\/(?:localization|backend\/runtime)\.ts$/.test(declaration.getSourceFile().fileName)) continue
    found.calls++
    for (const value of values(call.arguments[0])) value === undefined ? found.open.add(`${file} ${call.arguments[0].getText()}`) : found.keys.add(value)
  }
  return found
}

it('has a text in all five languages for every key the plugin can ask for', () => {
  const { keys, open, calls } = askedKeys()
  expect(calls).toBeGreaterThan(600)
  // One of each kind that is put together: through a helper, a list, a function, a table.
  for (const key of ['assistant.access.metaWebhookTitle', 'assistant.access.metaWebhookLater', 'assistant.sidebar.week', 'assistant.footer.state.paused', 'assistant.command.slash.group.skills']) expect(keys).toContain(key)
  expect([...open].sort()).toEqual(Object.keys(OPEN).sort())
  expect(missing([...keys, ...Object.values(OPEN).flat()].filter(key => !NOT_ASKED.has(key)))).toEqual([])
}, 120_000)

it('and for every key the package names to Valley', () => {
  const named: string[] = []
  const visit = (value: unknown): void => {
    if (value && typeof value === 'object') for (const [name, inner] of Object.entries(value)) typeof inner === 'string' && name.endsWith('Key') ? named.push(inner) : visit(inner)
  }
  for (const file of ['config.json', 'manifest.json']) visit(JSON.parse(readFileSync(path.join(root, file), 'utf8')))
  expect(named.length).toBeGreaterThan(20)
  expect(missing(named)).toEqual([])
})
