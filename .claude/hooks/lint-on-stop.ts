// Stop hook: before Claude finishes, lint the whole repo (`bun run lint`, about
// 2 s). If it fails, the errors go back to Claude (stderr, exit 2) to fix. Once
// per stop: when this hook already sent Claude back (stop_hook_active), it lets
// Claude stop, so a stuck lint can't loop forever.
import { join } from 'node:path'
import { z } from 'incur'

const HookInput = z.object({ stop_hook_active: z.boolean().optional(), cwd: z.string().optional() })
const input = HookInput.parse(await Bun.stdin.json())
if (input.stop_hook_active) process.exit(0)

const project = process.env.CLAUDE_PROJECT_DIR ?? input.cwd ?? process.cwd()
const run = Bun.spawnSync([process.execPath, join(project, 'tools/lint/oxlint.ts'), '--type-aware', '--type-check'], { cwd: project })
if (run.exitCode === 0) process.exit(0)

const lines = `${run.stdout.toString()}${run.stderr.toString()}`.trim().split('\n')
const shown = lines.slice(0, 60).join('\n')
const more = lines.length > 60 ? `\n… and ${lines.length - 60} more lines: run \`bun run lint\`.` : ''
process.stderr.write(
  `\`bun run lint\` fails. Fix the errors before you finish: each message says what to do. Don't add oxlint-disable comments or loosen .oxlintrc.json without asking.\n\n${shown}${more}\n`,
)
process.exit(2)
