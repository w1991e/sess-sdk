#!/usr/bin/env bash
# Builds a plugin ZIP the owner uploads, a bundle's contents at the ZIP's root:
#   default     Claude's directory, listings/plugin: .claude-plugin/plugin.json one directory deep,
#               and no root plugin.json or mcp.json (Claude's validation restricts another
#               provider's server configuration there).
#   --openai    OpenAI's bundle in its Codex format, listings/openai-plugin: .codex-plugin/plugin.json
#               and .mcp.json beside the icons and the five signed skills, exactly the files
#               listing.json names. No root plugin.json (it takes precedence over the Codex one) or
#               mcp.json (it belongs to the other format). With the same `zip` tool, the same files
#               give the same ZIP: its order, times and modes are fixed.
# Each is named for the version its manifest carries. A refused ZIP is not left behind.
#
# Usage: adapters/mcp/scripts/plugin-zip.sh [--openai] [out.zip]
#   (default adapters/mcp/.artifacts/sess-plugin-<version>.zip, or sess-openai-plugin-<version>.zip)
set -euo pipefail

here="$(cd "$(dirname "$0")/.." && pwd)"
openai=0
if [ "${1:-}" = "--portable" ]; then
  echo "--portable is gone: OpenAI's bundle is no longer in the portable format. Use --openai." >&2
  exit 2
fi
if [ "${1:-}" = "--openai" ]; then
  openai=1
  shift
fi
if [ "$openai" = 1 ]; then
  bundle="$here/listings/openai-plugin"
  manifest=".codex-plugin/plugin.json"
  name="sess-openai-plugin"
else
  bundle="$here/listings/plugin"
  manifest=".claude-plugin/plugin.json"
  name="sess-plugin"
fi
# Before anything can fail: an older ZIP must not be left at the path asked for.
[ -z "${1:-}" ] || rm -f -- "$1"
version="$(node -p "JSON.parse(require('node:fs').readFileSync(process.argv[1], 'utf8')).version" \
  "$bundle/$manifest")"
out="${1:-$here/.artifacts/$name-$version.zip}"
mkdir -p "$(dirname "$out")"
out="$(cd "$(dirname "$out")" && pwd)/$(basename "$out")"

rm -f "$out"
refuse() { rm -f "$out"; echo "$1" >&2; exit 1; }
if [ "$openai" = 1 ]; then
  links="$(find "$bundle" -type l)"
  [ -z "$links" ] || refuse "the bundle holds a symbolic link: $links"
  [ ! -e "$bundle/plugin.json" ] ||
    refuse "the bundle carries a root plugin.json, which takes precedence over .codex-plugin/plugin.json"
  [ ! -e "$bundle/mcp.json" ] ||
    refuse "the bundle carries a root mcp.json, which belongs to the other format"
  # The two manifests, and OpenAI's copy of each skill and icon listing.json names.
  expected="$(node -e "
    const p = JSON.parse(require('node:fs').readFileSync(process.argv[1], 'utf8'));
    const named = [...p.providers.agentPlugin.skills.files, ...p.icons.files];
    const copies = named.map((f) => f.path.replace(/^listings\/(plugin\/)?/, ''));
    console.log(['.codex-plugin/plugin.json', '.mcp.json', ...copies].join('\n'));
  " "$here/listing.json" | LC_ALL=C sort)"
  found="$(cd "$bundle" && find . ! -type d ! -name .DS_Store | sed 's|^\./||' | LC_ALL=C sort)"
  [ "$found" = "$expected" ] ||
    refuse "the bundle's files are not the ones listing.json names (< named, > found):
$(diff <(printf '%s\n' "$expected") <(printf '%s\n' "$found") | grep '^[<>]')"
  stage="$(mktemp -d)"
  trap 'rm -rf "$stage"' EXIT
  cp -R "$bundle/." "$stage"
  # A ZIP stores local time, so the time zone is fixed with the times.
  export TZ=UTC
  find "$stage" -type f -exec chmod 644 {} + -exec touch -t 198001010000 {} +
  (cd "$stage" && find . -type f ! -name .DS_Store | LC_ALL=C sort | zip -X -D -q "$out" -@)
else
  (cd "$bundle" && zip -r -X -q "$out" . -x '*.DS_Store')
fi
entries="$(unzip -Z1 "$out")"
has() { printf '%s\n' "$entries" | grep -Fxq "$1"; }
if [ "$openai" = 1 ]; then
  [ "$(printf '%s\n' "$entries" | LC_ALL=C sort)" = "$expected" ] ||
    refuse "$out does not hold exactly the bundle's files"
else
  has '.claude-plugin/plugin.json' || refuse "$out has no .claude-plugin/plugin.json at its root"
  for root in plugin.json mcp.json .mcp.json; do
    if has "$root"; then
      refuse "$out carries a root $root, which Claude's directory must not"
    fi
  done
fi
printf '%s\n' "$entries"
shasum -a 256 "$out"
