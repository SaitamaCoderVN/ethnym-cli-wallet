# CLAUDE.md

ETHnym's terminal wallet: one Bun-compiled binary with an Ink UI for people and an incur CLI/MCP for agents. See README.md for usage, layout and the release flow.

## Commands

```sh
bun install
bun test                     # all tests; no network
bun test test/tui.test.tsx   # one file
bun run typecheck            # TypeScript 7 (tsc)
bun run lint                 # oxlint, type-aware, under Bun (tools/lint/oxlint.ts)
bun run dev -- <args>        # run from source
bun run build                # dist/ethnym for this machine
```

Use Bun only. Never run Node, npm or npx. The one exception is the release workflow's `npm` job, which publishes with the npm CLI (trusted publishing needs it).

## Rules

- **Run `bun run lint` before saying you're done.** An edit hook lints each file you change. Lint errors are instructions: fix the root cause. Never add `oxlint-disable`/`eslint-disable` comments, or loosen `.oxlintrc.json`, without asking.
- **A mistake corrected twice becomes a check, not a line here.** Run `/pstack:correct`: a rule in `tools/lint/agent-rules.js` (its message names the fix; tests in `agent-rules.test.ts`), or a type, or a test. Then update its row in the table below.
- **Write commit messages from the diff,** not from memory of the work: check each claim against `git show` before committing.
- **Wallet logic lives in `src/lib/`.** `src/commands/` (incur) and `src/tui/` are thin layers over it, and neither talks to the RPC directly. A new feature is a `lib/` function, then an incur command, then a UI screen.
- **Storage is one SQLite database,** `~/.ethnym/ethnym.db` (`src/lib/store.ts`, `bun:sqlite`). Dev builds (`bun run build`, `bun run dev`) use `~/.ethnym-dev` instead and never update themselves, so they can't touch an installed ethnym's wallets or upgrade its database; only `bun run build:all` (`RELEASE_BUILD`, `src/version.ts`) makes release builds. Test against the real `~/.ethnym` only with an installed release, or with `ETHNYM_HOME` set on purpose. The database holds web-wallet-shaped JSON documents, plus tables for wallets, sent transactions and logs. The app, the CLI and the agent write at once, so every read-then-write goes in one `transact()` (or `updateStore`). Its function is synchronous: do network calls and key derivation before it, and re-check inside. Never copy the live database for a backup; backups export JSON (`src/lib/backup.ts`), and new data belongs in them. A schema change is a new step at the end of `MIGRATIONS` in `store.ts`: never edit a step that has shipped, and keep the JSON import writing the latest shape.
- **Some files are shared with the web wallet** (`../ethnym-web-wallet`): every `src/lib` or `src/types` file whose header says "Keep this file identical across the ETHnym apps", and their tests. Change them there and copy them over; don't fork them. CLI behavior goes in `wallets.ts` and friends, and `withWalletErrors` turns their plain errors into coded ones. `passkey-wallet.ts` is a CLI stub: WebAuthn for ethnym.com can't run in a terminal.
- **Secrets never come in as arguments,** where shell history and `ps` would see them. They're typed at a masked prompt or piped with `--stdin`. Commands that output a secret are `mcp: false` and refuse without a terminal.
- **Help comes from the commands.** `ethnym help` and `--help` (`src/help.ts`) render incur's command tree: every argument and option needs a `.describe()` that says what it's for, and a new top-level command also goes in `SECTIONS` there. `test/help.test.ts` checks both.
- **Expected failures throw `WalletError`** (`src/lib/errors.ts`) with a code from `WalletErrorCode`. It extends incur's `IncurError`, so commands just throw it. Add new codes to the union; agents rely on them staying stable.
- **Commands answer people in sentences.** At a terminal, a command says what happened, what it means and what to do next, in place of its fields; agents, MCP and `--json` get the fields. Every run is `explained(async (c) => said(fields, sentences))` (`src/commands/explain.ts`), with next commands where there is a next step. Error hints never tell a person to run the command that just failed.
- **Amounts are strings** (decimal and wei) in every output. Never JSON numbers.
- **Always show full addresses** in the UI. Truncated addresses invite address poisoning.
- **MCP read/write split.** Mark read-only commands with `mcp: { annotations: { readOnlyHint: true } }`. Anything that signs or sends must stay a write tool (the default), so MCP clients ask for approval.
- **Never prompt when stdout isn't a TTY.** Agents would hang. Fail with a coded error and a `hint` instead.
- **Say what is happening.** Anything that waits (network, key derivation, mining) calls `report()` (`src/lib/progress.ts`) with a message ending in "…"; call `reportBeforeBlocking()` before synchronous key derivation so the message shows first. The CLI shows reports as a stderr spinner, the app and the menus as loaders.
- **Three modes, one lib.** `src/tui/` (the app), `src/menu/` (the menus) and `src/commands/` (the CLI) all call `src/lib/`; a feature reaches all three.
- **Updates check releases the way `install/cli.sh` does** (`src/lib/update.ts`): github.com's `releases/latest` redirect (not api.github.com, whose anonymous limit shared IPs run out of), `SHA256SUMS`, `gh attestation verify` with the same flags, and a trial `--version` run with an empty `ETHNYM_HOME`, then one rename. Change both together. Tests use `setReleaseSource` and `setProvenanceCheck`, never GitHub.
- **Clear signing reads only the snapshot.** `src/lib/clear-signing.ts` is the one file that imports `@ethereum-sourcify/clear-signing`: its default resolver fetches descriptions from GitHub, which would tell GitHub what is about to be signed. Descriptions come from `src/data/clear-signing-registry.json` (`bun scripts/clear-signing-registry.ts <commit>` updates it). The library is patched (`patches/`, `patchedDependencies`) so its decoder is as strict as Solidity's; re-check the patch when bumping the version. A review counts only if its attestation matches the description's hash and wasn't withdrawn; when that can't be checked, it doesn't count.
- **Touch ID runs in a helper app.** `native/macos/touchid.swift` builds `ETHnym.app`, which `src/lib/touchid-helper.ts` runs once per operation (JSON over stdin/stdout). macOS names a Touch ID prompt, and picks its icon, from the asking process's bundle, so the helper must stay a real, signed `.app`: that's what shows "ETHnym" and the logo. Compiled binaries embed its files and write them to `~/.ethnym/ETHnym.app`. Tests use a stand-in Secure Enclave (`setTouchIdBackend`) and must never show a real prompt. Result codes live in both the Swift file and `src/lib/touchid.ts`.
- **Verify in a real binary.** Check UI and packaging changes with `bun run build`, not just `bun test`. Several problems (Ink devtools, macOS signatures) only show up in the compiled binary.

