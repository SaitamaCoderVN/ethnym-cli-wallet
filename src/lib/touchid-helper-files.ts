import { join } from 'node:path'

// Where the Touch ID helper is. From source: ETHnym.app as `bun run
// build:native` built it, used in place. scripts/build.ts swaps this module:
// macOS binaries embed the bundle's files (written to ~/.ethnym on first use),
// and other platforms get nothing.

export type TouchIdHelperFiles =
  /** A bundle on disk, used where it is. */
  | { app: string }
  /** The bundle's files by path inside it ("Contents/Info.plist"), as embedded in the binary. */
  | { files: Record<string, string> }
  | undefined

const helper: TouchIdHelperFiles = { app: join(import.meta.dir, '../../native/macos/build/ETHnym.app') }
export default helper
