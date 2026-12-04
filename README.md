# ethnym

The ETHnym wallet for the terminal. One binary serves both people and agents:

- **`ethnym app`**: a full-screen app laid out like the web wallet (Ink), all by keyboard.
- **`ethnym menu`**: one question at a time, with selectors and submenus.
- **Subcommands and flags** for agents, scripts and power users. Output is structured (TOON by default, `--json` for JSON) and errors carry stable codes. The same binary is also an MCP server.

`ethnym` alone opens the app, or the menus after `ethnym settings ui menu`. Whatever takes a moment says what it's doing, with a loader: "Looking up vitalik.eth on ENS…", "Estimating gas…", "Waiting for it to be mined (12s)…". In the CLI that's a spinner on stderr, only when a person is at the terminal.

It is the terminal counterpart of the ETHnym web wallet, browser extension and mobile apps. By default it reads from `rpc.zxstim.com`.

## Install

```sh
curl -fsSL https://install.ethnym.com/cli.sh | sh    # macOS and Linux
irm https://install.ethnym.com/cli.ps1 | iex         # Windows (PowerShell)
```

The script picks your machine's binary from the latest [GitHub release](https://github.com/zxstimlabs/ethnym-cli-wallet/releases), checks its SHA-256 and, if the GitHub CLI (`gh`) is logged in, its build provenance (that this repository's release workflow built it), then installs it to `~/.ethnym/bin` (Windows: `%LOCALAPPDATA%\ethnym\bin`) without sudo and puts that on your `PATH`: a marked line in your shell's startup file (`~/.zshrc`, `~/.bashrc` or `~/.bash_profile`, fish's `config.fish`, or `~/.profile`; on Windows, your user `PATH`). Open a new terminal afterwards, or run the line it prints. `ETHNYM_NO_MODIFY_PATH=1` changes no file and prints the line instead. `sh -s -- v0.1.0` (Windows: `$env:ETHNYM_VERSION`) picks a release, and `ETHNYM_VERIFY=strict` refuses to install unless the provenance checks out. Read it first with `curl -fsSL https://install.ethnym.com/cli.sh -o cli.sh && less cli.sh && sh cli.sh`. The scripts are [`install/`](install) in this repository, published by GitHub Pages.

With Node or Bun:

```sh
npm install --global @ethnym/cli     # or: bun add --global @ethnym/cli, pnpm add --global @ethnym/cli
npx @ethnym/cli balance vitalik.eth  # without installing
```

The package brings the prebuilt binary for your platform (macOS, Linux with glibc, or Windows; arm64 or x64), so Bun isn't needed. The binaries are also on the [releases page](https://github.com/zxstimlabs/ethnym-cli-wallet/releases). For an MCP client, the command is `npx -y @ethnym/cli --mcp`.

`@ethnym/cli-beta` is the `develop` branch, for testing: `npm install --global @ethnym/cli-beta`. Both install an `ethnym` command, so have one at a time.

## Usage

```sh
ethnym                                     # the app (or the menus: ethnym settings ui menu)
ethnym menu                                # selectors and submenus
ethnym balance vitalik.eth                 # Ethereum mainnet
ethnym balance 0xd8dA…6045 --chain base    # any address, any supported chain
ethnym balance vitalik.eth --json          # JSON for scripts
ethnym balance vitalik.eth --rpc https://…  # your own RPC (checked against the chain id)
```

Chains: `ethereum`, `arbitrum`, `base`, `sepolia`, `arbitrum-sepolia`, `base-sepolia`.

### Interactive UI

`ethnym` alone opens the same five pages as the web wallet, all by keyboard: `1`–`5` switch pages, `Tab` moves between panels, `?` lists the keys, `o` logs out, `q` quits.

| Page | Panels |
|---|---|
| Home | **Wallets** (select, create with dice/vanity/Shamir, import, accounts, hidden wallets, Shamir shares, receive QR, export, reveal, delete) · **Send** (ETH, tokens, NFTs, raw JSON, with a review from the transaction itself) · **Balances** (ETH, tokens, NFTs; look up any address) |
| Address book | Contacts: search, add (ENS resolved), delete |
| Activity | Outgoing, with explorer links · Incoming (coming soon, as on the web) |
| Backup | Keystore tool · Local device backup and restore · Cloud sync (coming soon, as on the web) |
| Settings | Network and offline mode · RPCs per chain · Unlocking (ethnym agent, SSH links, Touch ID) |