## What enforces each rule

"Judgment" means nothing fails when the rule is broken, so those are the rules to reread. When one is broken twice, make it a check and change its row.

| Rule | Enforced by |
| --- | --- |
| Lint clean before done | `.claude/hooks/lint-edited.ts` (each edit), `lint-on-stop.ts` (each turn), CI `bun run lint` |
| No new unsafe `as` casts | `typescript/no-unsafe-type-assertion`; the legacy casts have per-file budgets in `tools/lint/cast-budget.ts` that only go down |
| Slow tests share one time limit | `agent/test-time-limit`: `SLOW_TEST_MS` (`test/helpers.ts`); the UI tests' `waitFor` takes no time of its own (`SCREEN_WAIT_MS`) |
| Wallet logic in `src/lib/`; layers don't call the RPC | `no-restricted-imports` per layer in `.oxlintrc.json` |
| Works on Linux, macOS and Windows | CI runs on all three (`.github/workflows/ci.yml`) |
| Never prompt without a terminal | Every test runs without one (`useTempHome` in `test/helpers.ts`), so a tested path that prompts fails |
| Every argument and option is described; top-level commands in `SECTIONS` | `test/help.test.ts` |
| Commands answer people in sentences | `test/explain.test.ts` (every run goes through `explained()`, whose type needs `said()`); the wording is judgment |
| Expected failures are `WalletError`s with a stable code | The `WalletErrorCode` union |
| Only `clear-signing.ts` imports the clear-signing library; no network for descriptions; strict decoding | `no-restricted-imports` in `.oxlintrc.json`; `test/clear-signing.test.ts` (fails on any request off this machine; checks the patched decoder) |
| Updates check releases like `install/cli.sh` | `test/update.test.ts`, through `setReleaseSource` and `setProvenanceCheck` |
| Tests never show a Touch ID prompt | `setTouchIdBackend` in `test/touchid.test.ts` |
| Read-then-write in one `transact()`; migrations only appended | Judgment (`test/store.test.ts` checks the store itself) |
| Shared files stay identical to the web wallet's | Judgment |
| Secrets never as arguments; commands that output one are `mcp: false` | Judgment |
| Amounts are strings; full addresses | Judgment |
| Read-only commands carry `readOnlyHint` | Judgment |
| Waiting calls `report()` | Judgment |
| Verify UI and packaging in a real binary | Judgment |
| Commit messages from the diff | Judgment |

## Release build gotchas (scripts/build.ts)

- **Build releases on macOS.** Cross-compiled macOS binaries carry an invalid Bun signature, and the script re-signs them, ad-hoc for now. macOS builds also build `ETHnym.app` (swiftc, iconutil) and embed its files (a plugin swaps `src/lib/touchid-helper-files.ts`); other targets get none.
- **Signing the Touch ID helper.** `ETHnym.app` is ad-hoc signed like the binary, as a bundle, and written out byte for byte so the signature stays valid. With Developer ID, sign it (hardened runtime) with the same identity as the binary before embedding.
- **`.map` files.** Sourcemaps are embedded. The duplicate `.map` files Bun writes next to the binaries are deleted.
- **Don't re-enable** dotenv/bunfig autoload, incur's `update`, or Ink's devtools import.
- **Supply chain.** The user's global bunfig has `minimumReleaseAge` = 3 days, so `bun add` may pick an older version than npm's latest. That's intended.
