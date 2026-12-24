#!/usr/bin/env bash
# Builds a plugin ZIP the owner uploads, a bundle's contents at the ZIP's root:
#   default     Claude's directory, listings/plugin: .claude-plugin/plugin.json one directory deep,
#               and no root plugin.json or mcp.json (Claude's validation restricts another
#               provider's server configuration there).
#   --portable  the portable bundle for OpenAI, listings/openai-plugin: plugin.json and mcp.json at
#               the root, beside the icons and the five signed skills.
# Each is named for the version its manifest carries.
#
# Usage: adapters/mcp/scripts/plugin-zip.sh [--portable] [out.zip]
#   (default adapters/mcp/.artifacts/sess-plugin-<version>.zip, or sess-openai-plugin-<version>.zip)
set -euo pipefail

here="$(cd "$(dirname "$0")/.." && pwd)"
portable=0
if [ "${1:-}" = "--portable" ]; then
  portable=1
  shift
fi
if [ "$portable" = 1 ]; then
  bundle="$here/listings/openai-plugin"
  manifest="plugin.json"
  name="sess-openai-plugin"
else
  bundle="$here/listings/plugin"
  manifest=".claude-plugin/plugin.json"
  name="sess-plugin"
fi
version="$(node -p "JSON.parse(require('node:fs').readFileSync(process.argv[1], 'utf8')).version" \
  "$bundle/$manifest")"
out="${1:-$here/.artifacts/$name-$version.zip}"
mkdir -p "$(dirname "$out")"
out="$(cd "$(dirname "$out")" && pwd)/$(basename "$out")"

rm -f "$out"
(cd "$bundle" && zip -r -X -q "$out" . -x '*.DS_Store')
entries="$(unzip -Z1 "$out")"
has() { printf '%s\n' "$entries" | grep -Fxq "$1"; }
if [ "$portable" = 1 ]; then
  for root in plugin.json mcp.json; do
    has "$root" || { echo "$out has no $root at its root" >&2; exit 1; }
  done
else
  has '.claude-plugin/plugin.json' || { echo "$out has no .claude-plugin/plugin.json at its root" >&2; exit 1; }
  for root in plugin.json mcp.json .mcp.json; do
    if has "$root"; then
      echo "$out carries a root $root, which Claude's directory must not" >&2
      exit 1
    fi
  done
fi
printf '%s\n' "$entries"
shasum -a 256 "$out"
