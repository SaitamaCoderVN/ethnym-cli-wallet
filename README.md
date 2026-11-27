# ethnym

The ETHnym wallet for the terminal. One binary serves both people and agents:

- **People** run `ethnym` with no arguments and get an interactive UI (Ink).
- **Agents and scripts** run subcommands with flags. Output is structured (TOON by default, `--json` for JSON) and errors carry stable codes. The same binary is also an MCP server.

It is the terminal counterpart of the ETHnym web wallet, browser extension and mobile apps. By default it reads from `rpc.zxstim.com`.

## Usage

```sh
ethnym                                     # interactive UI
ethnym balance vitalik.eth                 # Ethereum mainnet
ethnym balance 0xd8dA…6045 --chain base    # any address, any supported chain
ethnym balance vitalik.eth --json          # JSON for scripts
ethnym balance vitalik.eth --rpc https://…  # your own RPC (checked against the chain id)
```

Chains: `ethereum`, `arbitrum`, `base`, `sepolia`, `arbitrum-sepolia`, `base-sepolia`.

### For agents

These come built in from [incur](https://github.com/wevm/incur):

```sh
ethnym --llms              # command manifest in Markdown (--format json for JSON Schema)
ethnym --mcp               # MCP server over stdio
ethnym mcp add             # register the MCP server with Claude Code, Cursor and others
ethnym skills add          # install generated skill files for agents
```

Errors exit non-zero with a code agents can branch on: `INVALID_TARGET`, `ENS_NOT_FOUND`, `CHAIN_MISMATCH`, or `RPC_ERROR` (retryable). Amounts are always decimal or wei *strings*, never JSON numbers.

## Development

Requires [Bun](https://bun.sh) 1.4.5.

```sh
bun install
bun run dev -- balance vitalik.eth   # run from source; `bun run dev` alone opens the UI
bun test
bun run typecheck
bun run build                        # dist/ethnym for this machine
bun run build:all                    # every release target + dist/SHA256SUMS
```

### Layout

```
src/
  index.ts         entry: UI when run bare in a terminal, CLI otherwise
  cli.ts           incur commands (args, options, output schemas)
  lib/             wallet logic shared by the CLI and the UI
  tui/             Ink app: App.tsx, pages.ts (pages and panels), panels/, components/
scripts/build.ts   compiles the standalone executables
test/              bun test; RPC calls go to a local mock, never the network
```

## Releases

Bump `version` in `package.json`, then push a matching tag (`v0.1.0`). The release workflow does the rest:

1. Builds all targets on macOS.
2. Runs each binary on its own OS after checking it against `SHA256SUMS`.
3. Opens a **draft** GitHub release with the binaries and checksums.

Publish the draft by hand.

| File | Platform |
|---|---|
| `ethnym-darwin-arm64` | macOS, Apple Silicon |
| `ethnym-darwin-x64` | macOS, Intel |
| `ethnym-linux-arm64` | Linux, arm64 (glibc) |
| `ethnym-linux-x64` | Linux, x64 (glibc) |
| `ethnym-windows-x64.exe` | Windows, x64 |

### Build choices

- **No config from the working directory.** Executables don't autoload `.env` or `bunfig.toml`.
- **No self-update.** incur's updater is off. It would poll npm and run `npm i -g`.
- **No React DevTools.** Ink's devtools module is swapped for an empty one at build time, so `DEV=true` can't load `react-devtools-core` from a local `node_modules`.
- **Wide x64 support.** x64 builds use Bun's baseline runtime, which runs on CPUs without AVX2.
- **macOS signatures.** macOS executables are ad-hoc signed. Before wide distribution, switch to Developer ID signing and notarization, and sign the Windows build, or Gatekeeper and SmartScreen will warn.
