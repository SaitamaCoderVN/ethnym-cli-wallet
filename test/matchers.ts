import { expect } from 'bun:test'

// bun:test's asymmetric matchers are typed `any` (bun-types declares
// `type AsymmetricMatcher = any`), so every use in toEqual or toMatchObject
// trips the unsafe-any lint rules. Use these instead: the same matchers, typed
// as what they stand for. This file alone may return the `any`
// (.oxlintrc.json).

/** Any string. */
export const anyString = (): string => expect.any(String)

/** A string that contains `text`. */
export const stringContaining = (text: string): string => expect.stringContaining(text)

/** A string that matches `pattern`. */
export const stringMatching = (pattern: RegExp): string => expect.stringMatching(pattern)

/** An array that has these items, in any order, among others. */
export const arrayContaining = <T>(items: T[]): T[] => expect.arrayContaining(items)

/** An object that has these properties, among others. */
export const objectContaining = <T extends object>(properties: T): T => expect.objectContaining(properties)
