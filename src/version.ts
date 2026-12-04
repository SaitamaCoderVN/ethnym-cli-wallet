import pkg from '../package.json' with { type: 'json' }

/** Set by scripts/build.ts from ETHNYM_VERSION, for builds that aren't package.json's version. */
declare const ETHNYM_BUILD_VERSION: string | undefined

/**
 * ethnym's version: package.json's, or the one a build was stamped with (a
 * beta's, like 0.2.0-beta.7). `typeof` keeps it safe when nothing stamped it.
 */
export const VERSION: string = typeof ETHNYM_BUILD_VERSION === 'string' ? ETHNYM_BUILD_VERSION : pkg.version
