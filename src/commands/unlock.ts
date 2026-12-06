import { Cli, z } from 'incur'
import { isPasskeyWallet, walletLabel } from '@/lib/wallet-meta'
import { accountPrivateKey } from '../lib/account-key'
import { agentRequest, ensureAgent, unwrap } from '../lib/agent/client'
import { parseDuration } from '../lib/agent/protocol'
import { serveAgent } from '../lib/agent/server'
import { WalletError } from '../lib/errors'
import { readPassword } from '../lib/password'
import { report } from '../lib/progress'
import { listSshLinks, linkSshKey, pickSshKey, unlinkSshKey } from '../lib/ssh-link'
import { listSshIdentities } from '../lib/ssh-agent'
import { touchIdStatus } from '../lib/touchid'
import { linkTouchId, listTouchIdLinks, unlinkTouchId } from '../lib/touchid-link'
import { resolveWallet } from '../lib/wallets'
import { passwordFileOption, walletArg } from './shared'

const agentKeySchema = z.object({
  address: z.string(),
  label: z.string(),
  expiresAt: z.string().nullable().describe('When the agent forgets the key (ISO time), or null until `ethnym lock`'),
  confirm: z.boolean().describe('Each signature needs a click in a desktop dialog'),
})

const readOnly = { annotations: { readOnlyHint: true } } as const

function keyOut(key: { address: string; label: string; expiresAt: number | null; confirm: boolean }) {
  return { ...key, expiresAt: key.expiresAt === null ? null : new Date(key.expiresAt).toISOString() }
}

