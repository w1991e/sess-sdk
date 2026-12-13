#!/usr/bin/env bash
# Builds the plugin ZIP the founder uploads: listings/plugin's contents at the ZIP's root, so
# .claude-plugin/plugin.json is one directory deep. Named for the version Claude's manifest carries.
#
# Usage: adapters/mcp/scripts/plugin-zip.sh [out.zip]   (default adapters/mcp/.artifacts/sess-plugin-<version>.zip)
set -euo pipefail

here="$(cd "$(dirname "$0")/.." && pwd)"
bundle="$here/listings/plugin"
version="$(node -p "JSON.parse(require('node:fs').readFileSync(process.argv[1], 'utf8')).version" \
  "$bundle/.claude-plugin/plugin.json")"
out="${1:-$here/.artifacts/sess-plugin-$version.zip}"
mkdir -p "$(dirname "$out")"
out="$(cd "$(dirname "$out")" && pwd)/$(basename "$out")"

rm -f "$out"
(cd "$bundle" && zip -r -X -q "$out" . -x '*.DS_Store')
entries="$(unzip -Z1 "$out")"
if ! printf '%s\n' "$entries" | grep -Fxq '.claude-plugin/plugin.json'; then
  echo "$out has no .claude-plugin/plugin.json at its root" >&2
  exit 1
fi
printf '%s\n' "$entries"
shasum -a 256 "$out"
