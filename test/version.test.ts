import { expect, test } from 'bun:test'
import pkg from '../package.json'
import { VERSION } from '../src/version'

test("from source, the version is package.json's (builds can stamp a beta's)", () => {
  expect(VERSION).toBe(pkg.version)
  const out = Bun.spawnSync(['bun', 'src/index.ts', '--version'], { stdout: 'pipe' })
  expect(out.stdout.toString().trim()).toBe(pkg.version)
})