/** Registers unlock and lock on the root CLI, and the agent and ssh groups. */
export function registerUnlockCommands(cli: Cli.Cli) {
  cli.command('unlock', {
    description:
      'Unlock a wallet in the ethnym agent, like ssh-add: agents can then sign with it, without its password, until it expires or is locked',
    args: z.object({ wallet: walletArg }),
    options: z.object({
      for: z.string().default('1h').describe('How long to keep it unlocked: 30m, 1h, 8h, 1d. 0 means until `ethnym lock`'),
      confirm: z.boolean().optional().describe('Ask in a desktop dialog before every signature, like `ssh-add -c`'),
      passwordFile: passwordFileOption,
    }),
    output: agentKeySchema,
    examples: [
      { options: { for: '8h' }, description: 'Unlock the selected wallet for a working day' },
      { args: { wallet: 'Main' }, options: { confirm: true }, description: 'Every signature needs a click' },
    ],
    run: async ({ args, options }) => {
      const lifetimeSeconds = parseDuration(options.for)
      const { wallet } = await resolveWallet(args.wallet)
      if (isPasskeyWallet(wallet)) {
        throw new WalletError('PASSKEY_UNSUPPORTED', 'Passkey wallets only unlock in the web wallet')
      }
      const label = walletLabel(wallet)
      const password = await readPassword(options, label, wallet)
      const privateKey = await accountPrivateKey(wallet, password)
      await ensureAgent()
      report('Handing the key to the ethnym agent…')
      // The agent this command just started: telling the person to unlock would
      // ask for what they just did.
      const stopped = () =>
        new WalletError('AGENT_UNAVAILABLE', `The ethnym agent stopped before it took ${label}'s key, so nothing is unlocked`, {
          retryable: true,
          hint: '`ethnym agent status` shows whether an agent runs and what it holds. Unlocking again starts a new one.',
        })
      unwrap(
        await agentRequest({
          type: 'add',
          address: wallet.address as `0x${string}`,
          label,
          privateKey,
          lifetimeSeconds,
          confirm: options.confirm ?? false,
        }),
        stopped,
      )
      const status = unwrap(await agentRequest({ type: 'status' }), stopped)
      const key = status.keys?.find((k) => k.address.toLowerCase() === wallet.address.toLowerCase())
      if (!key) throw new WalletError('AGENT_UNAVAILABLE', 'The agent dropped the key')
      return keyOut(key)
    },
  })

  cli.command('lock', {
    description: 'Make the ethnym agent forget a wallet, or every wallet. The agent stops when it holds none',
    args: z.object({ wallet: walletArg }),
    options: z.object({ all: z.boolean().optional().describe('Forget every unlocked wallet') }),
    output: z.object({ locked: z.number() }),
    run: async ({ args, options }) => {
      const status = await agentRequest({ type: 'status' })
      if (!status?.ok) return { locked: 0 }
      const held = status.keys ?? []
      if (options.all) {
        unwrap(await agentRequest({ type: 'remove-all' }))
        return { locked: held.length }
      }
      const { wallet } = await resolveWallet(args.wallet)
      const isHeld = held.some((k) => k.address.toLowerCase() === wallet.address.toLowerCase())
      if (isHeld) unwrap(await agentRequest({ type: 'remove', address: wallet.address as `0x${string}` }))
      return { locked: isHeld ? 1 : 0 }
    },
  })

  const agent = Cli.create('agent', { description: 'The ethnym agent, which holds unlocked wallets for signing (see `ethnym unlock`)' })

  agent.command('status', {
    description: 'Whether the agent is running, and which wallets it holds and until when',
    mcp: readOnly,
    output: z.object({ running: z.boolean(), keys: z.array(agentKeySchema) }),
    run: async () => {
      const status = await agentRequest({ type: 'status' }).catch(() => undefined)
      return { running: Boolean(status?.ok), keys: status?.ok ? (status.keys ?? []).map(keyOut) : [] }
    },
  })

  agent.command('serve', {
    description: 'Run the agent in the foreground. `ethnym unlock` starts it in the background, so this is rarely needed',
    mcp: false,
    run: async () => {
      await new Promise<void>((resolve, reject) => {
        serveAgent({ onIdle: resolve }).catch(reject)
      })
      return { stopped: true }
    },
  })

  const ssh = Cli.create('ssh', {
    description:
      "Unlock wallets with a key in your ssh-agent: link once with the password, then signing works whenever that key is loaded",
  })

  ssh.command('keys', {
    description: "List the ssh-agent's keys, and which can unlock a wallet (Ed25519 and RSA)",
    mcp: readOnly,
    output: z.object({
      keys: z.array(z.object({ fingerprint: z.string(), type: z.string(), comment: z.string(), usable: z.boolean() })),
    }),
    run: async () => ({
      keys: (await listSshIdentities()).map((k) => ({ fingerprint: k.fingerprint, type: k.type, comment: k.comment, usable: k.deterministic })),
    }),
  })

  const linkSchema = z.object({
    label: z.string(),
    address: z.string(),
    createdAt: z.string(),
    key: z.object({ fingerprint: z.string(), type: z.string(), comment: z.string() }),
  })

  ssh.command('link', {
    description: "Link a wallet to an ssh-agent key. Applies to all of the wallet's accounts. Stays on this device",
    args: z.object({ wallet: walletArg }),
    options: z.object({
      key: z.string().optional().describe('Fingerprint (SHA256:…) or comment of the key. Needed when the agent has several'),
      passwordFile: passwordFileOption,
    }),
    output: linkSchema,
    run: async ({ args, options }) => {
      const { wallet } = await resolveWallet(args.wallet)
      const key = await pickSshKey(options.key)
      // Ask for the password itself, not through an existing link.
      const password = await readPassword(options, walletLabel(wallet))
      return linkSshKey(wallet, password, key)
    },
  })

  ssh.command('unlink', {
    description: "Remove a wallet's ssh-agent link. Its password still works",
    args: z.object({ wallet: walletArg }),
    output: z.object({ unlinked: z.boolean() }),
    run: async ({ args }) => ({ unlinked: await unlinkSshKey((await resolveWallet(args.wallet)).wallet) }),
  })

  ssh.command('links', {
    description: 'List wallets linked to ssh-agent keys',
    mcp: readOnly,
    output: z.object({ links: z.array(linkSchema) }),
    run: async () => ({ links: await listSshLinks() }),
  })

  const touchid = Cli.create('touchid', {
    description:
      "Unlock wallets with Touch ID (macOS): link once with the password, then a finger unlocks. The key stays in this Mac's Secure Enclave",
  })

  touchid.command('status', {
    description: 'Whether this Mac can use Touch ID with ethnym, and which wallets are linked',
    mcp: readOnly,
    output: z.object({
      available: z.boolean().describe('A Touch ID link can be made here'),
      secureEnclave: z.boolean(),
      touchId: z.enum(['ready', 'not-enrolled', 'locked', 'unavailable', 'none']),
      reason: z.string().nullable().describe("Why Touch ID can't be used, when it can't"),
      links: z.number(),
    }),
    run: async () => {
      const status = await touchIdStatus()
      return {
        available: status.available,
        secureEnclave: status.secureEnclave,
        touchId: status.touchId,
        reason: status.reason ?? null,
        links: (await listTouchIdLinks()).length,
      }
    },
  })

  const touchIdLinkSchema = z.object({
    label: z.string(),
    address: z.string(),
    allowMacPassword: z.boolean().describe("An Apple Watch or the Mac's login password can stand in for Touch ID"),
    createdAt: z.string(),
  })

  touchid.command('link', {
    description:
      "Link a wallet to Touch ID: asks for its password, then a finger once to check. Applies to all of the wallet's accounts. Stays on this Mac",
    args: z.object({ wallet: walletArg }),
    options: z.object({
      allowMacPassword: z
        .boolean()
        .optional()
        .describe("Also accept an Apple Watch or the Mac's login password, for when Touch ID can't be reached (lid closed). Off by default"),
      passwordFile: passwordFileOption,
    }),
    output: touchIdLinkSchema,
    examples: [{ args: { wallet: 'Main' }, description: 'Link Main: unlocking it then takes a finger' }],
    run: async ({ args, options, agent: forAgent, ok }) => {
      const { wallet } = await resolveWallet(args.wallet)
      // Ask for the password itself, not through an existing link.
      const password = await readPassword(options, walletLabel(wallet))
      const link = await linkTouchId(wallet, password, { allowMacPassword: options.allowMacPassword ?? false })
      // People at a terminal also get it in a sentence; agents and --json get the fields alone.
      if (forAgent) return link
      const also = link.allowMacPassword ? " (or an Apple Watch, or the Mac's password)" : ''
      const name = /\s/.test(link.label) ? JSON.stringify(link.label) : link.label
      return ok(link, {
        cta: {
          description: `Linked ${link.label} to Touch ID: a finger${also} now unlocks it.`,
          commands: [{ command: `touchid unlink ${name}`, description: 'to go back to typing the password' }],
        },
      })
    },
  })

  touchid.command('unlink', {
    description: "Remove a wallet's Touch ID link. Its password still works",
    args: z.object({ wallet: walletArg }),
    output: z.object({ unlinked: z.boolean() }),
    run: async ({ args }) => ({ unlinked: await unlinkTouchId((await resolveWallet(args.wallet)).wallet) }),
  })

  touchid.command('links', {
    description: 'List wallets linked to Touch ID',
    mcp: readOnly,
    output: z.object({ links: z.array(touchIdLinkSchema) }),
    run: async () => ({ links: await listTouchIdLinks() }),
  })

  cli.command(agent).command(ssh).command(touchid)
}
