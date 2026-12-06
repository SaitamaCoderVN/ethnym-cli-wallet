/**
 * Compiles ethnym into standalone executables in dist/.
 *
 *   bun run build       → dist/ethnym for this machine
 *   bun run build:all   → every release target, plus dist/SHA256SUMS
 *
 * Run releases on macOS: cross-compiled macOS executables carry Bun's own
 * signature, which the appended app invalidates, so they are re-signed here.
 */
import { $ } from 'bun'
import { rm } from 'node:fs/promises'
import { basename, resolve } from 'node:path'
import pkg from '../package.json'
import { buildTouchIdApp, TOUCHID_APP_FILES } from './build-native'

// x64 builds use Bun's "baseline" runtime, which runs on CPUs without AVX2.
// A wallet isn't CPU-bound, and the regular build crashes on older machines.
const RELEASE_TARGETS = [
  'bun-darwin-arm64',
  'bun-darwin-x64-baseline',
  'bun-linux-arm64',
  'bun-linux-x64-baseline',
  'bun-windows-x64-baseline',
] as const satisfies Bun.Build.CompileTarget[]

/**
 * With DEV=true, Ink imports react-devtools-core, which would be resolved at
 * runtime from a node_modules in the current directory and connect to a local
 * websocket. Swapping Ink's devtools module for an empty one removes that path.
 */
const noInkDevtools: Bun.BunPlugin = {
  name: 'no-ink-devtools',
  setup(build) {
    build.onResolve({ filter: /^\.\/devtools\.js$/ }, ({ importer }) =>
      // Either separator: Windows paths use backslashes.
      /[\\/]node_modules[\\/]ink[\\/]/.test(importer) ? { path: 'ink-devtools', namespace: 'empty' } : undefined,
    )
    build.onLoad({ filter: /.*/, namespace: 'empty' }, () => ({ contents: 'export {}', loader: 'js' }))
  },
}

/**
 * The Touch ID helper, ETHnym.app (scripts/build-native.ts), goes into macOS
 * binaries: src/lib/touchid-helper-files.ts becomes a module that embeds the
 * bundle's files, or one that exports nothing for other platforms.
 */
function touchIdHelper(app: string | undefined): Bun.BunPlugin {
  const contents = app
    ? [
        ...TOUCHID_APP_FILES.map((file, i) => `import f${i} from ${JSON.stringify(resolve(app, file))} with { type: 'file' }`),
        `export default { files: { ${TOUCHID_APP_FILES.map((file, i) => `${JSON.stringify(file)}: f${i}`).join(', ')} } }`,
      ].join('\n')
    : 'export default undefined'
  return {
    name: 'touchid-helper',
    setup(build) {
      build.onResolve({ filter: /^\.\/touchid-helper-files$/ }, () => ({ path: 'touchid-helper-files', namespace: 'touchid' }))
      build.onLoad({ filter: /.*/, namespace: 'touchid' }, () => ({ contents, loader: 'js' }))
    },
  }
}

// --all builds the release binaries. The rest are dev builds, which keep their
// data in ~/.ethnym-dev rather than ~/.ethnym (src/version.ts).
const all = process.argv.includes('--all')

// The version the binaries report: package.json's, unless ETHNYM_VERSION says
// otherwise (the release workflow's betas: 0.1.0-beta.12). See src/version.ts.
const version = process.env.ETHNYM_VERSION || pkg.version
if (!/^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/.test(version)) throw new Error(`ETHNYM_VERSION=${version} isn't a version`)
let touchIdApp: string | undefined
await rm('dist', { recursive: true, force: true })

const outfiles: string[] = []
for (const target of all ? RELEASE_TARGETS : [undefined]) {
  const name = target ? `ethnym-${target.replace(/^bun-|-baseline$/g, '')}` : 'ethnym'
  const outfile = `dist/${name}${target?.includes('windows') ? '.exe' : ''}`
  const darwin = target ? target.includes('darwin') : process.platform === 'darwin'
  // swiftc only runs on macOS.
  const app = darwin && process.platform === 'darwin' ? (touchIdApp ??= await buildTouchIdApp()) : undefined
  if (darwin && !app) console.warn(`warning: ${outfile} has no Touch ID; build on macOS to include it`)

  const result = await Bun.build({
    // Workers are separate entrypoints in a compiled binary (see Bun's executables docs).
    entrypoints: ['src/index.ts', 'src/lib/vanity-worker.ts'],
    compile: {
      ...(target && { target }),
      outfile,
      // A wallet must not pick up .env or bunfig.toml from whatever directory it runs in.
      autoloadDotenv: false,
      autoloadBunfig: false,
    },
    minify: true,
    // Embedded in the executable for readable stack traces (about 2 MB).
    sourcemap: 'inline',
    plugins: [noInkDevtools, touchIdHelper(app)],
    define: { ETHNYM_BUILD_VERSION: JSON.stringify(version), ETHNYM_RELEASE_BUILD: JSON.stringify(all) },
  })
  if (!result.success) {
    for (const log of result.logs) console.error(log)
    process.exit(1)
  }
  if (darwin) {
    if (process.platform === 'darwin') {
      // Ad-hoc for now. Developer ID signing and notarization replace this later.
      await $`codesign --force --sign - ${outfile}`.quiet()
      await $`codesign --verify --strict ${outfile}`
    } else {
      console.warn(`warning: ${outfile} has an invalid signature; build on macOS to re-sign it`)
    }
  }
  outfiles.push(outfile)
  console.log(`built ${outfile}`)
}

// Bun also writes each map next to its executable. They duplicate the embedded
// ones and shouldn't ship with a release.
for await (const map of new Bun.Glob('dist/*.map').scan()) await rm(map)

if (all) {
  const lines = await Promise.all(
    outfiles.map(async (file) => {
      const hash = new Bun.CryptoHasher('sha256').update(await Bun.file(file).arrayBuffer()).digest('hex')
      return `${hash}  ${basename(file)}`
    }),
  )
  await Bun.write('dist/SHA256SUMS', `${lines.join('\n')}\n`)
  console.log('wrote dist/SHA256SUMS')
}
