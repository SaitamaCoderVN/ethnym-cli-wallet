import { join } from 'node:path'

// Where the Touch ID library is when running from source: built by
// `bun run build:native`. scripts/build.ts swaps this module for one that
// embeds the library in macOS binaries, and for nothing on other platforms.

const path: string | undefined = join(import.meta.dir, '../../native/macos/build/libethnym_touchid.dylib')
export default path
