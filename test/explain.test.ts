import { afterEach, describe, expect, test } from 'bun:test'
import { Cli } from 'incur'
import cli from '../src/cli'
import { isExplained, shellWord } from '../src/commands/explain'
import { andList, approvedText, backupHow, clockTime, columns, count, fromNow, outcome, ranText, unlockedText } from '../src/lib/explain'
import { parseJson, useTempHome } from './helpers'

useTempHome()

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null

/** Every command that runs in incur's command tree, with its path. */
function leaves(map: unknown = Cli.toCommands.get(cli), prefix: string[] = []): [string, Record<string, unknown>][] {
  if (!(map instanceof Map)) return []
  return [...map.entries()].flatMap(([name, entry]: [unknown, unknown]): [string, Record<string, unknown>][] => {
    const path = [...prefix, String(name)]
    if (!isRecord(entry) || '_alias' in entry) return []
    return '_group' in entry ? leaves(entry.commands, path) : [[path.join(' '), entry]]
  })
}

// These print text of their own (help) or open a UI, and fail for anything else (app, menu).
const OWN_OUTPUT = ['app', 'menu', 'help']

test('every command explains its result to people in sentences, through explained()', () => {
  const raw = leaves()
    .filter(([path, e]) => !OWN_OUTPUT.includes(path) && !isExplained(e.run))
    .map(([path]) => path)
  expect(raw).toEqual([])
})

/** Runs the CLI as a person at a terminal would see it, or with --json. */
async function run(argv: string[], { terminal }: { terminal: boolean }) {
  const tty = process.stdout.isTTY
  process.stdout.isTTY = terminal
  let stdout = ''
  try {
    await cli.serve(argv, { stdout: (s) => (stdout += s), exit: () => {} })
  } finally {
    process.stdout.isTTY = tty
  }
  return stdout
}

describe('at a terminal', () => {
  afterEach(() => {
    process.stdout.isTTY = false
  })

  test('a person reads sentences, and the commands to try next; --json still gives the fields', async () => {
    const said = await run(['agent', 'status'], { terminal: true })
    expect(said).toContain("The ethnym agent isn't running, so no wallet is unlocked")
    expect(said).toContain('\nNext:\n  ethnym unlock <wallet>  # unlock one')
    expect(said).not.toContain('running: false')

    expect(parseJson(await run(['agent', 'status', '--json'], { terminal: true }))).toEqual({ running: false, keys: [] })
    // Agents get incur's TOON fields by default.
    expect(await run(['agent', 'status'], { terminal: false })).toContain('running: false')
  })

  test('with nothing to do next, only the sentences', async () => {
    expect(await run(['lock'], { terminal: true })).toBe('No wallet was unlocked, so there was nothing to lock.\n')
  })
})

describe('words for people', () => {
  test('a label is one shell word in a suggested command', () => {
    expect(shellWord('Main')).toBe('Main')
    expect(shellWord('Main · Account 2')).toBe("'Main · Account 2'")
    expect(shellWord("Bob's")).toBe(`'Bob'\\''s'`)
    expect(shellWord('sepolia:0xabc')).toBe('sepolia:0xabc')
  })

  test('counts and lists', () => {
    expect([count(1, 'wallet'), count(2, 'wallet'), count(2, 'wallet is', 'wallets are')]).toEqual(['1 wallet', '2 wallets', '2 wallets are'])
    expect([andList([]), andList(['a']), andList(['a', 'b']), andList(['a', 'b', 'c'])]).toEqual(['', 'a', 'a and b', 'a, b and c'])
  })

  test('times: the clock time today, the day too on another, and how far off', () => {
    const now = new Date(2026, 11, 7, 9, 0).getTime()
    expect(clockTime(now + 3_600_000, now)).not.toMatch(/Dec/)
    expect(clockTime(now + 2 * 86_400_000, now)).toMatch(/Dec/)
    expect(fromNow(now + 2_000, now)).toBe('just now')
    expect([fromNow(now + 30_000, now), fromNow(now + 59 * 60_000, now), fromNow(now + 2 * 3_600_000, now), fromNow(now - 3 * 86_400_000, now)]).toEqual([
      'in 30 seconds',
      'in 59 minutes',
      'in 2 hours',
      '3 days ago',
    ])
  })

  test('columns line up, without trailing spaces', () => {
    expect(columns([['a', 'bb', ''], ['ccc', 'd', 'e']])).toBe('  a    bb\n  ccc  d   e')
  })

  test('a transaction that waits says where to watch it, in the words of the mode showing it', () => {
    const waiting = { hash: '0xabc', status: null, replacedBy: null, explorerUrl: 'https://etherscan.io/tx/0xabc' }
    expect(outcome(waiting, 'the Activity page shows when it is.')).toBe(
      'It is waiting to be mined: the Activity page shows when it is.\nTransaction: 0xabc\nOn the explorer: https://etherscan.io/tx/0xabc',
    )
    expect(outcome(waiting, 'unused', { replacing: true })).toStartWith('It is waiting to be mined. Only one of it and the transaction it replaces can be.')
    expect(outcome({ ...waiting, replacedBy: '0xdef' }, 'unused')).toStartWith("It wasn't mined: 0xdef, sent with the same nonce, was mined instead.")
    expect(outcome({ ...waiting, status: 'reverted' }, 'unused')).toStartWith('It was mined but failed (reverted): it changed nothing, and the network fee was paid anyway.')
    expect(outcome({ ...waiting, broadcast: false, signedTransaction: '0x02f8' }, 'unused')).toBe(
      'It is signed but not sent (offline mode). To send it, run this where there is a network:\n  ethnym broadcast 0x02f8',
    )
  })

  test('unlocked: until when, what it allows, and how to confirm each signature in this mode', () => {
    const key = { address: '0x1111111111111111111111111111111111111111', expiresAt: null, confirm: false }
    expect(unlockedText('Main', key, 'Unlock with --confirm.')).toBe(
      [
        'Main is unlocked until you lock it, or this computer restarts.',
        'Meanwhile ethnym signs with it without asking for its password: here, in scripts, and for agents and MCP clients on this computer.',
        'Signatures happen without asking you first. Unlock with --confirm.',
        'Its address: 0x1111111111111111111111111111111111111111',
      ].join('\n'),
    )
    expect(unlockedText('Main', { ...key, confirm: true }, 'unused')).toContain('Each signature first waits for your click in a desktop dialog.')
  })

  test('Safe transactions and backups', () => {
    expect(ranText('reverted', '0xabc', null)).toBe('It was mined but failed (reverted): nothing moved.\nTransaction: 0xabc')
    expect(approvedText(['Main'])).toBe('Main approved it on-chain, paying for that approval.')
    expect(approvedText(['Main', 'Backup'])).toBe('Main and Backup approved it on-chain, paying for those approvals.')
    expect(backupHow(true)).toStartWith('It is plain JSON')
    expect(backupHow(false)).toStartWith('It is encrypted with the backup password')
  })
})
