import { createHash } from 'node:crypto'
import { connect } from 'node:net'
import { WalletError } from './errors'

// A minimal ssh-agent client (draft-miller-ssh-agent): list identities and ask
// for a signature. ethnym never sees an SSH private key, only signatures.

const SSH_AGENT_FAILURE = 5
const SSH_AGENTC_REQUEST_IDENTITIES = 11
const SSH_AGENT_IDENTITIES_ANSWER = 12
const SSH_AGENTC_SIGN_REQUEST = 13
const SSH_AGENT_SIGN_RESPONSE = 14
/** Sign with rsa-sha2-256 rather than SHA-1 ssh-rsa. */
const SSH_AGENT_RSA_SHA2_256 = 2

export type SshIdentity = {
  /** The public key blob, as the agent identifies the key. */
  blob: Bytes
  /** "ssh-ed25519", "ssh-rsa", "ecdsa-sha2-nistp256", "sk-ssh-ed25519@openssh.com"… */
  type: string
  comment: string
  /** "SHA256:…", as `ssh-add -l` prints it. */
  fingerprint: string
  /**
   * Whether its signatures are the same every time, which deriving a key needs:
   * Ed25519 and RSA (PKCS#1 v1.5) are. ECDSA signatures are random, and
   * security-key (sk-) signatures include a counter.
   */
  deterministic: boolean
}

type Bytes = Uint8Array<ArrayBuffer>

function encodeString(bytes: Uint8Array): Bytes {
  const out = new Uint8Array(4 + bytes.length)
  new DataView(out.buffer).setUint32(0, bytes.length)
  out.set(bytes, 4)
  return out
}

function concat(...parts: Uint8Array[]): Bytes {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0))
  let offset = 0
  for (const part of parts) {
    out.set(part, offset)
    offset += part.length
  }
  return out
}

class Reader {
  private offset = 0
  constructor(private readonly bytes: Bytes) {}
  uint32(): number {
    const value = new DataView(this.bytes.buffer, this.bytes.byteOffset).getUint32(this.offset)
    this.offset += 4
    return value
  }
  byte(): number {
    return this.bytes[this.offset++] ?? 0
  }
  string(): Bytes {
    const length = this.uint32()
    const value = this.bytes.slice(this.offset, this.offset + length)
    this.offset += length
    return value
  }
}

/**
 * Where the ssh-agent listens: SSH_AUTH_SOCK, which OpenSSH, 1Password,
 * Bitwarden, KeePassXC, gpg-agent and Secretive all set, or on Windows the
 * built-in OpenSSH agent's named pipe when the variable isn't set.
 */
export function sshAgentSocket(): string | undefined {
  if (process.env.SSH_AUTH_SOCK) return process.env.SSH_AUTH_SOCK
  if (process.platform === 'win32') return WINDOWS_OPENSSH_AGENT
  return undefined
}

/** The pipe Windows' "OpenSSH Authentication Agent" service listens on: \\.\pipe\openssh-ssh-agent. */
export const WINDOWS_OPENSSH_AGENT = String.raw`\\.\pipe\openssh-ssh-agent`

/** One request and its reply, each framed by a 4-byte length. */
function exchange(message: Uint8Array, socketPath = sshAgentSocket()): Promise<Bytes> {
  if (!socketPath) {
    throw new WalletError('SSH_AGENT_UNAVAILABLE', 'No ssh-agent is running (SSH_AUTH_SOCK is not set)', {
      hint: 'Start one with `eval "$(ssh-agent)"` and add a key with `ssh-add`.',
    })
  }
  return new Promise((resolve, reject) => {
    const socket = connect(socketPath)
    let buffer: Bytes = new Uint8Array(0)
    const timer = setTimeout(() => {
      socket.destroy()
      reject(new WalletError('SSH_AGENT_UNAVAILABLE', "The ssh-agent didn't answer", { retryable: true }))
    }, 60_000)
    socket.on('connect', () => socket.write(concat(encodeString(message))))
    socket.on('data', (chunk: Buffer) => {
      buffer = concat(buffer, new Uint8Array(chunk))
      if (buffer.length < 4) return
      const length = new DataView(buffer.buffer).getUint32(0)
      if (buffer.length < 4 + length) return
      clearTimeout(timer)
      socket.destroy()
      resolve(buffer.slice(4, 4 + length))
    })
    socket.on('error', (error) => {
      clearTimeout(timer)
      reject(
        new WalletError('SSH_AGENT_UNAVAILABLE', `Can't reach the ssh-agent: ${error.message}`, {
          hint:
            process.platform === 'win32'
              ? 'Start the "OpenSSH Authentication Agent" service, or set SSH_AUTH_SOCK to your agent.'
              : 'Check SSH_AUTH_SOCK, and that the agent is running.',
        }),
      )
    })
  })
}

export function fingerprint(blob: Uint8Array): string {
  return `SHA256:${createHash('sha256').update(blob).digest('base64').replace(/=+$/, '')}`
}

export async function listSshIdentities(socketPath?: string): Promise<SshIdentity[]> {
  const reply = new Reader(await exchange(new Uint8Array([SSH_AGENTC_REQUEST_IDENTITIES]), socketPath))
  if (reply.byte() !== SSH_AGENT_IDENTITIES_ANSWER) throw new WalletError('SSH_AGENT_UNAVAILABLE', "The ssh-agent couldn't list its keys")
  const count = reply.uint32()
  const identities: SshIdentity[] = []
  for (let i = 0; i < count; i++) {
    const blob = reply.string()
    const comment = new TextDecoder().decode(reply.string())
    const type = new TextDecoder().decode(new Reader(blob).string())
    identities.push({
      blob,
      type,
      comment,
      fingerprint: fingerprint(blob),
      deterministic: type === 'ssh-ed25519' || type === 'ssh-rsa',
    })
  }
  return identities
}

/** Asks the ssh-agent to sign `data` with a key. Returns the raw signature bytes. */
export async function sshSign(identity: SshIdentity, data: Uint8Array, socketPath?: string): Promise<Bytes> {
  const flags = new Uint8Array(4)
  if (identity.type === 'ssh-rsa') new DataView(flags.buffer).setUint32(0, SSH_AGENT_RSA_SHA2_256)
  const reply = new Reader(
    await exchange(concat(new Uint8Array([SSH_AGENTC_SIGN_REQUEST]), encodeString(identity.blob), encodeString(data), flags), socketPath),
  )
  const kind = reply.byte()
  if (kind === SSH_AGENT_FAILURE) {
    throw new WalletError('SSH_KEY_NOT_FOUND', `The ssh-agent wouldn't sign with ${identity.fingerprint}`, {
      hint: 'It may need confirming, or the key was removed. Check `ssh-add -l`.',
    })
  }
  if (kind !== SSH_AGENT_SIGN_RESPONSE) throw new WalletError('SSH_AGENT_UNAVAILABLE', 'Unexpected reply from the ssh-agent')
  // The signature is a string holding the algorithm name and the signature bytes.
  const signature = new Reader(reply.string())
  signature.string()
  return signature.string()
}
