import { Cli, z } from 'incur'
import { chainNames } from './lib/chains'
import { VERSION } from './version'

// `ethnym help`, `ethnym help <command>` and `--help` after any command: our own
// layout of incur's commands. The overview groups the commands by what they're
// for; a command's page wraps each option's description under it, with its
// choices and default, at the terminal's width.

type Schema = z.ZodObject<Record<string, z.ZodType>>
type Example = { args?: Record<string, unknown>; options?: Record<string, unknown>; description?: string }
type Leaf = { description?: string; args?: Schema; options?: Schema; alias?: Record<string, string>; examples?: Example[]; hint?: string }
type Group = { _group: true; description?: string; commands: Commands }
type Alias = { _alias: true; target: string }
type Entry = Leaf | Group | Alias
type Commands = Map<string, Entry>

/** The commands the overview's Usage lines cover. */
export const USAGE_COMMANDS = ['app', 'menu', 'help']

/** incur's built-in commands, which incur documents itself. */
const BUILTINS = new Set(['completions', 'mcp', 'skills'])

/** The overview: every other top-level command, by what it's for. */
export const SECTIONS: { title: string; commands: [name: string, summary: string][] }[] = [
  {
    title: 'Wallets',
    commands: [
      ['wallet', 'Create, import, select, list, export and delete wallets'],
      ['address', "Show a wallet's address, with a QR code, to receive funds"],
    ],
  },
  {
    title: 'Balances and history',
    commands: [
      ['balance', 'ETH balance of a wallet, an address or an ENS name'],
      ['tokens', 'Token balances (ERC-20)'],
      ['nfts', 'NFTs owned (ERC-721)'],
      ['transactions', 'Transactions sent with ethnym'],
    ],
  },
  {
    title: 'Sending',
    commands: [
      ['send', 'Send ETH or a token'],
      ['message', 'Send a text message on-chain, for anyone to read'],
      ['send-nft', 'Send an NFT'],
      ['speed-up', "Resend a transaction that's taking too long, with a higher fee"],
      ['cancel', 'Stop a pending transaction, before it is mined'],
      ['sign-tx', 'Sign and send a raw transaction, given as JSON'],
      ['decode', 'Say what a contract call would do, and who reviewed that description'],
      ['broadcast', 'Send a transaction that was signed offline'],
    ],
  },
  {
    title: 'Address book and lists',
    commands: [
      ['contacts', 'Names for addresses: send to "alice" instead of 0x…'],
      ['token', "Add a token that isn't listed, to see and send it"],
      ['nft', "Add an NFT collection that isn't listed"],
    ],
  },
  {
    title: 'Smart accounts',
    commands: [
      ['safe', 'Safe accounts (multisig): several signers approve each send'],
      ['delegation', 'Make a wallet a smart account (EIP-7702), so the gas station can pay its fees'],
    ],
  },
  {
    title: 'Unlocking',
    commands: [
      ['unlock', 'Keep a wallet unlocked for a while, so agents can sign with it'],
      ['lock', 'Lock unlocked wallets again'],
      ['agent', 'The background agent that holds unlocked wallets'],
      ['touchid', 'Unlock wallets with Touch ID instead of the password (macOS)'],
      ['ssh', 'Unlock wallets with a key in your ssh-agent'],
    ],
  },
  {
    title: 'Backups',
    commands: [
      ['backup', 'Back up everything on this device to one file, and restore it'],
      ['keystore', 'Turn a secret phrase or private key into a keystore file, and back'],
      ['shamir', 'Make a wallet as Shamir shares (SLIP-39): some of them restore it'],
    ],
  },
  {
    title: 'Settings',
    commands: [
      ['settings', 'Default chain, offline mode, the gas station, logs, update checks and clear-signing reviewers'],
      ['rpc', 'Which RPC each chain uses: your own, or zxstim-rpc, free or with prepaid credits (sign in, pay, check, get the key)'],
      ['logs', 'What was done with ethnym on this device (off by default)'],
      ['update', 'Update ethnym to the latest release'],
    ],
  },
  {
    title: 'For AI agents and scripts',
    commands: [
      ['mcp add', 'Add ethnym as an MCP server to your AI agents'],
      ['skills add', "Give your AI agents ethnym's skill files"],
      ['completions', 'Tab completion for your shell: ethnym completions zsh'],
    ],
  },
]

