import { describe, expect, test } from 'bun:test'
import { CAST_BUDGET } from './cast-budget'
import { CAST_RULE, checkCasts } from './cast-budget-check'

const cast = (filename: string) => ({ code: CAST_RULE, filename })
const other = (filename: string) => ({ code: 'typescript(no-floating-promises)', filename })

describe('the cast budget', () => {
  test("casts within a file's budget aren't shown; other errors are", () => {
    const { shown, problems } = checkCasts([cast('a.ts'), cast('a.ts'), other('a.ts')], { 'a.ts': 2 }, true)
    expect(shown).toEqual([other('a.ts')])
    expect(problems).toEqual([])
  })

  test('one cast over the budget fails, and shows every cast in that file', () => {
    const { shown, problems } = checkCasts([cast('a.ts'), cast('a.ts'), cast('a.ts')], { 'a.ts': 2 }, false)
    expect(shown).toHaveLength(3)
    expect(problems).toEqual([
      "a.ts: 3 unsafe casts, over its budget of 2 (tools/lint/cast-budget.ts). Don't add a cast, and don't raise the budget: parse the value with a zod schema, or narrow it with a type guard.",
    ])
  })

  test('a file not in the budget may have no casts', () => {
    expect(checkCasts([cast('new.ts')], {}, false).problems).toHaveLength(1)
  })

  test('on a full run, a budget above the casts left must come down', () => {
    const { problems } = checkCasts([cast('a.ts')], { 'a.ts': 3, 'gone.ts': 1 }, true)
    expect(problems).toEqual([
      "a.ts: 1 unsafe casts left, under its budget of 3: set it to 1 in tools/lint/cast-budget.ts, so they can't come back.",
      "gone.ts: 0 unsafe casts left, under its budget of 1: remove its line from tools/lint/cast-budget.ts, so they can't come back.",
    ])
  })

  test("a run over some files doesn't judge the budgets of files it didn't see", () => {
    expect(checkCasts([], { 'a.ts': 3 }, false).problems).toEqual([])
  })

  test('budgets are positive whole numbers: a file with none is left out', () => {
    for (const [file, n] of Object.entries(CAST_BUDGET)) expect({ file, ok: Number.isInteger(n) && n > 0 }).toEqual({ file, ok: true })
  })
})
