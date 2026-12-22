#!/usr/bin/env bash
# openw installer for macOS, Linux and WSL. Installs for the current user only; no sudo.
#
#   curl -fsSL https://raw.githubusercontent.com/luutruongtadev/openw/HEAD/install.sh | bash
#
# OPENW_REF          branch, tag or commit to install (default: the repository's default branch)
# OPENW_INSTALL_DIR  where the app lives (default: ~/.local/share/openw)
# OPENW_BIN_DIR      where the `openw` command goes (default: ~/.local/bin)
set -euo pipefail

REPO="luutruongtadev/openw"
NODE_MAJOR=22
NODE_CHANNEL="latest-v24.x"
MARKER="# installed by openw install.sh"

say() { printf '  %s\n' "$*"; }
die() { printf '\n  openw: %s\n' "$*" >&2; exit 1; }

node_ok() {
  command -v node >/dev/null 2>&1 && command -v npm >/dev/null 2>&1 &&
    [ "$(node -p 'process.versions.node.split(".")[0]' 2>/dev/null || echo 0)" -ge "$NODE_MAJOR" ]
}

sha256() {
  if command -v sha256sum >/dev/null 2>&1; then sha256sum "$1"; else shasum -a 256 "$1"; fi | cut -d' ' -f1
}

# Puts a private copy of Node.js in $1, checked against the published checksum.
fetch_node() {
  local dest="$1" os arch base sums file
  case "$(uname -s)" in
    Darwin) os=darwin ;;
    Linux) os=linux ;;
  esac
  case "$(uname -m)" in
    x86_64 | amd64) arch=x64 ;;
    arm64 | aarch64) arch=arm64 ;;
    *) die "no prebuilt Node.js for $(uname -m). Install Node.js $NODE_MAJOR or newer, then run this again." ;;
  esac
  if [ "$os" = linux ] && [ -f /etc/alpine-release ]; then
    die "on Alpine, run 'apk add nodejs npm bash' first, then run this again."
  fi
  base="https://nodejs.org/dist/$NODE_CHANNEL"
  sums="$(curl -fsSL "$base/SHASUMS256.txt")" || die "could not reach nodejs.org."
  file="$(printf '%s\n' "$sums" | awk '{print $2}' | grep -E "^node-v[0-9.]+-$os-$arch\.tar\.gz$" | head -n 1)" || true
  [ -n "$file" ] || die "no Node.js download found for $os-$arch."
  curl -fsSL "$base/$file" -o "$tmp/node.tar.gz" || die "the Node.js download failed."
  [ "$(sha256 "$tmp/node.tar.gz")" = "$(printf '%s\n' "$sums" | awk -v f="$file" '$2 == f {print $1}')" ] ||
    die "the Node.js download does not match its checksum."
  mkdir -p "$dest"
  tar -xzf "$tmp/node.tar.gz" -C "$dest" --strip-components=1
}

add_to_path() {
  case ":$PATH:" in *":$bin_dir:"*) return ;; esac
  local rc line="export PATH=\"$bin_dir:\$PATH\""
  case "$(basename "${SHELL:-}")" in
    zsh) rc="${ZDOTDIR:-$HOME}/.zshrc" ;;
    bash) if [ "$(uname -s)" = Darwin ]; then rc="$HOME/.bash_profile"; else rc="$HOME/.bashrc"; fi ;;
    *)
      say "Add $bin_dir to your PATH to use the openw command."
      return
      ;;
  esac
  if ! grep -qsF "$line" "$rc"; then
    printf '\n# openw\n%s\n' "$line" >>"$rc"
    say "Added $bin_dir to PATH in $rc"
  fi
  say "Open a new terminal, or run:  $line"
}

main() {
  [ -n "${HOME:-}" ] || die "HOME is not set."
  case "$(uname -s)" in
    Darwin | Linux) ;;
    *) die "this installer supports macOS, Linux and WSL. On Windows, open WSL and run it there." ;;
  esac
  local cmd
  for cmd in curl tar awk grep; do
    command -v "$cmd" >/dev/null 2>&1 || die "'$cmd' is required but not installed."
  done

  local ref="${OPENW_REF:-HEAD}"
  local install_dir="${OPENW_INSTALL_DIR:-$HOME/.local/share/openw}"
  bin_dir="${OPENW_BIN_DIR:-$HOME/.local/bin}"
  local launcher="$bin_dir/openw"
  if [ -f "$launcher" ] && [ ! -L "$launcher" ] && ! grep -qF "$MARKER" "$launcher"; then
    die "$launcher already exists and was not created by this installer. Move it away first."
  fi
  if [ -e "$install_dir" ] && [ ! -f "$install_dir/.openw-install" ]; then
    die "$install_dir already exists and was not created by this installer. Move it away or set OPENW_INSTALL_DIR."
  fi

  printf '\n  Installing openw\n\n'
  mkdir -p "$(dirname "$install_dir")" "$bin_dir"
  # Built next to the final location, so the swap at the end is a rename and a failure leaves the old version working.
  tmp="$(mktemp -d "$(dirname "$install_dir")/.openw-tmp.XXXXXX")"
  trap 'rm -rf "${tmp:?}"' EXIT
  mkdir "$tmp/new"
  touch "$tmp/new/.openw-install"

  local node_path
  if node_ok; then
    node_path="$(node -p 'process.execPath')"
    say "Using Node.js $(node -v)"
  else
    say "Downloading Node.js (private to openw)"
    fetch_node "$tmp/new/node"
    export PATH="$tmp/new/node/bin:$PATH"
    node_path="$install_dir/node/bin/node"
  fi

  say "Downloading openw"
  mkdir "$tmp/new/app"
  curl -fsSL "https://codeload.github.com/$REPO/tar.gz/$ref" -o "$tmp/openw.tar.gz" || die "could not download openw ($ref)."
  tar -xzf "$tmp/openw.tar.gz" -C "$tmp/new/app" --strip-components=1

  say "Building"
  # stdin is this script when piped from curl, so children must not read it.
  if ! (
    cd "$tmp/new/app"
    npm ci --ignore-scripts --no-audit --no-fund
    npm run build
    npm prune --omit=dev --ignore-scripts --no-audit --no-fund
  ) </dev/null >"$tmp/log" 2>&1; then
    tail -n 20 "$tmp/log" >&2
    die "the build failed (see above)."
  fi
  node "$tmp/new/app/dist/cli.js" --version </dev/null >/dev/null || die "the new version does not start."

  [ ! -e "$install_dir" ] || mv "$install_dir" "$tmp/old"
  mv "$tmp/new" "$install_dir"

  rm -f "$launcher"
  cat >"$launcher" <<EOF
#!/bin/sh
$MARKER
node="$node_path"
[ -x "\$node" ] || node=node
exec "\$node" "$install_dir/app/dist/cli.js" "\$@"
EOF
  chmod +x "$launcher"

  printf '\n  openw %s is ready.\n\n' "$("$launcher" --version </dev/null)"
  add_to_path
  say "Start with:  openw"
  printf '\n'
}

# Wrapped in a function so a download cut off halfway runs nothing.
main "$@"
