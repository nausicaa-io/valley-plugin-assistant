import { describe, expect, it } from 'vitest'
import { createMockValleyApi } from './mock'
import {
  answerChoices,
  isMultiAnswer,
  isTrueFalse,
  matchesFilter,
  parseAnswerLetter,
  parseOptions,
  parseProblems,
  parseSolutionImages,
  pickProblem,
  sessionFor,
  toProblem
} from '../src/quiz'


/** A tool answers `string | ToolRunResult`; these assertions read the text half. */

const mcRecord = {
  id: 'p_mc',
  subject: 'fungi-survey',
  title: 'Canopy symbiosis',
  problemText:
    'Die Population $P(t)$ folgt einem saisonalen Muster. Welche Aussage stimmt?\n\n(A) Falsch eins.\n(B) Richtig zwei.\n(C) Falsch drei.\n(D) Falsch vier.',
  images: ['Meadow/img/q_mc.jpg'],
  notes: '**B ist richtig.**\n- Beobachtung aus dem Wald.',
  difficulty: 4,
  tags: []
}

const freeRecord = {
  id: 'p_free',
  subject: 'fungi-survey',
  title: 'Spore dispersal',
  problemText: 'Berechne die mittlere Sporenrate $dz$.',
  images: ['Meadow/img/q_free.jpg'],
  notes: '**$dz=\\frac{4}{x}dx$.**\n- Das Modell beschreibt Pilzwachstum.\n\nSiehe ![[Pilzdiagramm_x.jpg]] für Details.',
  difficulty: 5,
  tags: []
}

const trueFalseRecord = {
  id: 'p_tf',
  subject: 'fungi-survey',
  title: 'Mycelium boundary',
  problemText: 'Das Gebiet $D$ enthält ein zusammenhängendes Myzel.\n\nDiese Behauptung ist wahr oder falsch?',
  images: ['Meadow/img/q_tf.jpg'],
  notes: 'Falsch — die Kolonien sind getrennt.',
  difficulty: 3,
  tags: []
}

const jsonl = [JSON.stringify(mcRecord), '', '{ broken json', JSON.stringify(freeRecord)].join('\n')

describe('quiz pure helpers', () => {
  it('parses (A)–(D) options without mistaking LaTeX (t) for a marker', () => {
    const opts = parseOptions(mcRecord.problemText)
    expect(opts.map((o) => o.letter)).toEqual(['A', 'B', 'C', 'D'])
    expect(opts[1].text).toBe('Richtig zwei.')
  })

  it('returns no options for a free-text problem', () => {
    expect(parseOptions(freeRecord.problemText)).toEqual([])
  })

  it('detects a true/false claim', () => {
    expect(isTrueFalse(trueFalseRecord.problemText)).toBe(true)
    expect(isTrueFalse(freeRecord.problemText)).toBe(false)
  })

  it('derives answer choices only for genuine choice questions, else [] (type)', () => {
    // Parsed options → letters; single true/false → Wahr/Falsch.
    expect(answerChoices(toProblem(mcRecord)).map((c) => c.value)).toEqual(['A', 'B', 'C', 'D'])
    expect(answerChoices(toProblem(trueFalseRecord)).map((c) => c.value)).toEqual(['Wahr', 'Falsch'])
    // Free-input (no options, no TF, no answer letter) → no buttons, must type.
    expect(answerChoices(toProblem(freeRecord))).toEqual([])
    // A single-choice whose answer is one letter but options live only in the image → A–D.
    const imgOnlyMc = { ...freeRecord, id: 'p_imgmc', problemText: 'Welche Aussage stimmt?', notes: '**C ist richtig.**\n- weil …' }
    expect(answerChoices(toProblem(imgOnlyMc)).map((c) => c.value)).toEqual(['A', 'B', 'C', 'D'])
    // A multi-statement grid (notes list several answers) → no buttons, must type.
    const multi = { ...freeRecord, id: 'p_multi', notes: '**Wahr/Falsch: wahr, falsch, falsch.**\n- …' }
    expect(answerChoices(toProblem(multi))).toEqual([])
  })

  it('flags a multi-answer / multi-statement notes block', () => {
    expect(isMultiAnswer('**Wahr/Falsch: wahr, falsch, falsch.**')).toBe(true)
    expect(isMultiAnswer('falsch, wahr, falsch')).toBe(true)
    expect(isMultiAnswer('**B ist richtig.**')).toBe(false)
    expect(isMultiAnswer('**Falsch.** Für eine Kugel …')).toBe(false)
  })

  it('reads the bolded correct-answer letter, else null', () => {
    expect(parseAnswerLetter(mcRecord.notes)).toBe('B')
    expect(parseAnswerLetter(freeRecord.notes)).toBeNull()
  })

  it('extracts solution-image embeds by basename', () => {
    expect(parseSolutionImages(freeRecord.notes)).toEqual(['Pilzdiagramm_x.jpg'])
    expect(parseSolutionImages('no embeds here')).toEqual([])
  })

  it('normalizes a record into a QuizProblem', () => {
    const p = toProblem(mcRecord)
    expect(p).toMatchObject({ id: 'p_mc', answerLetter: 'B', subject: 'fungi-survey' })
    expect(p.options).toHaveLength(4)
  })

  it('parses a jsonl file, skipping blank and malformed lines', () => {
    const problems = parseProblems(jsonl)
    expect(problems.map((p) => p.id)).toEqual(['p_mc', 'p_free'])
  })

  it('filters by multiple-choice and subject', () => {
    const [mc, free] = parseProblems(jsonl)
    expect(matchesFilter(free, { multipleChoiceOnly: true })).toBe(false)
    expect(matchesFilter(mc, { multipleChoiceOnly: true })).toBe(true)
    expect(matchesFilter(mc, { subject: 'fungi' })).toBe(true)
    expect(matchesFilter(mc, { subject: 'plants' })).toBe(false)
  })

  it('picks unserved problems and returns null when exhausted', () => {
    const problems = parseProblems(jsonl)
    const served = new Set<string>()
    const first = pickProblem(problems, served, {}, () => 0)
    served.add(first!.id)
    const second = pickProblem(problems, served, {}, () => 0)
    expect(second!.id).not.toBe(first!.id)
    served.add(second!.id)
    expect(pickProblem(problems, served, {}, () => 0)).toBeNull()
  })

  it('resets a session on a new source or explicit reset', () => {
    const { api } = createMockValleyApi()
    const a = sessionFor(api, 'k', 'src1')
    a.add('x')
    expect(sessionFor(api, 'k', 'src1').has('x')).toBe(true)
    expect(sessionFor(api, 'k', 'src2').has('x')).toBe(false) // new source → fresh
    sessionFor(api, 'k', 'src2').add('y')
    expect(sessionFor(api, 'k', 'src2', true).has('y')).toBe(false) // explicit reset
  })
})
