#!/usr/bin/env bun
import cli from './cli'
import { reserveStdinForProtocol } from './lib/input'

// A human in a terminal with no arguments gets the interactive UI. Everything
// else (subcommands, flags, pipes, agents, --mcp) goes through the incur CLI.
// The UI is imported lazily so CLI calls don't load React and Ink.
if (process.argv.length <= 2 && process.stdin.isTTY && process.stdout.isTTY) {
  const { runTui } = await import('./tui/run')
  await runTui()
} else {
  // Over MCP, stdin carries the protocol: commands must not read secrets from it.
  if (process.argv.includes('--mcp')) reserveStdinForProtocol()
  await cli.serve()
}
