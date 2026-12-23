#!/bin/sh
# Install vx (verleihnix) on Linux: the newest release's single binary, no Node and no npm needed.
#
#   curl -fsSL https://raw.githubusercontent.com/KLIXPERT-io/verleihnix/main/install.sh | sh
#
# Settings, as environment variables of `sh`:
#   VX_VERSION=0.3.0        one exact release (default: the newest)
#   VX_INSTALL_DIR=<dir>    where vx goes (default: ~/.local/bin)
#
# The order is that of `vx update` (src/cli/update.mjs): download beside the target, compare the
# published sha256, start it once, then rename it into place. Whatever fails before the rename
# leaves the vx that was there. Everything is in main, called on the last line, so a script that was
# cut off on the way here does nothing.
set -eu

RELEASES=https://github.com/KLIXPERT-io/verleihnix/releases

fail() {
  echo "error  $1" >&2
  [ -z "${2:-}" ] || echo "       hint: $2" >&2
  exit 1
}

main() {
  case "$(uname -s)-$(uname -m)" in
    Linux-x86_64 | Linux-amd64) target=linux-x64 ;;
    Linux-aarch64 | Linux-arm64) target=linux-arm64 ;;
    *) fail "vx has no binary for $(uname -s) on $(uname -m)" "It is built for Linux on x64 and arm64." ;;
  esac
  for tool in curl sha256sum mktemp; do
    command -v "$tool" >/dev/null 2>&1 || fail "$tool is not installed" "Install it and run this again."
  done

  version=${VX_VERSION:-}
  if [ -z "$version" ]; then
    # This page redirects to releases/tag/v<version>: no API, so no rate limit and no JSON to read.
    latest=$(curl -fsSLI -o /dev/null -w '%{url_effective}' "$RELEASES/latest") || fail "cannot reach $RELEASES"
    version=${latest##*/}
  fi
  version=${version#v}
  case "$version" in
    *[!0-9A-Za-z.-]*) fail "\"$version\" is not a version" "Use one like VX_VERSION=0.3.0." ;;
    [0-9]*.[0-9]*.[0-9]*) ;;
    *) fail "\"$version\" is not a version" "Use one like VX_VERSION=0.3.0, or see $RELEASES." ;;
  esac

  dir=${VX_INSTALL_DIR:-$HOME/.local/bin}
  mkdir -p "$dir" 2>/dev/null || fail "cannot create $dir" "Set VX_INSTALL_DIR to a directory you own."
  dir=$(cd "$dir" && pwd)
  # Beside the target, so that the last step is one rename on one file system.
  tmp=$(mktemp -d "$dir/.vx.XXXXXX" 2>/dev/null) || fail "this user may not write to $dir" "Set VX_INSTALL_DIR to a directory you own."
  trap 'rm -rf "$tmp"' EXIT
  trap 'exit 130' INT
  trap 'exit 143' TERM

  name=vx-$version-$target
  from=$RELEASES/download/v$version
  echo "downloading $name (about 125 MB)"
  curl -fsSL -o "$tmp/$name.sha256" "$from/$name.sha256" || fail "release v$version has no $name" "See $RELEASES."
  if [ -t 2 ]; then progress=--progress-bar; else progress=-sS; fi
  curl -fL "$progress" -o "$tmp/$name" "$from/$name" || fail "the download of $name broke off" "Run this again."
  (cd "$tmp" && sha256sum -c "$name.sha256" >/dev/null 2>&1) ||
    fail "the download does not match its published sha256; nothing was installed" "Run this again. If it stays, the release is damaged."

  chmod 755 "$tmp/$name"
  # The first start also unpacks the engine into its cache.
  said=$("$tmp/$name" --version 2>&1 </dev/null) || said="it does not start: $said"
  [ "$said" = "$version" ] ||
    fail "vx $version does not run on this machine; nothing was installed
$said" "It needs glibc 2.28 or newer, so not Alpine, and a cache directory it can write (VX_CACHE_DIR)."
  mv -f "$tmp/$name" "$dir/vx"
  echo "installed vx $version: $dir/vx"

  if [ -d "${CLAUDE_CONFIG_DIR:-$HOME/.claude}" ]; then
    "$dir/vx" skills install </dev/null || echo "warning  the agent skills are not all installed; see above" >&2
  else
    echo "for Claude Code on this machine, also run: vx skills install"
  fi

  case ":$PATH:" in
    *":$dir:"*)
      found=$(command -v vx || true)
      [ "$found" = "$dir/vx" ] || echo "warning  \`vx\` still starts $found, which comes first on your PATH" >&2
      ;;
    *) echo "$dir is not on your PATH yet; add this to your shell profile: export PATH=\"$dir:\$PATH\"" ;;
  esac
  echo "from now on, \`vx update\` installs the newest release"
}

main
