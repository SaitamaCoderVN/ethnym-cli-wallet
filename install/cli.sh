#!/bin/sh
# Installs ethnym, the ETHnym wallet for the terminal, on macOS or Linux.
# https://github.com/zxstimlabs/ethnym-cli-wallet
#
#   curl -fsSL https://install.ethnym.com/cli.sh | sh
#   curl -fsSL https://install.ethnym.com/cli.sh | sh -s -- v0.1.0    a specific release
#
# To read it before it runs:
#
#   curl -fsSL https://install.ethnym.com/cli.sh -o cli.sh && less cli.sh && sh cli.sh
#
# What it does:
#   1. Picks this machine's binary: macOS, or Linux with glibc; arm64 or x64.
#   2. Downloads it and SHA256SUMS from the GitHub release, over HTTPS only,
#      and checks the checksum.
#   3. With the GitHub CLI (gh) logged in, checks the binary's build provenance:
#      that this repository's release workflow built it, from a release tag.
#      ETHNYM_VERIFY=strict refuses to install without that check.
#   4. Installs it to ~/.ethnym/bin (or $ETHNYM_INSTALL_DIR), without sudo,
#      and says how to add that to PATH. It changes no other file.
#
# Everything is in main(), called on the last line, so a download cut off
# partway runs nothing.

set -eu

REPO="zxstimlabs/ethnym-cli-wallet"
WORKFLOW="$REPO/.github/workflows/release.yml"

say() { printf '%s\n' "$*"; }
fail() {
  printf 'ethnym install: %s\n' "$*" >&2
  exit 1
}

# curl or wget, HTTPS only, failing on HTTP errors.
download() {
  if command -v curl > /dev/null 2>&1; then
    curl --proto '=https' --tlsv1.2 -fsSL "$1" -o "$2"
  elif command -v wget > /dev/null 2>&1; then
    wget --https-only -q "$1" -O "$2"
  else
    fail "needs curl or wget"
  fi
}

# The tag of the latest release, from where github.com redirects /releases/latest.
latest_tag() {
  if command -v curl > /dev/null 2>&1; then
    url=$(curl --proto '=https' --tlsv1.2 -fsSLI -o /dev/null -w '%{url_effective}' "https://github.com/$REPO/releases/latest")
  else
    url=$(wget --https-only --max-redirect=5 -S --spider "https://github.com/$REPO/releases/latest" 2>&1 | sed -n 's/^ *Location: *//p' | tail -n 1)
  fi
  tag=${url##*/}
  case "$tag" in
    v[0-9]*) say "$tag" ;;
    # With no published release, github.com sends /releases/latest to the list.
    releases) fail "there's no published release yet: see https://github.com/$REPO/releases" ;;
    *) fail "couldn't find the latest release (got $url)" ;;
  esac
}

sha256() {
  if command -v sha256sum > /dev/null 2>&1; then
    sha256sum "$1" | cut -d ' ' -f 1
  elif command -v shasum > /dev/null 2>&1; then
    shasum -a 256 "$1" | cut -d ' ' -f 1
  else
    fail "needs sha256sum or shasum to check the download"
  fi
}

platform() {
  case "$(uname -s)" in
    Darwin) os=darwin ;;
    Linux)
      os=linux
      # The Linux builds use glibc. Alpine and other musl systems can't run them yet.
      if ldd --version 2>&1 | grep -qi musl || ls /lib/ld-musl-* > /dev/null 2>&1; then
        fail "this Linux uses musl (Alpine?), and ethnym's Linux builds need glibc. See https://github.com/$REPO/releases"
      fi
      ;;
    MINGW* | MSYS* | CYGWIN*) fail "on Windows, use PowerShell: irm https://install.ethnym.com/cli.ps1 | iex" ;;
    *) fail "no build for $(uname -s). See https://github.com/$REPO/releases" ;;
  esac
  case "$(uname -m)" in
    arm64 | aarch64) arch=arm64 ;;
    x86_64 | amd64) arch=x64 ;;
    *) fail "no build for $(uname -m) yet" ;;
  esac
  # A shell running under Rosetta reports x86_64 on Apple silicon: install the native build.
  if [ "$os" = darwin ] && [ "$arch" = x64 ] && [ "$(sysctl -n sysctl.proc_translated 2> /dev/null)" = 1 ]; then
    arch=arm64
  fi
  say "ethnym-$os-$arch"
}