Hidden and Shamir wallets open for the session only: nothing about them is saved, and closing the UI forgets them.

### Wallets

Wallet records use the format the ETHnym web wallet and mobile apps share (`docs/wallet-format.md` in the web wallet), so exports move between them.

```sh
ethnym wallet create --name Main                    # 12 words (or --kind 24-words / private-key)
ethnym wallet create --name Cold --dice d6          # from dice rolls
ethnym wallet create --name Cafe --vanity-prefix cafe
ethnym wallet import --name Main                    # type or paste a phrase or key
ethnym wallet import --keystore Main-DO_NOT_DELETE.json
ethnym wallet list                                  # full addresses, which one is selected
ethnym wallet use "Main · Account 2"                # by label, address or id
ethnym wallet add-account                           # next account of the phrase
ethnym wallet derive --count 20                     # browse its accounts, with balances and sent counts
ethnym wallet derive --path ledger-live             # ...as Ledger Live numbers them
ethnym wallet add-account --path ledger-live --count 3
ethnym wallet add-account --path "m/44'/60'/1'/0/{n}" --index 7
ethnym wallet export --out ~/backups                # the web wallet's -DO_NOT_DELETE.json files
ethnym wallet reveal                                # the phrase or key: terminal only
ethnym wallet delete Main
ethnym keystore encrypt --name Main --out main.json # keystore tool; saves nothing
ethnym shamir create --shares 2of3 --out-dir shares # SLIP-39 shares; saves nothing
ethnym shamir open shares/main-share-1.txt shares/main-share-3.txt
```

A secret phrase has accounts on any derivation path. `--path` takes `standard` (`m/44'/60'/0'/0/{n}`: MetaMask, Rabby, Trezor; the default), `ledger-live` (`m/44'/60'/{n}'/0/0`), `ledger-legacy` (`m/44'/60'/0'/{n}`, MyEtherWallet and MyCrypto too), or a path of your own with `{n}` where the account number goes. Saved accounts are named after their path ("Main · Account 2", "Main · Ledger Live 3", or the path itself), the same in the web wallet. In the app, `a` in Wallets browses the accounts page by page with balances: space picks, enter saves, `p` switches path, `c` takes your own, `g` jumps to an account.

Files live in `~/.ethnym` (or `$ETHNYM_HOME`), readable only by you. Secrets are never command-line arguments: they're typed at a masked prompt, or piped with `--stdin`. Without a terminal, a password comes from `ETHNYM_PASSWORD` or `--password-file`, and commands that would show a secret refuse to run. Passkey wallets are listed and their addresses work, but only the web wallet can unlock them.

### Balances, sending and the address book

```sh
ethnym balance                                   # the selected wallet, on your default chain
ethnym tokens --chain base                       # ERC-20 balances (bundled list + tokens you add)
ethnym nfts                                      # ERC-721s in the bundled and added collections
ethnym token add 0x…                             # name, symbol and decimals come from the chain
ethnym send 0.05 vitalik.eth                     # recipient: address, ENS, wallet label or contact name
ethnym send max alice                            # max leaves exactly the network fee
ethnym send 25 alice --token USDC --chain base --speed fast
ethnym send-nft 0xCollection… 7 alice
ethnym sign-tx tx.json                           # the web wallet's raw JSON form
ethnym activity                                  # what this wallet sent, with explorer links
ethnym contacts add alice alice.eth              # ENS is resolved when added
```

Every send is EIP-1559, estimated and checked against the balance (or NFT ownership) before signing, and shown for confirmation at a terminal. Without a terminal it needs `--yes`.

```sh
ethnym settings chain base                       # default chain
ethnym rpc add https://… --chain base --use      # custom RPC, checked against the chain
ethnym settings offline on                       # no network at all: sends are signed, not sent
ethnym send 0.1 0x… --nonce 4 --gas 21000 --max-fee 30 --priority-fee 1 --yes
ethnym broadcast 0x02f8…                         # later, from an online machine
```

### Backups and receiving

```sh
ethnym backup export --out ~/backups             # everything on this device, encrypted (web wallet format)
ethnym backup restore ethnym-cli-backup-….json   # merges; reads web wallet backups too
ethnym address                                   # full address, with a QR code at a terminal
```

