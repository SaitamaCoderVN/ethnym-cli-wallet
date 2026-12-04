/**
 * Lays out the npm packages from the release binaries in dist/ (bun run
 * build:all), in dist/npm/:
 *
 *   cli/                     @ethnym/cli: what people install. A launcher
 *                            (npm/ethnym.js) and the platform packages as
 *                            optional dependencies
 *   cli-darwin-arm64/ …      @ethnym/cli-<platform>-<arch>: one binary each.
 *                            npm installs only the one that fits the machine
 *
 * Betas from the develop branch use the same platform packages (prerelease
 * versions, under their `beta` dist-tag), with @ethnym/cli-beta as the
 * package people install. The release workflow stages them, platform packages
 * first. See "Releases" in README.md.
 *
 *   bun run build:all && bun run npm:packages
 *   bun run npm:packages --beta 0.2.0-beta.7   a beta, as @ethnym/cli-beta
 *   bun run npm:packages --placeholders         once, to claim the names (below)
 */
import { existsSync } from 'node:fs'
import { chmod, copyFile, mkdir, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import pkg from '../package.json'

export const NPM_PACKAGE = '@ethnym/cli'
export const NPM_BETA_PACKAGE = '@ethnym/cli-beta'

/** Named after Node's process.platform and process.arch, which the launcher builds the name from. */
export const NPM_PLATFORMS = [
  { binary: 'ethnym-darwin-arm64', os: 'darwin', cpu: 'arm64', about: 'macOS on Apple silicon' },
  { binary: 'ethnym-darwin-x64', os: 'darwin', cpu: 'x64', about: 'macOS on Intel' },
  { binary: 'ethnym-linux-arm64', os: 'linux', cpu: 'arm64', libc: 'glibc', about: 'Linux on arm64 (glibc)' },
  { binary: 'ethnym-linux-x64', os: 'linux', cpu: 'x64', libc: 'glibc', about: 'Linux on x64 (glibc)' },
  { binary: 'ethnym-windows-x64.exe', os: 'win32', cpu: 'x64', about: 'Windows on x64' },
] as const

export const platformPackage = (p: (typeof NPM_PLATFORMS)[number]) => `${NPM_PACKAGE}-${p.os}-${p.cpu}`

const shared = {
  license: pkg.license,
  repository: pkg.repository,
  homepage: pkg.homepage,
  bugs: { url: 'https://github.com/zxstimlabs/ethnym-cli-wallet/issues' },
  // Scoped packages are private by default.
  publishConfig: { access: 'public' },
}

const json = (value: unknown) => `${JSON.stringify(value, null, 2)}\n`

export type NpmPackageOptions = {
  dist?: string
  out?: string
  /** package.json's for a release; a prerelease like 0.2.0-beta.7 for a beta. */
  version?: string
  /** @ethnym/cli, or @ethnym/cli-beta for a beta. */
  name?: string
}

/** Writes the packages for the binaries in `dist` to `out`. Returns their folders, platform packages first. */
export async function writeNpmPackages({ dist = 'dist', out = 'dist/npm', version = pkg.version, name = NPM_PACKAGE }: NpmPackageOptions = {}): Promise<string[]> {
  const missing = NPM_PLATFORMS.filter((p) => !existsSync(join(dist, p.binary)))
  if (missing.length) throw new Error(`Missing ${missing.map((p) => p.binary).join(', ')} in ${dist}: run \`bun run build:all\` first`)
  if (!/^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/.test(version)) throw new Error(`${version} isn't a version`)
  const beta = name === NPM_BETA_PACKAGE
  await rm(out, { recursive: true, force: true })

  const folders: string[] = []
  for (const platform of NPM_PLATFORMS) {
    const packageName = platformPackage(platform)
    const folder = join(out, `cli-${platform.os}-${platform.cpu}`)
    const exe = platform.os === 'win32' ? 'ethnym.exe' : 'ethnym'
    await mkdir(join(folder, 'bin'), { recursive: true })
    await copyFile(join(dist, platform.binary), join(folder, 'bin', exe))
    // Release artifacts lose the executable bit, and npm keeps whatever the file has.
    await chmod(join(folder, 'bin', exe), 0o755)
    await copyFile('LICENSE', join(folder, 'LICENSE'))
    await writeFile(
      join(folder, 'README.md'),
      `# ${packageName}\n\nThe ethnym binary for ${platform.about}. Install [${NPM_PACKAGE}](https://www.npmjs.com/package/${NPM_PACKAGE}) instead: it picks this package on ${platform.about}.\n`,
    )
    await writeFile(
      join(folder, 'package.json'),
      json({
        name: packageName,
        version,
        description: `The ethnym binary for ${platform.about}. Install ${NPM_PACKAGE} instead.`,
        ...shared,
        os: [platform.os],
        cpu: [platform.cpu],
        ...('libc' in platform && { libc: [platform.libc] }),
        files: ['bin', 'LICENSE', 'README.md'],
        // Yarn's Plug'n'Play would otherwise keep the binary inside a zip.
        preferUnplugged: true,
      }),
    )
    folders.push(folder)
  }

  const main = join(out, 'cli')
  await mkdir(join(main, 'bin'), { recursive: true })
  await copyFile('npm/ethnym.js', join(main, 'bin/ethnym.js'))
  await chmod(join(main, 'bin/ethnym.js'), 0o755)
  await copyFile('LICENSE', join(main, 'LICENSE'))
  await copyFile('README.md', join(main, 'README.md'))
  await writeFile(
    join(main, 'package.json'),
    json({
      name,
      version,
      description: beta
        ? `Beta builds of ethnym from the develop branch, for testing. The release is ${NPM_PACKAGE}.`
        : pkg.description,
      ...shared,
      keywords: ['ethereum', 'wallet', 'cli', 'mcp', 'agents', 'ethnym'],
      bin: { ethnym: 'bin/ethnym.js' },
      files: ['bin', 'LICENSE', 'README.md'],
      engines: { node: '>=18' },
      optionalDependencies: Object.fromEntries(NPM_PLATFORMS.map((p) => [platformPackage(p), version])),
    }),
  )
  folders.push(main)
  return folders
}

/** The version placeholders are published at, under the "setup" dist-tag. Below any release. */
export const PLACEHOLDER_VERSION = '0.0.0-setup.0'

/**
 * Tiny packages with no binary, to publish once by hand so the names exist:
 * npm sets up trusted publishing (`npm trust`) only on packages that exist.
 * The workflow's first release then replaces them.
 */
export async function writeNpmPlaceholders({ out = 'dist/npm-placeholders' } = {}): Promise<{ folder: string; name: string }[]> {
  await rm(out, { recursive: true, force: true })
  const names = [...NPM_PLATFORMS.map(platformPackage), NPM_PACKAGE, NPM_BETA_PACKAGE]
  const written: { folder: string; name: string }[] = []
  for (const name of names) {
    const folder = join(out, name.replace('@ethnym/', ''))
    await mkdir(folder, { recursive: true })
    await copyFile('LICENSE', join(folder, 'LICENSE'))
    await writeFile(
      join(folder, 'README.md'),
      `# ${name}\n\nA placeholder while ethnym's first release is published. Install [${NPM_PACKAGE}](https://www.npmjs.com/package/${NPM_PACKAGE}).\n`,
    )
    await writeFile(
      join(folder, 'package.json'),
      json({ name, version: PLACEHOLDER_VERSION, description: 'A placeholder while the first release is published.', ...shared, files: ['LICENSE', 'README.md'] }),
    )
    written.push({ folder, name })
  }
  return written
}

if (import.meta.main) {
  const args = process.argv.slice(2)
  if (args.includes('--placeholders')) {
    for (const { folder, name } of await writeNpmPlaceholders()) console.log(`wrote ${folder} (${name}@${PLACEHOLDER_VERSION})`)
  } else {
    const betaVersion = args.includes('--beta') ? args[args.indexOf('--beta') + 1] : undefined
    if (args.includes('--beta') && !betaVersion?.includes('-')) throw new Error('--beta takes a prerelease version, like 0.2.0-beta.7')
    const options = betaVersion ? { name: NPM_BETA_PACKAGE, version: betaVersion } : {}
    for (const folder of await writeNpmPackages(options)) console.log(`wrote ${folder}`)
  }
}
