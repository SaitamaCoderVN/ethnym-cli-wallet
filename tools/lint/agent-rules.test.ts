import { describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { z } from 'incur'
import plugin from './agent-rules.js'

// oxlint's RuleTester refuses to run outside Node and Deno, so each case runs
// the real linter (tools/lint/oxlint.ts) on a file with only that rule on.

type Case = { code: string; /** Where the file sits, for rules that depend on it. */ file?: string }
type Cases = { valid: Case[]; invalid: (Case & { messages: string[] })[] }

/** Every rule's cases: code it must allow, and code it must report, with its messages. */
const TIME_LIMIT = "Don't give a test its own time limit: a slow machine is slow for every test. Pass SLOW_TEST_MS from test/helpers.ts, or call setDefaultTimeout(SLOW_TEST_MS) in a file where every test is slow."
const cases: Record<string, Cases> = {
  'test-time-limit': {
    valid: [
      { code: "test('fast', () => {})", file: 'test/a.test.ts' },
      { code: "test('slow', async () => {}, SLOW_TEST_MS)", file: 'test/a.test.ts' },
      { code: 'setDefaultTimeout(SLOW_TEST_MS)', file: 'test/a.test.ts' },
      { code: "test.skipIf(windows)('slow', async () => {}, SLOW_TEST_MS)", file: 'test/a.test.ts' },
      { code: "test.each([1, 2])('n %d', (n) => {})", file: 'test/a.test.ts' },
    ],
    invalid: [
      // 65ee2b4, two of them: CI on Windows was slower.
      { code: "test('pays', async () => {}, 20_000)", file: 'test/a.test.ts', messages: [TIME_LIMIT] },
      { code: "it('pays', async () => {}, { timeout: 20_000 })", file: 'test/a.test.ts', messages: [TIME_LIMIT] },
      { code: "test.skipIf(windows)('slow', async () => {}, 30_000)", file: 'test/a.test.ts', messages: [TIME_LIMIT] },
      { code: 'setDefaultTimeout(60_000)', file: 'test/a.test.ts', messages: [TIME_LIMIT] },
    ],
  },
  // 'no-direct-rpc': {
  //   valid: [{ code: "const network = await connect('base')" }],
  //   invalid: [{ code: 'createPublicClient({ transport: http() })', messages: ['Use connect() from src/lib/network.ts instead of creating a client.'] }],
  // },
}

const Report = z.object({ diagnostics: z.array(z.object({ message: z.string() })) })

/** What oxlint reports for `code` in `file` with only `agent/<rule>` on: its messages. */
function lint(rule: string, { code, file = 'src/example.ts' }: Case): string[] {
  const dir = mkdtempSync(join(tmpdir(), 'agent-rules-'))
  try {
    const config = { jsPlugins: [join(import.meta.dir, 'agent-rules.js')], categories: { correctness: 'off' }, rules: { [`agent/${rule}`]: 'error' } }
    writeFileSync(join(dir, '.oxlintrc.json'), JSON.stringify(config))
    mkdirSync(dirname(join(dir, file)), { recursive: true })
    writeFileSync(join(dir, file), code)
    const run = Bun.spawnSync([process.execPath, join(import.meta.dir, 'oxlint.ts'), '-f', 'json', file], { cwd: dir })
    const { diagnostics } = Report.parse(JSON.parse(run.stdout.toString()))
    return diagnostics.map((d) => d.message)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

test('every agent rule has tests', () => {
  expect(Object.keys(plugin.rules).filter((name) => !cases[name])).toEqual([])
})

for (const name of Object.keys(plugin.rules)) {
  describe(`agent/${name}`, () => {
    const { valid, invalid } = cases[name]!
    for (const c of valid) test(`allows: ${c.code}`, () => expect(lint(name, c)).toEqual([]))
    for (const c of invalid) test(`reports: ${c.code}`, () => expect(lint(name, c)).toEqual(c.messages))
  })
}