### Unlocking

An agent can't type a password, and you may not want to. The ways to unlock without typing it, from safest:

```sh
ethnym unlock --for 8h --confirm    # like ssh-add -t -c: the ethnym agent holds the key in memory,
                                    # and each signature needs a click in a desktop dialog
ethnym settings confirm --style touchid   # macOS: approve each signature with Touch ID instead
ethnym agent status                 # what's unlocked, until when
ethnym lock --all                   # forget everything; the agent then exits

ethnym touchid link                 # macOS: a finger unlocks the wallet (Secure Enclave)
ethnym touchid status               # whether this Mac can

ethnym ssh link                     # unlock with a key in your ssh-agent (Ed25519 or RSA)
ethnym ssh keys                     # which keys can

ETHNYM_PASSWORD=… ethnym …          # or --password-file: for headless use
```

When a command needs a password it tries, in order: `--password-file`, `ETHNYM_PASSWORD`, an ssh-agent link, a Touch ID link, then a prompt (only at a terminal).

- **The ethnym agent** holds only the unlocked account's key, behind a socket in a folder only you can open. The confirm dialog describes the transaction from its own bytes (recipient, amount, network, fee), so a caller can't show one thing and have another signed. Not available on Windows yet.
- **Touch ID** runs in `ETHnym.app`, a 240 KB helper that ethnym writes to `~/.ethnym` on first use, so the prompt reads "ETHnym is trying to…" with the logo.
- **A Touch ID link** (macOS) makes a key in the Mac's Secure Enclave that only works after Touch ID, and stores the wallet's password encrypted to it (ECDH with a throwaway key whose private half is dropped). Unlocking asks the Secure Enclave for the same result, which takes a finger. The key can't leave the Secure Enclave, so a copy of `~/.ethnym` is useless elsewhere, and nothing running as you can skip the finger. Adding or removing a fingerprint retires the link; link again. `--allow-mac-password` also accepts an Apple Watch or the login password, for when Touch ID can't be reached (lid closed). Cancelling falls back to typing the password at a terminal; agents get `TOUCHID_CANCELLED`.
- **Touch ID approvals** (`ethnym settings confirm --style touchid`) replace the agent's dialog with a Touch ID prompt that names the transaction, full addresses included. A finger, an Apple Watch or the Mac's password approves; enter can't, and neither can a program clicking buttons.
- **An ssh-agent link** works with any agent that sets `SSH_AUTH_SOCK` (OpenSSH, 1Password, Bitwarden, KeePassXC, gpg-agent) and, on Windows, the built-in OpenSSH agent's pipe. It stores the password encrypted with a key derived from your SSH key's signature over a random salt kept on this device. A server you `ssh -A` into can ask your agent to sign, but without the salt it can't open the password. ECDSA and security-key (sk-) keys can't be used: their signatures change every time.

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
bun run build:native                 # macOS: ETHnym.app, the Touch ID helper, for running from source
```

### Layout

```
src/
  index.ts         entry: UI when run bare in a terminal, CLI otherwise
  cli.ts           the incur CLI; mounts the command groups in commands/
  commands/        incur commands (args, options, output schemas)
  lib/             wallet logic shared by the CLI and the UI
  types/           wallet record types, shared with the web wallet
  menu/            menu mode (@clack/prompts): one question at a time
  tui/             Ink app: App.tsx (shell and keys), state.tsx, pages.ts, panels/, components/ (Form, ScrollList…)