const START: [string, string][] = [
  ['ethnym wallet create', 'Make a wallet, or bring one in: ethnym wallet import'],
  ['ethnym address', 'Your address and a QR code, to receive funds'],
  ['ethnym balance', 'Your balance (tokens: ethnym tokens)'],
  ['ethnym send 0.01 vitalik.eth', 'Send ETH to an address, an ENS name or a contact'],
]

const EVERYWHERE: [string, string][] = [
  ['--json', 'Output JSON instead of TOON (compact text). --format yaml, md or jsonl also work'],
  ['--help, -h', 'Help for any command: ethnym send --help is ethnym help send'],
  ['--version', "Show ethnym's version"],
  ['--filter-output <keys>', 'Only these output fields, e.g. --filter-output address,balance'],
  ['--schema', "A command's options and output, as JSON Schema"],
  ['--llms', 'Every command, for an AI agent to read (--llms-full adds the options)'],
  ['--mcp', 'Run as an MCP server over stdio'],
]

export type HelpStyle = { width: number; color: boolean }

/** At a terminal: its width (up to 100) and bold headings, unless NO_COLOR is set. */
export function terminalStyle(): HelpStyle {
  // Undefined, not false, when stdout is a file or a pipe, whatever its type says.
  const tty = process.stdout.isTTY ?? false
  return { width: Math.min(tty ? process.stdout.columns || 100 : 100, 100), color: tty && !process.env.NO_COLOR }
}

/**
 * The command path argv asks help for, or null when it doesn't: `ethnym help
 * wallet create` and `ethnym wallet create --help` both give ['wallet', 'create'].
 * Tokens after the command (arguments) are dropped later, by resolve().
 */
export function helpRequest(argv: string[]): string[] | null {
  if (argv[0] === 'help') return argv.slice(1).filter((a) => !a.startsWith('-'))
  if (!argv.includes('--help') && !argv.includes('-h')) return null
  const path: string[] = []
  for (const a of argv) {
    if (a.startsWith('-')) break
    path.push(a)
  }
  return path
}

/** Whether incur documents this path itself (its built-in commands). */
export function isBuiltinHelp(path: string[]): boolean {
  return BUILTINS.has(path[0] ?? '')
}

export type HelpResult = { text: string; ok: boolean }

/** The help for a command path: [] is the overview. */
export function renderHelp(cli: unknown, path: string[], style: HelpStyle = { width: 100, color: false }): HelpResult {
  const root = Cli.toCommands.get(cli as never) as unknown as Commands
  const r = resolve(root, path)
  const out = new Writer(style)
  if (r.unknown !== undefined) {
    const where = r.path.length ? `ethnym ${r.path.join(' ')}` : 'ethnym'
    const near = closest(r.unknown, [...visible(r.commands).keys()])
    out.line(`\`${r.unknown}\` isn't a command of ${where}.${near ? ` Did you mean \`ethnym help ${[...r.path, near].join(' ')}\`?` : ''}`)
    out.line(`Run \`ethnym help${r.path.length ? ` ${r.path.join(' ')}` : ''}\` to see them all.`)
    return { text: out.text(), ok: false }
  }
  if (!r.entry) overview(out)
  else if ('_group' in r.entry) group(out, r.path, r.entry)
  else leaf(out, r.path, r.entry as Leaf)
  return { text: out.text(), ok: true }
}

function resolve(root: Commands, tokens: string[]) {
  let commands = root
  let entry: Entry | null = null
  const path: string[] = []
  for (const token of tokens) {
    if (entry && !('_group' in entry)) break
    let next = commands.get(token)
    if (next && '_alias' in next) next = commands.get(next.target)
    if (!next) return { path, entry, commands, unknown: token }
    path.push(token)
    entry = next
    if ('_group' in next) commands = next.commands
  }
  return { path, entry, commands, unknown: undefined }
}

