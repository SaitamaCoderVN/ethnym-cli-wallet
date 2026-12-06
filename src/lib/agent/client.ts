import { connect } from 'node:net'
import { WalletError } from '../errors'
import { report } from '../progress'
import { type AgentRequest, type AgentResponse, agentSocketPath } from './protocol'

/**
 * Sends one request to the ethnym agent. Resolves undefined when no agent is
 * running (no socket, or nothing listening on it).
 */
export function agentRequest(
  request: AgentRequest,
  { socketPath, timeoutMs = 5_000 }: { socketPath?: string; timeoutMs?: number } = {},
): Promise<AgentResponse | undefined> {
  let path: string
  try {
    path = socketPath ?? agentSocketPath()
  } catch {
    return Promise.resolve(undefined)
  }
  return new Promise((resolve, reject) => {
    const socket = connect(path)
    let buffer = ''
    let settled = false
    const finish = (value: AgentResponse | undefined, error?: Error) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      socket.destroy()
      if (error) reject(error)
      else resolve(value)
    }
    // A signature with --confirm waits for the person at the desktop.
    const timer = setTimeout(
      () => finish(undefined, new WalletError('AGENT_UNAVAILABLE', "The ethnym agent didn't answer", { retryable: true })),
      timeoutMs,
    )
    socket.setEncoding('utf8')
    socket.on('connect', () => socket.write(`${JSON.stringify(request)}\n`))
    socket.on('data', (chunk: string) => {
      buffer += chunk
      const newline = buffer.indexOf('\n')
      if (newline >= 0) finish(JSON.parse(buffer.slice(0, newline)) as AgentResponse)
    })
    socket.on('error', (error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT' || error.code === 'ECONNREFUSED') finish(undefined)
      else finish(undefined, error)
    })
  })
}

/**
 * Throws the agent's coded error, or returns the successful response. `gone`
 * is the error when no agent answers: by default, that nothing is unlocked.
 */
export function unwrap(
  response: AgentResponse | undefined,
  gone = () => new WalletError('AGENT_UNAVAILABLE', 'The ethnym agent is not running', { hint: 'Run `ethnym unlock` in a terminal.' }),
): Extract<AgentResponse, { ok: true }> {
  if (!response) throw gone()
  if (!response.ok) throw new WalletError(response.code, response.message)
  return response
}

/**
 * Starts the agent in the background if it isn't running: this same program
 * with `agent serve`, detached so it outlives the command that started it.
 */
export async function ensureAgent(): Promise<void> {
  if (await agentRequest({ type: 'status' })) return
  report('Starting the ethnym agent…')
  const embedded = Bun.main.includes('$bunfs') || Bun.main.includes('~BUN')
  const command = embedded ? [process.execPath, 'agent', 'serve'] : [process.execPath, Bun.main, 'agent', 'serve']
  const child = Bun.spawn(command, { stdin: 'ignore', stdout: 'ignore', stderr: 'ignore', detached: true } as Parameters<typeof Bun.spawn>[1])
  child.unref()
  for (let i = 0; i < 50; i++) {
    await Bun.sleep(100)
    if (await agentRequest({ type: 'status' })) return
  }
  throw new WalletError('AGENT_UNAVAILABLE', "The ethnym agent didn't start", { retryable: true })
}