native/macos/      touchid.swift (Secure Enclave and Touch ID) and the icon for ETHnym.app, the Touch ID helper
scripts/build.ts   compiles the standalone executables (and, on macOS, embeds ETHnym.app)
scripts/build-native.ts   builds ETHnym.app: a universal executable, the icon, Info.plist, signed
scripts/npm-packages.ts   lays out the npm packages from the release binaries
npm/ethnym.js      @ethnym/cli's launcher: runs the installed platform package's binary
install/           cli.sh and cli.ps1, served at install.ethnym.com by GitHub Pages (pages.yml, from main)
test/              bun test; RPC calls go to a local mock, never the network
```

## Releases

Only tags release anything: pushing to `develop` or `main` doesn't. Work happens on `develop`; `main` gets it for a release.

**A release:** with `version` in `package.json` at the new version, bring `main` up to `develop` and tag it:

```sh
git switch main && git merge --ff-only develop && git push origin main
git tag -s v0.1.0 -m "ethnym v0.1.0" && git push origin v0.1.0
```

The release workflow then:

1. Builds all targets on macOS, and attests each binary's build provenance.
2. Runs each binary on its own OS after checking it against `SHA256SUMS`.
3. Opens a **draft** GitHub release with the binaries and checksums. Publish the draft by hand.
4. Stages the npm packages from the same binaries (the `npm` job, in the `npm` environment): `@ethnym/cli-<platform>-<arch>` for each one, then `@ethnym/cli`, which depends on all of them optionally and runs the one npm installed (`npm/ethnym.js`). Approve them on npm (below).

**A beta:** tag a commit on `develop` `v<version>-beta.<n>`, with `<n>` counting up from 1. The workflow does the same, without the GitHub release: `@ethnym/cli-beta` at that version (`ethnym --version` says so too: `build.ts` stamps `ETHNYM_VERSION` in), on prerelease versions of the same platform packages, under their `beta` dist-tag so `@ethnym/cli` never picks them up.

```sh
git tag -s v0.2.0-beta.1 -m "ethnym v0.2.0-beta.1" && git push origin v0.2.0-beta.1
```

The workflow refuses any other tag: a release tag must be `package.json`'s version on a commit in `main`, and a beta's must start with it, on a commit in `develop`. After a release, bump `version` on `develop` (to `0.2.0`, say), so the betas lead to the next one.

`bun run build:all && bun run npm:packages` lays the packages out in `dist/npm` locally (`--beta 0.2.0-beta.1` for a beta).

### Approving on npm

The workflow **stages** each version on npm with [trusted publishing](https://docs.npmjs.com/trusted-publishers): npm trusts this repository's `release.yml` in the `npm` environment, so there's no token to leak. It may only stage, so nothing reaches npm until a maintainer approves it with 2FA (npm 11.15 or later):

```sh
npm stage list            # what's waiting, with ids
npm stage download <id>   # the tarball, to look inside first
npm stage approve <id>    # publish it (asks for 2FA); or Approve on npmjs.com
npm stage reject <id>     # a beta you don't want
```

Approve the platform packages before the package that depends on them (`@ethnym/cli` or `@ethnym/cli-beta`).

### Checking provenance

- **npm:** each version's page on npmjs.com shows its provenance: built and signed on GitHub Actions, with links to the commit, the workflow run and the public Sigstore log entry. In a project that depends on it, `npm audit signatures` checks the registry signatures and provenance of what's installed.
- **The binaries:** every release and beta binary has a [build provenance attestation](https://docs.github.com/actions/security-for-github-actions/using-artifact-attestations). Check a downloaded one, or the one npm installed (the same bytes), with the GitHub CLI:
  ```sh
  gh attestation verify ethnym-darwin-arm64 --repo zxstimlabs/ethnym-cli-wallet
  gh attestation verify "$(npm root -g)/@ethnym/cli/node_modules/@ethnym/cli-darwin-arm64/bin/ethnym" --repo zxstimlabs/ethnym-cli-wallet
  ```

### Setting up npm, once

For the seven packages (and again for any new platform package), with npm 11.10 or later:

1. **Claim the names.** `npm trust` only works on packages that exist. The placeholders have no binary and sit under the `setup` dist-tag at `0.0.0-setup.0`, below any release.
   ```sh
   bun run npm:packages --placeholders
   npm login
   for dir in dist/npm-placeholders/*/; do npm publish "$dir" --tag setup; done
   ```
2. **Trust the workflow to stage, and nothing else:**
   ```sh
   for pkg in @ethnym/cli @ethnym/cli-beta @ethnym/cli-darwin-arm64 @ethnym/cli-darwin-x64 @ethnym/cli-linux-arm64 @ethnym/cli-linux-x64 @ethnym/cli-win32-x64; do
     npm trust github "$pkg" --repo zxstimlabs/ethnym-cli-wallet --file release.yml --env npm --allow-stage-publish --yes
   done
   ```
3. **Lock publishing down:** on npmjs.com, in each package's settings, require two-factor authentication and disallow tokens.

### Binaries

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