function visible(commands: Commands): Map<string, Leaf | Group> {
  return new Map([...commands].filter((e): e is [string, Leaf | Group] => !('_alias' in e[1])))
}

function overview(out: Writer) {
  out.heading(`ethnym ${VERSION}`)
  out.wrap('The ETHnym wallet for the terminal, for people and for AI agents.')
  out.section('Usage', [
    ['ethnym', 'Open the app, or the menus after ethnym settings ui menu'],
    ['ethnym app, ethnym menu', 'Open the app, or the menus'],
    ['ethnym <command> [options]', 'Run one command, from the lists below'],
    ['ethnym help <command>', 'What a command does, and its options'],
  ])
  out.section('Get started', START, { max: 30 })
  const width = Math.max(...SECTIONS.flatMap((s) => s.commands.map(([name]) => name.length)))
  for (const s of SECTIONS) out.section(s.title, s.commands, { width })
  out.section('Options for every command', EVERYWHERE)
  out.blank()
  out.wrap(`Chains: ${chainNames.join(', ')}. Pick one with --chain, or set the default: ethnym settings chain base.`)
  out.blank()
  out.wrap('Run ethnym help <command> to see what a command does and its options, e.g. ethnym help send or ethnym help wallet create.')
}

function group(out: Writer, path: string[], entry: Group) {
  out.heading(`ethnym ${path.join(' ')}`)
  if (entry.description) out.wrap(entry.description)
  out.section(
    'Commands',
    [...visible(entry.commands)].map(([name, e]) => [name, firstSentence(e.description ?? '')]),
  )
  const first = [...visible(entry.commands).keys()][0]
  out.blank()
  out.wrap(`Run ethnym help ${path.join(' ')} <command> for its options${first ? `, e.g. ethnym help ${path.join(' ')} ${first}` : ''}.`)
}

function leaf(out: Writer, path: string[], cmd: Leaf) {
  const name = `ethnym ${path.join(' ')}`
  out.heading(name)
  if (cmd.description) out.wrap(cmd.description)

  const args = Object.entries<z.ZodType>(cmd.args?.shape ?? {})
  const options = Object.entries<z.ZodType>(cmd.options?.shape ?? {})
  const synopsis = [name, ...args.map(([key, schema]) => argLabel(key, schema)), ...(options.length ? ['[options]'] : [])]
  out.section('Usage', [[synopsis.join(' '), '']])

  if (args.length) {
    out.section(
      'Arguments',
      args.map(([key, schema]) => {
        const values = choices(schema)
        const shown = values && values.length <= 4
        return [kebab(key), describe(schema), values && !shown ? [`One of: ${values.join(', ')}`] : []]
      }),
    )
  }
  if (options.length) {
    out.section(
      'Options',
      options.map(([key, schema]) => {
        const flag = kebab(key)
        const short = cmd.alias?.[key]
        const inner = unwrap(schema)
        const value = inner instanceof z.ZodBoolean ? '' : ` <${placeholder(key, schema)}>`
        const values = choices(schema)
        const fallback = defaultOf(schema)
        const notes: string[] = []
        // The default is marked among the choices, or said after the text.
        if (values) notes.push(`One of: ${values.map((v) => (v === String(fallback) ? `${v} (default)` : v)).join(', ')}`)
        let text = describe(schema)
        if (inner instanceof z.ZodBoolean) {
          if (fallback === true && !text.includes(`--no-${flag}`)) text = `${text} (on by default; --no-${flag} turns it off)`
        } else if (fallback !== undefined && fallback !== '' && !values && !/default/i.test(text)) {
          text = `${text} (default: ${fallback})`
        }
        if (inner instanceof z.ZodArray && !/repeat/i.test(text)) text = sentence(text, 'Repeat it for more than one.')
        return [`--${flag}${short ? `, -${short}` : ''}${value}`, text, notes]
      }),
    )
  }
  const examples = cmd.examples ?? []
  if (examples.length) {
    const rows: Row[] = examples.map((ex) => [[name, ...exampleWords(ex)].join(' '), ex.description ?? ''])
    // Descriptions beside the examples when each fits on its line, or else under them.
    const widest = Math.max(...rows.map(([left]) => left.length))
    if (rows.every(([, text]) => 2 + widest + 2 + text.length <= out.width)) out.section('Examples', rows, { width: widest, max: widest })
    else out.stacked('Examples', rows)
  }
  if (cmd.hint) {
    out.blank()
    out.wrap(cmd.hint)
  }
  out.blank()
  out.wrap('Add --json for JSON output. ethnym help lists every command, and the options for all of them.')
}

