#!/usr/bin/env bun
import { rmSync, writeSync } from 'node:fs'
import cli from './cli'
import { helpRequest, isBuiltinHelp, renderHelp, terminalStyle } from './help'
import { reserveStdinForProtocol } from './lib/input'

// The daily update check, started by checkInBackground() (lib/update.ts) as a
// process of its own: it asks GitHub, remembers the answer and exits.
if (process.env.ETHNYM_UPDATE_CHECK_ONLY === '1') {
  const { runBackgroundCheck } = await import('./lib/update')
  await runBackgroundCheck()
  process.exit(0)
}

// Windows can't replace a running .exe, so `ethnym update` renamed the old one.
if (process.platform === 'win32') {
  try {
    rmSync(`${process.execPath}.old`, { force: true })
  } catch {}
}

// Three ways in:
// - `ethnym` in a terminal opens an interactive mode (the full-screen app, or the
//   menus: `ethnym settings ui` picks), and `ethnym app` / `ethnym menu` open either.
// - Everything else (subcommands, flags, pipes, agents, --mcp) is the incur CLI.
const args = process.argv.slice(2)
const terminal = Boolean(process.stdin.isTTY && process.stdout.isTTY)
// No update notice for these: they say what they say and nothing else.
const QUIET = new Set(['help', 'update', '--version', '-v', '--help', '-h', '--llms', '--llms-full', 'completions', 'skills', 'mcp'])
const mode = args.length === 0 ? 'default' : args.length === 1 && (args[0] === 'app' || args[0] === 'menu') ? args[0] : undefined
// `ethnym help …`, `--help` after any command, and a bare `ethnym` without a
// terminal show src/help.ts's pages. incur documents its own built-ins (mcp, skills, completions).
const helpPath = helpRequest(args) ?? (mode === 'default' && !terminal ? [] : null)

if (helpPath && !isBuiltinHelp(helpPath)) {
  const { text, ok } = renderHelp(cli, helpPath, terminalStyle())
  ;(ok ? process.stdout : process.stderr).write(text)
  process.exitCode = ok ? 0 : 1
} else if (helpPath && args[0] === 'help') {
  await cli.serve([...helpPath, '--help'])
} else if (terminal && mode) {
  const { loadSettings } = await import('./lib/settings-store')
  const { runInteractive } = await import('./interactive')
  await runInteractive(mode === 'default' ? ((await loadSettings()).ui ?? 'app') : mode)
} else {
  // Over MCP, stdin carries the protocol: commands must not read secrets from it.
  if (args.includes('--mcp')) {
    reserveStdinForProtocol()
    const { setLogSource } = await import('./lib/logs')
    setLogSource('mcp')
  } else if (process.stdout.isTTY && process.stderr.isTTY && !process.env.ETHNYM_NO_UPDATE_CHECK && !QUIET.has(args[0] ?? '')) {
    // For people at a terminal: after the command, a line when a newer release is out.
    const { checkInBackground, updateNotice } = await import('./lib/update')
    const notice = updateNotice()
    if (notice) {
      process.once('exit', () => {
        try {
          writeSync(2, `\n${notice}\n`)
        } catch {}
      })
    }
    await checkInBackground()
  }
  await cli.serve()
}
