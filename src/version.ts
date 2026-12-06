import pkg from '../package.json' with { type: 'json' }

/** Set by scripts/build.ts from ETHNYM_VERSION, for builds that aren't package.json's version. */
declare const ETHNYM_BUILD_VERSION: string | undefined

/**
 * ethnym's version: package.json's, or the one a build was stamped with (a
 * beta's, like 0.2.0-beta.7). `typeof` keeps it safe when nothing stamped it.
 */
export const VERSION: string = typeof ETHNYM_BUILD_VERSION === 'string' ? ETHNYM_BUILD_VERSION : pkg.version

/** Set by scripts/build.ts: true for release builds (`bun run build:all`), false for the rest. */
declare const ETHNYM_RELEASE_BUILD: boolean | undefined

/**
 * Whether this is a release build. The rest are dev builds: `bun run build`,
 * and ethnym run from source (`bun run dev`). Those keep their data in
 * ~/.ethnym-dev, apart from an installed ethnym's ~/.ethnym, and never update
 * themselves into a release (which would move them back to ~/.ethnym).
 */
export const RELEASE_BUILD: boolean = typeof ETHNYM_RELEASE_BUILD === 'boolean' && ETHNYM_RELEASE_BUILD
