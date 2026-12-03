# CLAUDE.md

ETHnym's terminal wallet: one Bun-compiled binary with an Ink UI for people and an incur CLI/MCP for agents. See README.md for usage, layout and the release flow.

## Commands

```sh
bun install
bun test                     # all tests; no network
bun test test/tui.test.tsx   # one file
bun run typecheck            # TypeScript 7 (tsc)
bun run dev -- <args>        # run from source
bun run build                # dist/ethnym for this machine
```

Use Bun only. Never run Node, npm or npx.

## Rules

- **Wallet logic lives in `src/lib/`.** `src/commands/` (incur) and `src/tui/` are thin layers over it, and neither talks to the RPC directly. A new feature is a `lib/` function, then an incur command, then a UI screen.
- **Some files are shared with the web wallet** (`../ethnym-web-wallet`): every `src/lib` or `src/types` file whose header says "Keep this file identical across the ETHnym apps", and their tests. Change them there and copy them over; don't fork them. CLI behavior goes in `wallets.ts` and friends, and `withWalletErrors` turns their plain errors into coded ones. `passkey-wallet.ts` is a CLI stub: WebAuthn for ethnym.com can't run in a terminal.
- **Secrets never come in as arguments,** where shell history and `ps` would see them. They're typed at a masked prompt or piped with `--stdin`. Commands that output a secret are `mcp: false` and refuse without a terminal.
- **Expected failures throw `WalletError`** (`src/lib/errors.ts`) with a code from `WalletErrorCode`. It extends incur's `IncurError`, so commands just throw it. Add new codes to the union; agents rely on them staying stable.
- **Amounts are strings** (decimal and wei) in every output. Never JSON numbers.
- **Always show full addresses** in the UI. Truncated addresses invite address poisoning.
- **MCP read/write split.** Mark read-only commands with `mcp: { annotations: { readOnlyHint: true } }`. Anything that signs or sends must stay a write tool (the default), so MCP clients ask for approval.
- **Never prompt when stdout isn't a TTY.** Agents would hang. Fail with a coded error and a `hint` instead.
- **Say what is happening.** Anything that waits (network, key derivation, mining) calls `report()` (`src/lib/progress.ts`) with a message ending in "…"; call `reportBeforeBlocking()` before synchronous key derivation so the message shows first. The CLI shows reports as a stderr spinner, the app and the menus as loaders.
- **Three modes, one lib.** `src/tui/` (the app), `src/menu/` (the menus) and `src/commands/` (the CLI) all call `src/lib/`; a feature reaches all three.
- **Touch ID is native code.** `native/macos/touchid.swift` exports C functions that `src/lib/touchid-native.ts` loads with `bun:ffi`. Prompts run as polled jobs so the event loop never blocks; keep it that way. Tests use a stand-in Secure Enclave (`setTouchIdBackend`) and must never show a real prompt. Result codes live in both the Swift file and `src/lib/touchid.ts`.
- **Verify in a real binary.** Check UI and packaging changes with `bun run build`, not just `bun test`. Several problems (Ink devtools, macOS signatures) only show up in the compiled binary.

## Release build gotchas (scripts/build.ts)

- **Build releases on macOS.** Cross-compiled macOS binaries carry an invalid Bun signature, and the script re-signs them, ad-hoc for now. macOS builds also compile the Touch ID library with swiftc and embed it (a plugin swaps `src/lib/touchid-library.ts`); other targets get none.
- **Signing the Touch ID library.** It's ad-hoc signed like the binary. Once the binary is signed with Developer ID and the hardened runtime, library validation requires the dylib to carry the same Team ID: sign both with the same identity, rather than adding `disable-library-validation`.
- **`.map` files.** Sourcemaps are embedded. The duplicate `.map` files Bun writes next to the binaries are deleted.
- **Don't re-enable** dotenv/bunfig autoload, incur's `update`, or Ink's devtools import.
- **Supply chain.** The user's global bunfig has `minimumReleaseAge` = 3 days, so `bun add` may pick an older version than npm's latest. That's intended.
