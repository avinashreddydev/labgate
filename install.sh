#!/usr/bin/env bash
# Install lg (labgate):  curl -fsSL https://raw.githubusercontent.com/avinashreddydev/labgate/main/install.sh | bash
#
# Environment overrides:
#   LABGATE_REPO      GitHub owner/name that hosts the build
#   LABGATE_BASE_URL  Directory URL holding labgate.mjs and labgate.mjs.sha256 (file:// works)
#   LABGATE_HOME      Where the program lives (default ~/.labgate)
#   LABGATE_BIN_DIR   Where the `lg` launcher goes (default ~/.local/bin)
set -euo pipefail

# Everything runs inside main so a truncated download cannot execute half a script.
main() {
  local repo="${LABGATE_REPO:-avinashreddydev/labgate}"
  local base="${LABGATE_BASE_URL:-https://raw.githubusercontent.com/$repo/main/dist}"
  local home="${LABGATE_HOME:-$HOME/.labgate}"
  local bin_dir="${LABGATE_BIN_DIR:-$HOME/.local/bin}"

  say() { printf '%s\n' "$*"; }
  die() { printf 'labgate install: %s\n' "$*" >&2; exit 1; }

  command -v curl >/dev/null || die "curl is required"
  if [ "$(uname -s)" != "Darwin" ]; then
    say "Note: VPN control needs macOS. SSH and job commands work on this system."
  fi
  if ! command -v node >/dev/null; then
    die "Node.js 20 or newer is required. Install it with 'brew install node' or from https://nodejs.org, then run this again."
  fi
  local node_major
  node_major="$(node -p 'process.versions.node.split(".")[0]')"
  [ "$node_major" -ge 20 ] || die "Node.js 20 or newer is required, found $(node -v)"

  local tmp
  tmp="$(mktemp -d)"
  trap "rm -rf '$tmp'" EXIT

  say "Downloading labgate from $base"
  curl -fsSL "$base/labgate.mjs" -o "$tmp/labgate.mjs" || die "download failed: $base/labgate.mjs"
  curl -fsSL "$base/labgate.mjs.sha256" -o "$tmp/labgate.mjs.sha256" || die "download failed: $base/labgate.mjs.sha256"

  local expected actual
  expected="$(awk '{print $1}' "$tmp/labgate.mjs.sha256")"
  if command -v shasum >/dev/null; then
    actual="$(shasum -a 256 "$tmp/labgate.mjs" | awk '{print $1}')"
  else
    actual="$(sha256sum "$tmp/labgate.mjs" | awk '{print $1}')"
  fi
  [ -n "$expected" ] && [ "$expected" = "$actual" ] || die "checksum mismatch, nothing was installed"

  mkdir -p "$home" "$bin_dir"
  install -m 0755 "$tmp/labgate.mjs" "$home/labgate.mjs"
  # `lg` is the command. `labgate` is the same program under its long name.
  local name
  for name in lg labgate; do
    printf '#!/bin/sh\nexec node "%s/labgate.mjs" "$@"\n' "$home" > "$bin_dir/$name"
    chmod 0755 "$bin_dir/$name"
  done

  say "Installed lg $("$bin_dir/lg" --version) to $bin_dir/lg"
  case ":$PATH:" in
    *":$bin_dir:"*) ;;
    *)
      local rc="$HOME/.zshrc"
      case "${SHELL:-}" in */bash) rc="$HOME/.bashrc" ;; esac
      say ""
      say "$bin_dir is not on your PATH yet. Add it with:"
      say "  echo 'export PATH=\"$bin_dir:\$PATH\"' >> $rc && source $rc"
      ;;
  esac
  say ""
  say "Next:"
  say "  lg setup           # save your cluster login names"
  say "  lg doctor          # check the VPN clients and SSH"
  say "  lg up hpg          # VPN, then SSH to HiPerGator"
}

main "$@"
