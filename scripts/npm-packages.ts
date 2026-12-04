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
 * The release workflow publishes them, platform packages first. See
 * "Releases" in README.md.
 *
 *   bun run build:all && bun run npm:packages
 */
import { chmod, copyFile, mkdir, rm, writeFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import pkg from '../package.json'

export const NPM_PACKAGE = '@ethnym/cli'

/** Named after Node's process.platform and process.arch, which the launcher builds the name from. */
export const NPM_PLATFORMS = [
  { binary: 'ethnym-darwin-arm64', os: 'darwin', cpu: 'arm64', about: 'macOS on Apple silicon' },
  { binary: 'ethnym-darwin-x64', os: 'darwin', cpu: 'x64', about: 'macOS on Intel' },
  { binary: 'ethnym-linux-arm64', os: 'linux', cpu: 'arm64', libc: 'glibc', about: 'Linux on arm64 (glibc)' },
  { binary: 'ethnym-linux-x64', os: 'linux', cpu: 'x64', libc: 'glibc', about: 'Linux on x64 (glibc)' },
  { binary: 'ethnym-windows-x64.exe', os: 'win32', cpu: 'x64', about: 'Windows on x64' },
] as const

const shared = {
  version: pkg.version,
  license: pkg.license,
  repository: pkg.repository,
  homepage: pkg.homepage,
  bugs: { url: 'https://github.com/zxstimlabs/ethnym-cli-wallet/issues' },
  // Scoped packages are private by default.
  publishConfig: { access: 'public' },
}

const json = (value: unknown) => `${JSON.stringify(value, null, 2)}\n`

/** Writes the packages for the binaries in `dist` to `out`. Returns their folders, platform packages first. */
export async function writeNpmPackages({ dist = 'dist', out = 'dist/npm' } = {}): Promise<string[]> {
  const missing = NPM_PLATFORMS.filter((p) => !existsSync(join(dist, p.binary)))
  if (missing.length) throw new Error(`Missing ${missing.map((p) => p.binary).join(', ')} in ${dist}: run \`bun run build:all\` first`)
  await rm(out, { recursive: true, force: true })

  const folders: string[] = []
  for (const platform of NPM_PLATFORMS) {
    const name = `${NPM_PACKAGE}-${platform.os}-${platform.cpu}`
    const folder = join(out, `cli-${platform.os}-${platform.cpu}`)
    const exe = platform.os === 'win32' ? 'ethnym.exe' : 'ethnym'
    await mkdir(join(folder, 'bin'), { recursive: true })
    await copyFile(join(dist, platform.binary), join(folder, 'bin', exe))
    // Release artifacts lose the executable bit, and npm keeps whatever the file has.
    await chmod(join(folder, 'bin', exe), 0o755)
    await copyFile('LICENSE', join(folder, 'LICENSE'))
    await writeFile(
      join(folder, 'README.md'),
      `# ${name}\n\nThe ethnym binary for ${platform.about}. Install [${NPM_PACKAGE}](https://www.npmjs.com/package/${NPM_PACKAGE}) instead: it picks this package on ${platform.about}.\n`,
    )
    await writeFile(
      join(folder, 'package.json'),
      json({
        name,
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
      name: NPM_PACKAGE,
      description: pkg.description,
      ...shared,
      keywords: ['ethereum', 'wallet', 'cli', 'mcp', 'agents', 'ethnym'],
      bin: { ethnym: 'bin/ethnym.js' },
      files: ['bin', 'LICENSE', 'README.md'],
      engines: { node: '>=18' },
      optionalDependencies: Object.fromEntries(NPM_PLATFORMS.map((p) => [`${NPM_PACKAGE}-${p.os}-${p.cpu}`, pkg.version])),
    }),
  )
  folders.push(main)
  return folders
}

if (import.meta.main) {
  for (const folder of await writeNpmPackages()) console.log(`wrote ${folder}`)
}