function argLabel(key: string, schema: z.ZodType): string {
  const values = choices(schema)
  const label = values && values.length <= 4 ? values.join('|') : kebab(key)
  const variadic = unwrap(schema) instanceof z.ZodArray ? '...' : ''
  return isOptional(schema) ? `[${label}${variadic}]` : `<${label}${variadic}>`
}

const PLACEHOLDERS: Record<string, string> = {
  rpc: 'url',
  passwordFile: 'file',
  keystore: 'file',
  out: 'path',
  outDir: 'folder',
  for: 'time',
  default: 'button',
  message: 'text',
  replace: 'hash',
  vanityPrefix: 'hex',
  vanitySuffix: 'hex',
  saltNonce: 'number',
  owner: 'signer',
  deploy: 'chain',
  shares: 'MofN',
  group: 'name:MofN',
  executor: 'wallet',
  key: 'key',
  tags: 'tags',
  gas: 'limit',
  maxFee: 'gwei',
  priorityFee: 'gwei',
}

function placeholder(key: string, schema: z.ZodType): string {
  if (PLACEHOLDERS[key]) return PLACEHOLDERS[key]
  if (unwrap(schema) instanceof z.ZodNumber) return key === 'chain' ? 'chain-id' : 'n'
  return kebab(key)
}

function exampleWords(ex: Example): string[] {
  const words = Object.values(ex.args ?? {}).map((v) => quote(String(v)))
  for (const [key, value] of Object.entries(ex.options ?? {})) {
    if (value === true) words.push(`--${kebab(key)}`)
    else if (value === false) words.push(`--no-${kebab(key)}`)
    else words.push(`--${kebab(key)}`, quote(String(value)))
  }
  return words
}

