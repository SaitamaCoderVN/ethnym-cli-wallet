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
import { buildTouchIdLibrary } from './build-native'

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
 * The Touch ID library (scripts/build-native.ts) goes into macOS binaries:
 * src/lib/touchid-library.ts becomes a module that embeds it, or one that
 * exports nothing for other platforms. bun:ffi loads it from the embedded copy.
 */
function touchIdLibrary(dylib: string | undefined): Bun.BunPlugin {
  return {
    name: 'touchid-library',
    setup(build) {
      build.onResolve({ filter: /^\.\/touchid-library$/ }, () => ({ path: 'touchid-library', namespace: 'touchid' }))
      build.onLoad({ filter: /.*/, namespace: 'touchid' }, () => ({
        contents: dylib ? `import path from ${JSON.stringify(resolve(dylib))} with { type: 'file' }\nexport default path` : 'export default undefined',
        loader: 'js',
      }))
    },
  }
}

const all = process.argv.includes('--all')
let touchIdDylib: string | undefined
await rm('dist', { recursive: true, force: true })

const outfiles: string[] = []
for (const target of all ? RELEASE_TARGETS : [undefined]) {
  const name = target ? `ethnym-${target.replace(/^bun-|-baseline$/g, '')}` : 'ethnym'
  const outfile = `dist/${name}${target?.includes('windows') ? '.exe' : ''}`
  const darwin = target ? target.includes('darwin') : process.platform === 'darwin'
  // swiftc only runs on macOS.
  const dylib = darwin && process.platform === 'darwin' ? (touchIdDylib ??= await buildTouchIdLibrary()) : undefined
  if (darwin && !dylib) console.warn(`warning: ${outfile} has no Touch ID; build on macOS to include it`)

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
    plugins: [noInkDevtools, touchIdLibrary(dylib)],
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
