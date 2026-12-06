import { describe, expect, test } from 'bun:test'
import { z } from 'incur'
import { base } from 'viem/chains'
import cli from '../src/cli'
import { mockRpc, parseJson, VITALIK, useTempHome } from './helpers'

useTempHome()

async function run(argv: string[]) {
  let stdout = ''
  let code = 0
  await cli.serve(argv, {
    stdout: (s) => {
      stdout += s
    },
    exit: (c) => {
      code = c
    },
  })
  return { stdout, code }
}

describe('ethnym balance', () => {
  test('prints JSON for agents', async () => {
    const rpc = mockRpc({ chainId: base.id, wei: 42n })
    try {
      const { stdout, code } = await run(['balance', VITALIK, '--chain', 'base', '--rpc', rpc.url, '--json'])
      expect(code).toBe(0)
      expect(JSON.parse(stdout)).toMatchObject({ address: VITALIK, chain: 'base', wei: '42' })
    } finally {
      await rpc.stop()
    }
  })

  test('returns a coded error and exits 1 on bad input', async () => {
    const { stdout, code } = await run(['balance', 'nope', '--json'])
    expect(code).toBe(1)
    expect(JSON.parse(stdout)).toMatchObject({ code: 'INVALID_TARGET', retryable: false })
  })

  test('rejects an unknown chain', async () => {
    const { code } = await run(['balance', VITALIK, '--chain', 'solana', '--json'])
    expect(code).toBe(1)
  })
})

test('--llms describes the balance command for agents', async () => {
  const { stdout } = await run(['--llms', '--format', 'json'])
  const manifest = parseJson(stdout, z.object({ commands: z.array(z.object({ name: z.string() })) }))
  expect(manifest.commands.map((c) => c.name)).toContain('balance')
})
