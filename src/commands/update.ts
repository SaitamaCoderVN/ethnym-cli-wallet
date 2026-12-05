import type { Cli } from 'incur'
import { z } from 'incur'
import { applyUpdate, checkForUpdate, NPM_UPDATE, REPO } from '../lib/update'
import { confirmOrYes } from './shared'

export function registerUpdateCommands(cli: Cli.Cli<any, any, any>) {
  cli.command('update', {
    description: `Update ethnym to the latest release from github.com/${REPO}: checks the download against the release's SHA256SUMS and, when the GitHub CLI (gh) is logged in, its build provenance, runs it once, then replaces this binary. ETHNYM_VERIFY=strict requires the provenance check. --check only says whether there's a newer release. npm installs update with \`${NPM_UPDATE}\``,
    options: z.object({
      check: z.boolean().optional().describe("Only check: don't install"),
      yes: z.boolean().optional().describe("Don't ask before installing. Required without a terminal"),
    }),
    alias: { yes: 'y' },
    output: z.object({
      current: z.string().describe('The version running now'),
      latest: z.string().nullable().describe('The latest release, or null when none is published'),
      updateAvailable: z.boolean(),
      install: z.enum(['binary', 'npm', 'source']).describe('How this ethnym was installed, which says how it updates'),
      updated: z.boolean(),
      path: z.string().nullable().describe('The binary that was replaced'),
      provenance: z.enum(['verified', 'not-checked']).nullable().describe('Whether gh verified the build provenance'),
      note: z.string().nullable(),
    }),
    run: async ({ options }) => {
      const check = await checkForUpdate()
      const base = {
        current: check.current,
        latest: check.latest?.version ?? null,
        updateAvailable: check.newer,
        install: check.install.kind,
        updated: false,
        path: null,
        provenance: null,
      }
      if (!check.newer) return { ...base, note: check.latest ? `ethnym ${check.current} is the latest release` : 'No release is published yet' }
      if (options.check) {
        return { ...base, note: `ethnym ${check.latest!.version} is out. Update with \`${check.install.kind === 'npm' ? NPM_UPDATE : 'ethnym update'}\`.` }
      }
      await confirmOrYes(`Update ethnym ${check.current} to ${check.latest!.version}?`, options.yes)
      const done = await applyUpdate(check)
      return {
        ...base,
        updated: true,
        path: done.path,
        provenance: done.provenance,
        note: done.agentRunning
          ? `The ethnym agent is still running ${done.from}: it runs ${done.to} once it stops (\`ethnym lock --all\`) and you unlock again.`
          : done.provenance === 'verified'
            ? null
            : 'Provenance not checked: install the GitHub CLI (gh) and log in to check it.',
      }
    },
  })
}
