import { describe, expect, test } from 'bun:test'
import { Cli } from 'incur'
import cli from '../src/cli'
import { helpRequest, renderHelp, SECTIONS, USAGE_COMMANDS } from '../src/help'

type Entry = { _group?: true; _alias?: true; description?: string; commands?: Map<string, Entry>; args?: any; options?: any }
const root = Cli.toCommands.get(cli as never) as unknown as Map<string, Entry>

/** Every command path, groups included. */
function paths(map = root, prefix: string[] = []): string[][] {
  return [...map].flatMap(([name, e]) => (e._alias ? [] : [[...prefix, name], ...(e._group ? paths(e.commands, [...prefix, name]) : [])]))
}

const help = (path: string[], width = 100) => renderHelp(cli, path, { width, color: false })

describe('the overview', () => {
  test('lists every top-level command once, and only real ones', () => {
    const listed = [...USAGE_COMMANDS, ...SECTIONS.flatMap((s) => s.commands.map(([name]) => name))]
    const builtins = ['mcp add', 'skills add', 'completions']
    const commands = [...root].filter(([, e]) => !e._alias).map(([name]) => name)
    expect(listed.filter((n) => !builtins.includes(n)).sort()).toEqual(commands.sort())
    expect(new Set(listed).size).toBe(listed.length)
  })

  test('groups the commands and says how to learn more', () => {
    const { text, ok } = help([])
    expect(ok).toBe(true)
    for (const s of SECTIONS) expect(text).toContain(`\n${s.title}\n`)
    expect(text).toContain('Get started')
    expect(text).toContain('  send          Send ETH or a token')
    expect(text).toContain('ethnym help <command>')
    expect(text).toContain('--json')
  })
})

test('every argument and option says what it is for', () => {
  const missing: string[] = []
  for (const path of paths()) {
    let entry: Entry | undefined = { commands: root }
    for (const name of path) entry = entry?.commands?.get(name)
    if (!entry || entry._group) continue
    for (const [key, schema] of Object.entries<any>(entry.args?.shape ?? {})) if (!schema.description) missing.push(`${path.join(' ')} <${key}>`)
    for (const [key, schema] of Object.entries<any>(entry.options?.shape ?? {})) if (!schema.description) missing.push(`${path.join(' ')} --${key}`)
  }
  expect(missing).toEqual([])
})

test("a command's page: usage, arguments, options with their choices and defaults, examples", () => {
  const { text } = help(['send'])
  expect(text).toStartWith('ethnym send\nSend the native currency or a token.')
  expect(text).toContain('Usage\n  ethnym send <amount> <to> [options]')
  expect(text).toContain('  amount  Decimal amount')
  expect(text).toContain('  --chain, -c <chain>     Chain to use')
  expect(text).toContain('One of: ethereum, arbitrum, base, sepolia, arbitrum-sepolia, base-sepolia')
  expect(text).toContain('One of: slow, normal (default), fast')
  expect(text).toContain("--wait                  Wait until it's mined (on by default; --no-wait turns it off)")
  expect(text).toContain('--password-file <file>')
  expect(text).toContain('--gas-station')
  expect(text).toContain('  ethnym send 25 alice --token USDC --chain base  Send USDC to a contact on Base')
})

test('a few-valued argument shows its values in the usage line', () => {
  expect(help(['settings', 'logs']).text).toContain('ethnym settings logs <on|off|clear>')
  expect(help(['settings', 'chain']).text).toContain('One of: ethereum, arbitrum')
})

test("a group's page lists its commands by their first sentence", () => {
  const { text } = help(['safe'])
  expect(text).toContain('  send      Send ETH or a token from a Safe\n')
  expect(text).toContain('Run ethnym help safe <command> for its options')
})

test('wide examples put their description underneath', () => {
  expect(help(['safe', 'predict']).text).toMatch(/--chain ethereum,base,arbitrum\n {6}2 out of 3, on three networks/)
})

test('lines fit the width, apart from commands and words that can’t break', () => {
  for (const width of [60, 80, 100]) {
    for (const path of [[], ...paths()]) {
      for (const line of help(path, width).text.split('\n')) {
        if (line.length <= width || line.trimStart().startsWith('ethnym ')) continue
        expect({ path, line, words: line.trim().split(' ').length }).toEqual({ path, line, words: 1 })
      }
    }
  }
})

test('an unknown command suggests the nearest one', () => {
  expect(help(['wallet', 'creat'])).toEqual({ ok: false, text: expect.stringContaining('Did you mean `ethnym help wallet create`?') })
  expect(help(['nope']).ok).toBe(false)
})

test('bold headings only with color', () => {
  expect(renderHelp(cli, [], { width: 100, color: true }).text).toContain('\x1b[1mWallets\x1b[22m')
  expect(help([]).text).not.toContain('\x1b[')
})

test('which help argv asks for', () => {
  expect(helpRequest(['help'])).toEqual([])
  expect(helpRequest(['help', 'wallet', 'create'])).toEqual(['wallet', 'create'])
  expect(helpRequest(['--help'])).toEqual([])
  expect(helpRequest(['send', '1', 'bob', '--help'])).toEqual(['send', '1', 'bob'])
  expect(helpRequest(['wallet', 'create', '--name', 'x', '-h'])).toEqual(['wallet', 'create'])
  expect(helpRequest(['balance', 'vitalik.eth'])).toBeNull()
})

describe('from the command line', () => {
  const run = (...args: string[]) => {
    const out = Bun.spawnSync(['bun', 'src/index.ts', ...args], { stdout: 'pipe', stderr: 'pipe', env: { ...process.env, ETHNYM_NO_UPDATE_CHECK: '1' } })
    return { stdout: out.stdout.toString(), stderr: out.stderr.toString(), code: out.exitCode }
  }

  test('ethnym help, --help after a command, and a bare ethnym without a terminal', () => {
    const page = run('help', 'send')
    expect(page.code).toBe(0)
    expect(page.stdout).toBe(help(['send']).text)
    expect(run('send', '0.1', 'bob', '--help').stdout).toBe(page.stdout)
    expect(run('--help').stdout).toBe(help([]).text)
    expect(run().stdout).toBe(help([]).text)
  })

  test('an unknown command fails on stderr', () => {
    const r = run('help', 'nope')
    expect(r.code).toBe(1)
    expect(r.stdout).toBe('')
    expect(r.stderr).toContain("`nope` isn't a command of ethnym.")
  })

  test("incur's built-ins keep incur's help", () => {
    expect(run('help', 'mcp').stdout).toContain('ethnym mcp')
  })
})
