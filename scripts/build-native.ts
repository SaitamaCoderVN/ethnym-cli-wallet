/**
 * Compiles the Touch ID library (native/macos/touchid.swift) into a universal
 * dylib (arm64 and x86_64), which scripts/build.ts embeds in macOS binaries.
 * It needs swiftc, so macOS only.
 *
 *   bun run build:native
 */
import { $ } from 'bun'
import { mkdir, rm } from 'node:fs/promises'

const SOURCE = 'native/macos/touchid.swift'
const OUT_DIR = 'native/macos/build'
export const TOUCHID_LIBRARY = `${OUT_DIR}/libethnym_touchid.dylib`

/** The oldest macOS Bun runs on. */
const MIN_MACOS = '13.0'

export async function buildTouchIdLibrary(): Promise<string> {
  if (process.platform !== 'darwin') throw new Error('The Touch ID library builds on macOS only')
  await mkdir(OUT_DIR, { recursive: true })
  const slices = await Promise.all(
    ['arm64', 'x86_64'].map(async (arch) => {
      const out = `${OUT_DIR}/touchid-${arch}.dylib`
      await $`swiftc -emit-library -O -swift-version 5 -module-name EthnymTouchID -target ${arch}-apple-macos${MIN_MACOS} -o ${out} ${SOURCE}`
      return out
    }),
  )
  await $`lipo -create -output ${TOUCHID_LIBRARY} ${slices}`
  await Promise.all(slices.map((slice) => rm(slice)))
  // macOS won't load an unsigned library on Apple silicon. Ad-hoc for now, like the binary.
  await $`codesign --force --sign - ${TOUCHID_LIBRARY}`.quiet()
  return TOUCHID_LIBRARY
}

if (import.meta.main) console.log(`built ${await buildTouchIdLibrary()}`)
