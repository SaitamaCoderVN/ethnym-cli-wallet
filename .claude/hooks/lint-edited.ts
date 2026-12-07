// PostToolUse hook (Edit|Write|MultiEdit): lints the file Claude just changed,
// type-aware (about 0.3 s a file), and hands any errors back to Claude by
// printing them to stderr and exiting 2.
import { existsSync } from 'node:fs'
import { extname, isAbsolute, join, relative } from 'node:path'
import { z } from 'incur'

const HookInput = z.object({ tool_input: z.object({ file_path: z.string().optional() }).optional(), cwd: z.string().optional() })
const input = HookInput.parse(await Bun.stdin.json())
const project = process.env.CLAUDE_PROJECT_DIR ?? input.cwd ?? process.cwd()
const path = input.tool_input?.file_path
if (!path || !['.ts', '.tsx', '.js', '.jsx'].includes(extname(path))) process.exit(0)

const file = relative(project, isAbsolute(path) ? path : join(project, path))
// Dependencies aren't ours to lint (`bun run lint` skips them); a `bun patch` edits them in place.
if (file.startsWith('..') || file.split(/[\\/]/).includes('node_modules') || !existsSync(join(project, file))) process.exit(0)

const run = Bun.spawnSync([process.execPath, join(project, 'tools/lint/oxlint.ts'), '--type-aware', file], { cwd: project })
if (run.exitCode === 0) process.exit(0)

const output = `${run.stdout.toString()}${run.stderr.toString()}`.trim()
process.stderr.write(
  `oxlint found errors in ${file}. Each message says what to do: fix the cause. Don't add oxlint-disable comments or loosen .oxlintrc.json without asking.\n\n${output}\n`,
)
process.exit(2)
