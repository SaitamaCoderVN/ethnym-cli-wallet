import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { z } from 'incur'
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import pkg from '../package.json'
import { NPM_PACKAGE, NPM_PLATFORMS, PLACEHOLDER_VERSION, writeNpmPackages, writeNpmPlaceholders } from '../scripts/npm-packages'
import { parseJson } from './helpers'

let dir = ''
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'ethnym-npm-'))
})
afterEach(() => rmSync(dir, { recursive: true, force: true }))

/** Release binaries that are shell scripts, printing their arguments and exiting 3. */
function fakeDist(name = 'dist'): string {
  const dist = join(dir, name)
  mkdirSync(dist)
  for (const p of NPM_PLATFORMS) writeFileSync(join(dist, p.binary), '#!/bin/sh\necho "ethnym got: $*"\nexit 3\n')
  return dist
}
const fakeDist2 = () => fakeDist('dist2')

/** A package.json, with the fields these tests read on their own. */
const Package = z.looseObject({ description: z.unknown().optional(), bin: z.unknown().optional(), libc: z.unknown().optional(), optionalDependencies: z.record(z.string(), z.string()).optional() })
const readPackage = (path: string) => parseJson(readFileSync(join(dir, path), 'utf8'), Package)

describe('npm packages', () => {
  test('one package per platform binary, and @ethnym/cli depending on them all', async () => {
    const dist = fakeDist()
    const folders = await writeNpmPackages({ dist, out: join(dir, 'npm') })
    expect(folders.at(-1)).toBe(join(dir, 'npm', 'cli'))

    const main = readPackage('npm/cli/package.json')
    expect(main).toMatchObject({
      name: NPM_PACKAGE,
      version: pkg.version,
      license: 'MIT',
      bin: { ethnym: 'bin/ethnym.js' },
      publishConfig: { access: 'public' },
      repository: { url: 'git+https://github.com/zxstimlabs/ethnym-cli-wallet.git' },
    })
    expect(main.optionalDependencies).toEqual({
      '@ethnym/cli-darwin-arm64': pkg.version,
      '@ethnym/cli-darwin-x64': pkg.version,
      '@ethnym/cli-linux-arm64': pkg.version,
      '@ethnym/cli-linux-x64': pkg.version,
      '@ethnym/cli-win32-x64': pkg.version,
    })

    const linux = readPackage('npm/cli-linux-x64/package.json')
    expect(linux).toMatchObject({ name: '@ethnym/cli-linux-x64', os: ['linux'], cpu: ['x64'], libc: ['glibc'], files: ['bin', 'LICENSE', 'README.md'] })
    const windows = readPackage('npm/cli-win32-x64/package.json')
    expect(windows).toMatchObject({ os: ['win32'], cpu: ['x64'] })
    expect(windows.libc).toBeUndefined()
    expect(readFileSync(join(dir, 'npm/cli-win32-x64/bin/ethnym.exe'), 'utf8')).toContain('ethnym got')
    if (process.platform !== 'win32') expect(statSync(join(dir, 'npm/cli-darwin-arm64/bin/ethnym')).mode & 0o111).toBe(0o111)
    expect(readFileSync(join(dir, 'npm/cli/LICENSE'), 'utf8')).toContain('Copyright (c) 2026 zxstimlabs')
  })

  test('placeholders claim the six names, below any release, with no binary', async () => {
    const written = await writeNpmPlaceholders({ out: join(dir, 'placeholders') })
    expect(written.map((w) => w.name)).toEqual([
      '@ethnym/cli-darwin-arm64',
      '@ethnym/cli-darwin-x64',
      '@ethnym/cli-linux-arm64',
      '@ethnym/cli-linux-x64',
      '@ethnym/cli-win32-x64',
      '@ethnym/cli',
      '@ethnym/cli-beta',
    ])
    const main = readPackage('placeholders/cli/package.json')
    expect(main).toMatchObject({ name: '@ethnym/cli', version: PLACEHOLDER_VERSION, publishConfig: { access: 'public' }, files: ['LICENSE', 'README.md'] })
    expect(main.bin).toBeUndefined()
    expect(main.optionalDependencies).toBeUndefined()
  })

  test('a beta is @ethnym/cli-beta, on prerelease versions of the same platform packages', async () => {
    await writeNpmPackages({ dist: fakeDist(), out: join(dir, 'npm'), name: '@ethnym/cli-beta', version: '0.2.0-beta.7' })
    const main = readPackage('npm/cli/package.json')
    expect(main).toMatchObject({ name: '@ethnym/cli-beta', version: '0.2.0-beta.7', bin: { ethnym: 'bin/ethnym.js' } })
    expect(main.description).toContain('develop branch')
    expect(main.optionalDependencies?.['@ethnym/cli-darwin-arm64']).toBe('0.2.0-beta.7')
    const platform = readPackage('npm/cli-darwin-arm64/package.json')
    expect(platform).toMatchObject({ name: '@ethnym/cli-darwin-arm64', version: '0.2.0-beta.7' })
    await expect(writeNpmPackages({ dist: fakeDist2(), out: join(dir, 'npm2'), version: 'beta' })).rejects.toThrow(/isn't a version/)
  })

  test('refuses to lay out packages without every release binary', async () => {
    await expect(writeNpmPackages({ dist: join(dir, 'empty'), out: join(dir, 'npm') })).rejects.toThrow(/build:all/)
  })

  // The launcher runs a binary; the fake ones are shell scripts.
  test.skipIf(process.platform === 'win32')('the launcher runs the installed platform binary with the same arguments and exit code', async () => {
    const dist = fakeDist()
    await writeNpmPackages({ dist, out: join(dir, 'npm') })
    // node_modules as npm lays it out: the launcher's package and this machine's platform package.
    const modules = join(dir, 'project/node_modules/@ethnym')
    cpSync(join(dir, 'npm/cli'), join(modules, 'cli'), { recursive: true })
    const launcher = join(modules, 'cli/bin/ethnym.js')

    const missing = Bun.spawnSync(['bun', launcher, '--version'], { stderr: 'pipe' })
    expect(missing.exitCode).toBe(1)
    expect(missing.stderr.toString()).toContain(`@ethnym/cli-${process.platform}-${process.arch} isn't installed`)

    cpSync(join(dir, `npm/cli-${process.platform}-${process.arch}`), join(modules, `cli-${process.platform}-${process.arch}`), { recursive: true })
    const ran = Bun.spawnSync(['bun', launcher, 'send', '0.1', 'vitalik.eth'], { stdout: 'pipe' })
    expect(ran.stdout.toString()).toBe('ethnym got: send 0.1 vitalik.eth\n')
    expect(ran.exitCode).toBe(3)
  })
})
