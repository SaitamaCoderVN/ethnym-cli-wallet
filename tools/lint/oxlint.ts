// Runs oxlint under Bun, never Node (CLAUDE.md: Bun only). oxlint starts its
// type-aware linter through tsgolint's launcher, a Node script; pointing
// OXLINT_TSGOLINT_PATH at the native binary skips it. Arguments pass through:
//   bun tools/lint/oxlint.ts --type-aware --type-check [files…]
//
// It also holds the legacy unsafe casts to tools/lint/cast-budget.ts
// (cast-budget-check.ts). A caller that picks its own output format or config
// (-f, -c) gets oxlint's own output instead, with no budget: every cast shows.
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { z } from 'incur'
import { CAST_BUDGET } from './cast-budget'
import { checkCasts } from './cast-budget-check'

const exe = process.platform === 'win32' ? '.exe' : ''
const tsgolint = Bun.resolveSync(`@oxlint-tsgolint/${process.platform}-${process.arch}/tsgolint${exe}`, import.meta.dir)
const oxlint = join(dirname(Bun.resolveSync('oxlint/package.json', import.meta.dir)), 'bin/oxlint')
const env = { ...process.env, OXLINT_TSGOLINT_PATH: tsgolint }
const args = process.argv.slice(2)

if (args.some((a) => /^(-f|--format|-c|--config)(=|$)/.test(a))) {
  const run = Bun.spawn([process.execPath, oxlint, ...args], { env, stdio: ['inherit', 'inherit', 'inherit'] })
  process.exit(await run.exited)
}

// The report goes to a file: on a pipe, oxlint can exit before it's all written.
const dir = mkdtempSync(join(tmpdir(), 'oxlint-'))
let text: string
let exitCode: number
try {
  const out = join(dir, 'report.json')
  const run = Bun.spawn([process.execPath, oxlint, ...args, '-f', 'json'], { env, stdin: 'inherit', stdout: Bun.file(out), stderr: 'inherit' })
  exitCode = await run.exited
  text = await Bun.file(out).text()
} finally {
  rmSync(dir, { recursive: true, force: true })
}

const Report = z.object({
  diagnostics: z.array(
    z.object({
      message: z.string(),
      code: z.string().optional(),
      severity: z.string(),
      help: z.string().optional(),
      filename: z.string(),
      labels: z.array(z.object({ span: z.object({ line: z.number(), column: z.number() }) })).optional(),
    }),
  ),
})
const json = ((): unknown => {
  try {
    return JSON.parse(text)
  } catch {
    return null
  }
})()
const parsed = Report.safeParse(json)
if (!parsed.success) {
  // Not a report (a bad config, say): show what oxlint said.
  process.stdout.write(text)
  process.exit(exitCode || 1)
}

// A run over the whole repo names no files.
const full = !args.some((a) => !a.startsWith('-'))
const { shown, problems } = checkCasts(parsed.data.diagnostics, CAST_BUDGET, full)
for (const d of shown) {
  const span = d.labels?.[0]?.span
  const where = span ? `${d.filename}:${span.line}:${span.column}` : d.filename
  console.log(`${where}: ${d.severity} ${d.code ?? ''}: ${d.message}${d.help ? ` help: ${d.help}` : ''}`)
}
for (const problem of problems) console.log(problem)
process.exit(shown.length || problems.length ? 1 : 0)