/** A shell word: as it is, in single quotes, or in double quotes when it holds a single quote. */
function quote(s: string): string {
  if (/^[\w@%+=:,./-]+$/.test(s)) return s
  if (!s.includes("'")) return `'${s}'`
  if (!/["$`\\!]/.test(s)) return `"${s}"`
  return `'${s.replaceAll("'", "'\\''")}'`
}

/** A description's first sentence, for a list: up to a period followed by a capital or a backtick. */
function firstSentence(text: string): string {
  return text.split(/\.\s+(?=[A-Z`])/)[0]!.replace(/\.$/, '')
}
const kebab = (key: string) => key.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`)
const sentence = (text: string, more: string) => (text ? `${/[.!?]$/.test(text) ? text : `${text}.`} ${more}` : more)

function describe(schema: z.ZodType): string {
  return schema.description ?? unwrap(schema).description ?? ''
}

function unwrap(schema: z.ZodType): z.ZodType {
  if (schema instanceof z.ZodOptional || schema instanceof z.ZodNullable) return unwrap(schema.unwrap() as z.ZodType)
  if (schema instanceof z.ZodDefault) return unwrap(schema.removeDefault() as z.ZodType)
  return schema
}

function isOptional(schema: z.ZodType): boolean {
  return schema instanceof z.ZodOptional || schema instanceof z.ZodDefault
}

/** An option's default as help shows it (a list joined with commas), or undefined for none or an empty list. */
function defaultOf(schema: z.ZodType): string | number | boolean | undefined {
  if (schema instanceof z.ZodOptional) return defaultOf(schema.unwrap() as z.ZodType)
  if (!(schema instanceof z.ZodDefault)) return undefined
  // A getter: it calls a default given as a function.
  const value = schema.def.defaultValue
  if (Array.isArray(value)) return value.length ? value.join(',') : undefined
  return typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean' ? value : undefined
}

function choices(schema: z.ZodType): string[] | undefined {
  const inner = unwrap(schema)
  const item = inner instanceof z.ZodArray ? unwrap(inner.element as z.ZodType) : inner
  if (item instanceof z.ZodEnum) return Object.values(item.enum).map(String)
  if (item instanceof z.ZodUnion) {
    const options = item.options as z.ZodType[]
    if (options.every((o) => o instanceof z.ZodLiteral)) return options.map((o) => String(o.value))
  }
  return undefined
}

/** The nearest name, for a typo: at most two edits away, or the only one it starts. */
function closest(word: string, names: string[]): string | undefined {
  const starts = names.filter((n) => n.startsWith(word))
  if (starts.length === 1) return starts[0]
  let best: string | undefined
  let bestDistance = 3
  for (const n of names) {
    const d = distance(word, n)
    if (d < bestDistance) [best, bestDistance] = [n, d]
  }
  return best
}

function distance(a: string, b: string): number {
  const row = Array.from({ length: b.length + 1 }, (_, i) => i)
  for (let i = 1; i <= a.length; i++) {
    let prev = row[0]!
    row[0] = i
    for (let j = 1; j <= b.length; j++) {
      const next = Math.min(row[j]! + 1, row[j - 1]! + 1, prev + (a[i - 1] === b[j - 1] ? 0 : 1))
      prev = row[j]!
      row[j] = next
    }
  }
  return row[b.length]!
}

type Row = [left: string, right: string, notes?: string[]]

/** Lines at a width: headings, wrapped paragraphs, and two-column rows. */
class Writer {
  private lines: string[] = []
  constructor(private style: HelpStyle) {}

  text(): string {
    return `${this.lines.join('\n').replace(/\n{3,}/g, '\n\n').trim()}\n`
  }
  line(text: string) {
    this.lines.push(text)
  }
  blank() {
    this.lines.push('')
  }
  heading(text: string) {
    this.lines.push(this.bold(text))
  }
  wrap(text: string, indent = 0) {
    for (const l of wrap(text, this.style.width - indent)) this.lines.push(' '.repeat(indent) + l)
  }

  get width() {
    return this.style.width
  }

  /**
   * A titled list. The left column fits its longest entry (or `width`), up to
   * `max` (28) characters; a longer entry puts its text on the next line.
   */
  section(title: string, rows: Row[], column_: { width?: number; max?: number } = {}) {
    this.blank()
    this.heading(title)
    const column = Math.min(column_.width ?? Math.max(...rows.map(([left]) => left.length)), column_.max ?? 28)
    const indent = 2 + column + 2
    const room = Math.max(this.style.width - indent, 24)
    for (const [left, right, notes = []] of rows) {
      const body = [...(right ? wrap(right, room) : []), ...notes.flatMap((n) => wrap(n, room).map((l) => this.dim(l)))]
      if (left.length > column && body.length) {
        this.lines.push(`  ${left}`)
        for (const l of body) this.lines.push(' '.repeat(indent) + l)
        continue
      }
      this.lines.push(body.length ? `  ${left.padEnd(column)}  ${body[0]}` : `  ${left}`)
      for (const l of body.slice(1)) this.lines.push(' '.repeat(indent) + l)
    }
  }

  /** A titled list with each entry's text on the lines under it. */
  stacked(title: string, rows: Row[]) {
    this.blank()
    this.heading(title)
    for (const [left, right] of rows) {
      this.lines.push(`  ${left}`)
      if (right) this.wrap(right, 6)
    }
  }

  private bold(s: string) {
    return this.style.color ? `\x1b[1m${s}\x1b[22m` : s
  }
  private dim(s: string) {
    return this.style.color ? `\x1b[2m${s}\x1b[22m` : s
  }
}

function wrap(text: string, width: number): string[] {
  const lines: string[] = []
  for (const paragraph of text.split('\n')) {
    let line = ''
    for (const word of paragraph.split(/ +/)) {
      if (line && line.length + 1 + word.length > width) {
        lines.push(line)
        line = word
      } else line = line ? `${line} ${word}` : word
    }
    lines.push(line)
  }
  return lines
}