main() {
  tag=${1:-latest}
  case "$tag" in
    latest) tag=$(latest_tag) ;;
    v[0-9]*) ;;
    [0-9]*) tag="v$tag" ;;
    *) fail "a release looks like v0.1.0, not $tag" ;;
  esac
  asset=$(platform)
  dir=${ETHNYM_INSTALL_DIR:-$HOME/.ethnym/bin}

  tmp=$(mktemp -d)
  # Cleans up, keeping the exit status, so a failure never looks like success.
  trap 'status=$?; rm -rf "$tmp"; exit $status' EXIT
  trap 'exit 130' INT TERM

  base="https://github.com/$REPO/releases/download/$tag"
  say "Downloading $asset ($tag) from github.com/${REPO}..."
  download "$base/$asset" "$tmp/$asset" || fail "couldn't download $base/$asset"
  download "$base/SHA256SUMS" "$tmp/SHA256SUMS" || fail "couldn't download $base/SHA256SUMS"

  expected=$(awk -v name="$asset" '$2 == name || $2 == "*" name { print $1 }' "$tmp/SHA256SUMS")
  [ -n "$expected" ] || fail "SHA256SUMS has no line for $asset"
  actual=$(sha256 "$tmp/$asset")
  [ "$actual" = "$expected" ] || fail "checksum mismatch for $asset: expected $expected, got $actual. Nothing was installed."
  say "Checksum OK."

  if command -v gh > /dev/null 2>&1 && gh auth status > /dev/null 2>&1; then
    if gh attestation verify "$tmp/$asset" --repo "$REPO" --signer-workflow "$WORKFLOW" --source-ref "refs/tags/$tag" \
      --deny-self-hosted-runners > /dev/null 2>&1; then
      say "Provenance OK: built by $WORKFLOW from $tag."
    else
      fail "the build provenance didn't check out: $asset may not come from $REPO's release workflow. Nothing was installed."
    fi
  elif [ "${ETHNYM_VERIFY:-}" = strict ]; then
    fail "ETHNYM_VERIFY=strict needs the GitHub CLI (gh), logged in, to check the build provenance"
  else
    say "Provenance not checked: install the GitHub CLI (gh) and log in to check it."
  fi

  mkdir -p "$dir"
  chmod 755 "$tmp/$asset"
  # Moved into place in one step, so a running ethnym is never half-replaced.
  mv "$tmp/$asset" "$dir/ethnym.new"
  mv -f "$dir/ethnym.new" "$dir/ethnym"
  say "Installed $("$dir/ethnym" --version 2> /dev/null || say "$tag") to $dir/ethnym"

  case ":$PATH:" in
    *":$dir:"*) say "Run: ethnym" ;;
    *)
      case "$(basename "${SHELL:-sh}")" in
        zsh) rc="~/.zshrc" line="export PATH=\"$dir:\$PATH\"" ;;
        bash) rc="~/.bashrc" line="export PATH=\"$dir:\$PATH\"" ;;
        fish) rc="~/.config/fish/config.fish" line="fish_add_path $dir" ;;
        *) rc="your shell's startup file" line="export PATH=\"$dir:\$PATH\"" ;;
      esac
      say ""
      say "$dir isn't on your PATH. Add this line to $rc, then open a new terminal:"
      say ""
      say "  $line"
      say ""
      say "Or run it directly: $dir/ethnym"
      ;;
  esac
}

main "$@"
