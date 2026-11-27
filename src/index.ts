#!/usr/bin/env bun
import cli from './cli'

// A human in a terminal with no arguments gets the interactive UI. Everything
// else (subcommands, flags, pipes, agents, --mcp) goes through the incur CLI.
// The UI is imported lazily so CLI calls don't load React and Ink.
if (process.argv.length <= 2 && process.stdin.isTTY && process.stdout.isTTY) {
  const { runTui } = await import('./tui/run')
  await runTui()
} else {
  await cli.serve()
}
