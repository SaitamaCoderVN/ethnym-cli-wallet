// `ethnym decode`: what a contract call does, by clear signing
// (lib/clear-signing.ts), before anything signs it.
import { type Cli, z } from 'incur'
import { decodeCall } from '../lib/clear-signing'
import { explained, said } from './explain'
import { chainFrom, chainOption } from './shared'

const field = z.object({
  label: z.string(),
  value: z.string().describe('As the description formats it: amounts with their token, dates, names'),
  group: z.string().optional().describe('The heading it is under, for grouped fields and list items'),
  address: z.string().optional().describe('The full address behind a name'),
  token: z.string().optional().describe('The token contract behind an amount'),
  warning: z.string().optional(),
  call: z.unknown().optional().describe('A call this one makes, described the same way'),
})

export function registerDecodeCommands(cli: Cli.Cli) {
  cli.command('decode', {
    description:
      "Say what a contract call would do, before signing it: by its ERC-7730 description in the Ethereum Foundation's clear-signing registry, and who reviewed that description. A copy of the registry ships with ethnym, so the call stays on this device; only token details and a check that no reviewer withdrew a review go to the RPC. sign-tx, speed-up, Safe proposals and the agent's dialogs describe calls the same way",
    args: z.object({
      to: z.string().describe('The contract the call goes to (0x…)'),
      data: z.string().describe("The call's data: 0x, the function selector, then its arguments"),
    }),
    options: z.object({
      chain: chainOption,
      value: z.string().optional().describe('ETH sent with the call, in wei (default: 0)'),
    }),
    mcp: { annotations: { readOnlyHint: true } },
    output: z.object({
      described: z.boolean().describe('Whether a description matched the call'),
      why: z.string().nullable().describe("Why not, when it isn't described"),
      trust: z
        .enum(['reviewed', 'standard', 'unreviewed'])
        .nullable()
        .describe(
          "reviewed: a reviewer you trust attested the description (`ethnym settings reviewers list`). standard: the standard description of a token or NFT on ethnym's lists. unreviewed: anyone could have written it",
        ),
      reviewedBy: z.array(z.object({ address: z.string(), name: z.string() })),
      function: z.string().nullable().describe('The function called, as its description names it'),
      args: z.record(z.string(), z.unknown()).nullable().describe('Its arguments, decoded: integers as decimal strings'),
      intent: z.string().nullable(),
      sentence: z.string().nullable().describe('The whole call in one sentence, when the description has one'),
      fields: z.array(field),
      contract: z.object({ name: z.string().nullable(), owner: z.string().nullable(), url: z.string().nullable() }).nullable(),
      descriptor: z
        .object({ path: z.string(), hash: z.string(), commit: z.string() })
        .nullable()
        .describe('The description in the registry: its file, its ERC-8176 hash, and the registry commit ethnym ships'),
      warnings: z.array(z.string()),
      lines: z.array(z.string()).describe('What a review screen shows for the call'),
    }),
    run: explained(async ({ args, options }) => {
      const { result, lines } = await decodeCall(await chainFrom(options.chain), args.to, args.data, options.value)
      const d = result.described
      const data = {
        described: d !== null,
        why: d ? null : result.why,
        trust: d?.trust ?? null,
        reviewedBy: d?.reviewedBy ?? [],
        function: d?.function ?? null,
        args: d?.args ?? null,
        intent: d?.intent ?? null,
        sentence: d?.sentence ?? null,
        fields: d?.fields ?? [],
        contract: d?.contract ?? null,
        descriptor: d?.descriptor ?? null,
        warnings: d?.warnings ?? [],
        lines,
      }
      if (!d) {
        return said(
          data,
          `${lines.join('\n')}\n\nethnym can't say what this call does, so whatever signs it signs blind. Check the contract and the data another way first, such as on a block explorer.`,
        )
      }
      const meaning =
        d.trust === 'reviewed'
          ? 'A reviewer you trust checked that this description matches the contract.'
          : d.trust === 'standard'
            ? "That's the standard description for a token or NFT on ethnym's lists."
            : 'No reviewer you trust checked this description: it says what its author wrote, so check it against what you meant to do.'
      const next = d.trust === 'unreviewed' ? [{ command: 'settings reviewers list', description: 'See whose reviews count' }] : []
      return said(data, { text: `${lines.join('\n')}\n\n${meaning}`, next })
    }),
  })
}
