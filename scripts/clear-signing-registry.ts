// Writes src/data/clear-signing-registry.json: the ERC-7730 descriptors for
// ethnym's chains, with their ERC-8176 review attestations, from the Ethereum
// Foundation's registry at one commit. ethnym reads descriptors only from this
// file, never from the network, so no one learns what is about to be signed.
// The registry is CC0. One descriptor per line, so an update's diff shows
// which descriptors changed.
//
//   bun scripts/clear-signing-registry.ts <commit>
//
// The registry's latest commit:
//   gh api repos/ethereum/clear-signing-erc7730-registry/commits/master --jq .sha

import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, posix } from 'node:path'
import { z } from 'incur'
import { chainList } from '../src/lib/chains'

const REPO = 'ethereum/clear-signing-erc7730-registry'
const OUT = join(import.meta.dir, '../src/data/clear-signing-registry.json')

const CalldataIndex = z.record(z.string(), z.string())
const TypedDataIndex = z.record(z.string(), z.record(z.string(), z.array(z.object({ path: z.string(), encodeTypeHashes: z.array(z.string()) }))))
const Includes = z.object({ includes: z.string().optional() })
/** Code-unit order, the same on every machine (localeCompare follows the locale). */
const byKey = ([a]: [string, unknown], [b]: [string, unknown]) => (a < b ? -1 : a > b ? 1 : 0)

/** A JSON object's entries, one per line. */
function block(name: string, entries: [string, unknown][], last = false): string[] {
  return [
    `  ${JSON.stringify(name)}: {`,
    ...entries.map(([key, value], i) => `    ${JSON.stringify(key)}: ${JSON.stringify(value)}${i < entries.length - 1 ? ',' : ''}`),
    `  }${last ? '' : ','}`,
  ]
}

const commit = process.argv[2] ?? ''
if (!/^[0-9a-f]{40}$/.test(commit)) {
  console.error(`Usage: bun scripts/clear-signing-registry.ts <40-character commit of ${REPO}>`)
  process.exit(1)
}

// The download goes in a folder of its own, and is only ever parsed as JSON.
const work = mkdtempSync(join(tmpdir(), 'ethnym-registry-'))
try {
  const response = await fetch(`https://codeload.github.com/${REPO}/tar.gz/${commit}`)
  if (!response.ok) throw new Error(`GitHub answered ${response.status} for ${REPO} at ${commit}`)
  writeFileSync(join(work, 'registry.tgz'), new Uint8Array(await response.arrayBuffer()))
  const root = join(work, 'registry')
  Bun.spawnSync(['mkdir', root])
  const untar = Bun.spawnSync(['tar', '-xzf', join(work, 'registry.tgz'), '-C', root, '--strip-components=1'])
  if (untar.exitCode !== 0) throw new Error(`tar failed: ${untar.stderr.toString()}`)

  const read = (path: string): unknown => JSON.parse(readFileSync(join(root, path), 'utf8'))
  const chains = new Set(chainList.map((c) => c.id))
  const ours = (caip10: string) => chains.has(Number(caip10.split(':')[1]))

  const calldataIndex = Object.fromEntries(Object.entries(CalldataIndex.parse(read('index.calldata.json'))).filter(([key]) => ours(key)).toSorted(byKey))
  const typedDataIndex = Object.fromEntries(Object.entries(TypedDataIndex.parse(read('index.eip712.json'))).filter(([key]) => ours(key)).toSorted(byKey))

  // Every descriptor the indexes name, and every file they include.
  const files = new Map<string, unknown>()
  const visit = (path: string) => {
    if (files.has(path)) return
    const descriptor = read(path)
    files.set(path, descriptor)
    const { includes } = Includes.parse(descriptor)
    if (includes) visit(posix.normalize(posix.join(posix.dirname(path), includes)))
  }
  for (const path of Object.values(calldataIndex)) visit(path)
  for (const byType of Object.values(typedDataIndex)) for (const entries of Object.values(byType)) for (const entry of entries) visit(entry.path)

  // Their review attestations: <dir>/sigs/<name>.eip155-1-<attester>.json, from any attester (the trust list is a setting).
  const attestations = new Map<string, unknown>()
  for (const path of files.keys()) {
    const sigs = posix.join(posix.dirname(path), 'sigs')
    if (!existsSync(join(root, sigs))) continue
    const prefix = `${posix.basename(path, '.json')}.eip155-1-`
    for (const name of readdirSync(join(root, sigs)).filter((n) => n.startsWith(prefix) && n.endsWith('.json'))) {
      attestations.set(posix.join(sigs, name), read(posix.join(sigs, name)))
    }
  }

  const text = [
    '{',
    `  "source": ${JSON.stringify(`https://github.com/${REPO}`)},`,
    `  "commit": ${JSON.stringify(commit)},`,
    '  "license": "CC0-1.0",',
    `  "chains": ${JSON.stringify([...chains].toSorted((a, b) => a - b))},`,
    ...block('calldataIndex', Object.entries(calldataIndex)),
    ...block('typedDataIndex', Object.entries(typedDataIndex)),
    ...block('files', [...files].toSorted(byKey)),
    ...block('attestations', [...attestations].toSorted(byKey), true),
    '}',
    '',
  ].join('\n')
  writeFileSync(OUT, text)
  const attested = new Set([...attestations.keys()].map((p) => posix.join(dirname(dirname(p)), posix.basename(p).replace(/\.eip155-1-0x[0-9a-fA-F]{40}\.json$/, '.json'))))
  console.log(
    `Wrote ${OUT}: ${files.size} descriptor files (${Object.keys(calldataIndex).length} contracts, ${Object.keys(typedDataIndex).length} typed-data domains), ${attestations.size} attestations covering ${attested.size} descriptors, ${(text.length / 1e6).toFixed(2)} MB, from ${REPO} at ${commit}.`,
  )
} finally {
  rmSync(work, { recursive: true, force: true })
}
