// Runs oxlint under Bun, never Node (CLAUDE.md: Bun only). oxlint starts its
// type-aware linter through tsgolint's launcher, a Node script; pointing
// OXLINT_TSGOLINT_PATH at the native binary skips it. Arguments pass through:
//   bun tools/lint/oxlint.ts --type-aware --type-check [files…]
import { dirname, join } from 'node:path'

const exe = process.platform === 'win32' ? '.exe' : ''
const tsgolint = Bun.resolveSync(`@oxlint-tsgolint/${process.platform}-${process.arch}/tsgolint${exe}`, import.meta.dir)
const oxlint = join(dirname(Bun.resolveSync('oxlint/package.json', import.meta.dir)), 'bin/oxlint')

const run = Bun.spawn([process.execPath, oxlint, ...process.argv.slice(2)], {
  env: { ...process.env, OXLINT_TSGOLINT_PATH: tsgolint },
  stdio: ['inherit', 'inherit', 'inherit'],
})
process.exit(await run.exited)
