// Holds the unsafe `as` casts to their budget (tools/lint/cast-budget.ts), so
// the legacy ones can only go away: a file over its budget fails, and on a
// full run a file under it fails until its budget comes down to match.

/** The oxlint rule whose reports are budgeted. */
export const CAST_RULE = 'typescript(no-unsafe-type-assertion)'

/** What the check needs from an oxlint diagnostic. */
export type Finding = { code?: string | undefined; filename: string }

export type CastCheck<T extends Finding> = {
  /** Diagnostics to show: all but the casts within their file's budget. */
  shown: T[]
  /** Why the budget fails, one line a file, each saying what to do. */
  problems: string[]
}

/**
 * Splits oxlint's diagnostics into those to show and the budget's problems.
 * `full` is a run over the whole repo, the only one that can tell a budget is
 * too high (a run over some files hasn't seen the rest).
 */
export function checkCasts<T extends Finding>(diagnostics: T[], budget: Readonly<Record<string, number>>, full: boolean): CastCheck<T> {
  const shown: T[] = []
  const casts = new Map<string, T[]>()
  for (const d of diagnostics) {
    if (d.code !== CAST_RULE) shown.push(d)
    else casts.set(d.filename, [...(casts.get(d.filename) ?? []), d])
  }
  const problems: string[] = []
  for (const [file, found] of casts) {
    const allowed = budget[file] ?? 0
    if (found.length <= allowed) continue
    shown.push(...found)
    problems.push(
      `${file}: ${found.length} unsafe casts, over its budget of ${allowed} (tools/lint/cast-budget.ts). Don't add a cast, and don't raise the budget: parse the value with a zod schema, or narrow it with a type guard.`,
    )
  }
  if (full) {
    for (const [file, allowed] of Object.entries(budget)) {
      const left = casts.get(file)?.length ?? 0
      if (left >= allowed) continue
      const fix = left === 0 ? 'remove its line from' : `set it to ${left} in`
      problems.push(`${file}: ${left} unsafe casts left, under its budget of ${allowed}: ${fix} tools/lint/cast-budget.ts, so they can't come back.`)
    }
  }
  return { shown, problems }
}
