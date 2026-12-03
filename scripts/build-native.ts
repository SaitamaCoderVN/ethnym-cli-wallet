/**
 * Builds ETHnym.app, the Touch ID helper (native/macos/touchid.swift): a
 * universal executable (arm64 and x86_64), the ETHnym icon, and an Info.plist,
 * signed as a bundle. scripts/build.ts embeds it in macOS binaries, which
 * write it to ~/.ethnym on first use. Needs swiftc and iconutil, so macOS only.
 *
 *   bun run build:native
 */
import { $ } from 'bun'
import { mkdir, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import pkg from '../package.json'

const SOURCE = 'native/macos/touchid.swift'
const ICON = 'native/macos/AppIcon.png'
const OUT_DIR = 'native/macos/build'
export const TOUCHID_APP = `${OUT_DIR}/ETHnym.app`
/** The files that make up the bundle, as embedded and written back out. The signature covers the others. */
export const TOUCHID_APP_FILES = [
  'Contents/Info.plist',
  'Contents/MacOS/ethnym-touchid',
  'Contents/Resources/AppIcon.icns',
  'Contents/_CodeSignature/CodeResources',
] as const

/** The oldest macOS Bun runs on. */
const MIN_MACOS = '13.0'

const infoPlist = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleIdentifier</key><string>com.ethnym.cli</string>
  <key>CFBundleName</key><string>ETHnym</string>
  <key>CFBundleDisplayName</key><string>ETHnym</string>
  <key>CFBundleExecutable</key><string>ethnym-touchid</string>
  <key>CFBundleIconFile</key><string>AppIcon</string>
  <key>CFBundlePackageType</key><string>APPL</string>
  <key>CFBundleShortVersionString</key><string>${pkg.version}</string>
  <key>CFBundleVersion</key><string>${pkg.version}</string>
  <key>LSMinimumSystemVersion</key><string>${MIN_MACOS}</string>
  <key>LSUIElement</key><true/>
</dict>
</plist>
`

/** AppIcon.icns from the 512px logo, padded to Apple's icon grid (the shape fills about 80%). */
async function buildIcon(out: string): Promise<void> {
  const work = `${OUT_DIR}/icon-work`
  const iconset = `${work}/AppIcon.iconset`
  await rm(work, { recursive: true, force: true })
  await mkdir(iconset, { recursive: true })
  const padded = `${work}/padded.png`
  await $`sips --padToHeightWidth 640 640 ${ICON} --out ${padded}`.quiet()
  for (const size of [16, 32, 128, 256, 512]) {
    await $`sips -z ${size} ${size} ${padded} --out ${iconset}/icon_${size}x${size}.png`.quiet()
    await $`sips -z ${size * 2} ${size * 2} ${padded} --out ${iconset}/icon_${size}x${size}@2x.png`.quiet()
  }
  await $`iconutil -c icns ${iconset} -o ${out}`
  await rm(work, { recursive: true, force: true })
}

export async function buildTouchIdApp(): Promise<string> {
  if (process.platform !== 'darwin') throw new Error('The Touch ID helper builds on macOS only')
  await rm(TOUCHID_APP, { recursive: true, force: true })
  await mkdir(join(TOUCHID_APP, 'Contents/MacOS'), { recursive: true })
  await mkdir(join(TOUCHID_APP, 'Contents/Resources'), { recursive: true })
  const slices = await Promise.all(
    ['arm64', 'x86_64'].map(async (arch) => {
      const out = `${OUT_DIR}/touchid-${arch}`
      await $`swiftc -O -swift-version 5 -target ${arch}-apple-macos${MIN_MACOS} -o ${out} ${SOURCE}`
      return out
    }),
  )
  await $`lipo -create -output ${join(TOUCHID_APP, 'Contents/MacOS/ethnym-touchid')} ${slices}`
  await Promise.all(slices.map((slice) => rm(slice)))
  await buildIcon(join(TOUCHID_APP, 'Contents/Resources/AppIcon.icns'))
  await writeFile(join(TOUCHID_APP, 'Contents/Info.plist'), infoPlist)
  // macOS won't run unsigned code on Apple silicon. Ad-hoc for now, like the binary.
  await $`codesign --force --sign - ${TOUCHID_APP}`.quiet()
  await $`codesign --verify --strict ${TOUCHID_APP}`
  return TOUCHID_APP
}

if (import.meta.main) console.log(`built ${await buildTouchIdApp()}`)
