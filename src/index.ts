#!/usr/bin/env bun
import cli from './cli'
import { reserveStdinForProtocol } from './lib/input'

// Three ways in:
// - `ethnym` in a terminal opens an interactive mode (the full-screen app, or the
//   menus: `ethnym settings ui` picks), and `ethnym app` / `ethnym menu` open either.
// - Everything else (subcommands, flags, pipes, agents, --mcp) is the incur CLI.
const args = process.argv.slice(2)
const terminal = Boolean(process.stdin.isTTY && process.stdout.isTTY)
const mode = args.length === 0 ? 'default' : args.length === 1 && (args[0] === 'app' || args[0] === 'menu') ? args[0] : undefined

if (terminal && mode) {
  const { loadSettings } = await import('./lib/settings-store')
  const { runInteractive } = await import('./interactive')
  await runInteractive(mode === 'default' ? ((await loadSettings()).ui ?? 'app') : mode)
} else {
  // Over MCP, stdin carries the protocol: commands must not read secrets from it.
  if (args.includes('--mcp')) {
    reserveStdinForProtocol()
    const { setActivitySource } = await import('./lib/activity-log')
    setActivitySource('mcp')
  }
  await cli.serve()
}
