import { rm } from 'node:fs/promises'
import { createServer, type Server, type Socket } from 'node:net'
import { type Address, bytesToHex, getAddress, hexToBytes, parseTransaction } from 'viem'
import { privateKeyToAccount } from 'viem/accounts'
import { WalletError } from '../errors'
import { agentRequest } from './client'
import { type ConfirmAnswer, CONFIRM_TIMEOUT_SECONDS, confirmOnDesktop } from './confirm'
import { describeTransaction } from './describe'
import { type AgentKey, type AgentRequest, type AgentResponse, agentSocketPath, secureSocketDir } from './protocol'

type HeldKey = AgentKey & { key: Uint8Array; timer?: ReturnType<typeof setTimeout> }

export type AgentOptions = {
  socketPath?: string
  /** Shows a confirmation; tests replace the desktop dialog. */
  confirm?: (title: string, lines: string[]) => Promise<ConfirmAnswer>
  /** Called when the last key is gone and the agent stops. */
  onIdle?: () => void
  /** How long a fresh agent waits for its first key before stopping. */
  firstKeyTimeoutMs?: number
}

/**
 * Runs the ethnym agent until its last key is locked or expires: it holds no
 * keys on disk and has nothing to do without them, so it doesn't linger.
 */
export async function serveAgent(options: AgentOptions = {}): Promise<Server> {
  const socketPath = options.socketPath ?? agentSocketPath()
  const confirm = options.confirm ?? confirmOnDesktop
  await secureSocketDir(socketPath)
  if (await agentRequest({ type: 'status' }, { socketPath })) {
    throw new WalletError('AGENT_UNAVAILABLE', 'An ethnym agent is already running')
  }
  // A socket file left by an agent that crashed.
  await rm(socketPath, { force: true })

  const keys = new Map<string, HeldKey>()
  // One dialog at a time: a queue, so prompts never stack.
  let confirmQueue: Promise<unknown> = Promise.resolve()

  const forget = (address: string) => {
    const held = keys.get(address.toLowerCase())
    if (!held) return
    held.key.fill(0)
    if (held.timer) clearTimeout(held.timer)
    keys.delete(address.toLowerCase())
    if (keys.size === 0) stop()
  }

  async function handle(request: AgentRequest): Promise<AgentResponse> {
    switch (request.type) {
      case 'status':
        return { ok: true, pid: process.pid, keys: [...keys.values()].map(({ address, label, expiresAt, confirm }) => ({ address, label, expiresAt, confirm })) }
      case 'add': {
        const key = hexToBytes(request.privateKey)
        const address = getAddress(request.address)
        if (privateKeyToAccount(bytesToHex(key)).address !== address) {
          key.fill(0)
          return { ok: false, code: 'INVALID_SECRET', message: "The key doesn't match the address" }
        }
        forget(address)
        const held: HeldKey = {
          address,
          label: request.label,
          expiresAt: request.lifetimeSeconds ? Date.now() + request.lifetimeSeconds * 1000 : null,
          confirm: request.confirm,
          key,
        }
        if (request.lifetimeSeconds) held.timer = setTimeout(() => forget(address), request.lifetimeSeconds * 1000)
        keys.set(address.toLowerCase(), held)
        clearTimeout(firstKeyTimer)
        return { ok: true }
      }
      case 'remove':
        forget(request.address)
        return { ok: true }
      case 'remove-all':
        for (const address of [...keys.keys()]) forget(address)
        return { ok: true }
      case 'sign-transaction': {
        const held = keys.get(request.address.toLowerCase())
        if (!held) return { ok: false, code: 'PASSWORD_REQUIRED', message: `${request.address} isn't unlocked in the agent` }
        const transaction = parseTransaction(request.transaction)
        if (held.confirm) {
          const lines = [`From: ${held.label}`, `       ${held.address}`, ...describeTransaction(transaction, request.hint)]
          const approved = confirmQueue.then(() => confirm('ethnym: sign this transaction?', lines))
          confirmQueue = approved.catch(() => undefined)
          let answer: ConfirmAnswer
          try {
            answer = await approved
          } catch (error) {
            const e = error as WalletError
            return { ok: false, code: e.code ?? 'CONFIRM_UNAVAILABLE', message: e.message }
          }
          if (answer === 'deny') return { ok: false, code: 'CONFIRM_DENIED', message: 'Refused at the desktop: Deny or Cancel was clicked' }
          if (answer === 'timeout') {
            return { ok: false, code: 'CONFIRM_TIMEOUT', message: `Nobody answered the desktop dialog within ${CONFIRM_TIMEOUT_SECONDS / 60} minutes` }
          }
          // The key may have been locked while the dialog was open.
          if (!keys.has(request.address.toLowerCase())) return { ok: false, code: 'PASSWORD_REQUIRED', message: 'The wallet was locked' }
        }
        const signed = await privateKeyToAccount(bytesToHex(held.key)).signTransaction(transaction)
        return { ok: true, signed }
      }
    }
  }

  const server = createServer((socket: Socket) => {
    let buffer = ''
    socket.setEncoding('utf8')
    socket.on('data', async (chunk: string) => {
      buffer += chunk
      let newline = buffer.indexOf('\n')
      while (newline >= 0) {
        const line = buffer.slice(0, newline)
        buffer = buffer.slice(newline + 1)
        let response: AgentResponse
        try {
          response = await handle(JSON.parse(line) as AgentRequest)
        } catch (error) {
          response = { ok: false, code: 'INVALID_INPUT', message: error instanceof Error ? error.message : String(error) }
        }
        if (!socket.destroyed) socket.write(`${JSON.stringify(response)}\n`)
        newline = buffer.indexOf('\n')
      }
    })
    socket.on('error', () => {})
  })

  let stopped = false
  function stop() {
    if (stopped) return
    stopped = true
    server.close()
    rm(socketPath, { force: true }).finally(() => options.onIdle?.())
  }
  // Started for an unlock that then failed: don't wait around.
  const firstKeyTimer = setTimeout(() => keys.size === 0 && stop(), options.firstKeyTimeoutMs ?? 30_000)

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(socketPath, () => resolve())
  })
  return server
}

/** For tests: the address type the agent keys by. */
export type { Address }
