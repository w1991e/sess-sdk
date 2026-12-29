#!/usr/bin/env bash
# Builds a plugin ZIP the owner uploads, a bundle's contents at the ZIP's root:
#   default     Claude's directory, listings/plugin: .claude-plugin/plugin.json and the icon beside it,
#               the README and the five signed skills. No root plugin.json, mcp.json or .mcp.json
#               (Claude's validation restricts another provider's server configuration there).
#   --openai    OpenAI's bundle in its Codex format, listings/openai-plugin: .codex-plugin/plugin.json
#               and .mcp.json beside the icons and the five signed skills. No root plugin.json (it
#               takes precedence over the Codex one) or mcp.json (it belongs to the other format).
# Both hold exactly the files named here and in listing.json, with no directory entries: any other
# file in the bundle, a missing one or a symbolic link is refused; a .DS_Store is left out.
# Both have a fixed order, times and modes, so with the same `zip` tool the same files give the same
# ZIP. Each is named for the version its manifest carries. A refused ZIP is not left behind.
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
links="$(find "$bundle" -type l)"
[ -z "$links" ] || refuse "the bundle holds a symbolic link: $links"
if [ "$openai" = 1 ]; then
  [ ! -e "$bundle/plugin.json" ] ||
    refuse "the bundle carries a root plugin.json, which takes precedence over .codex-plugin/plugin.json"
  [ ! -e "$bundle/mcp.json" ] ||
    refuse "the bundle carries a root mcp.json, which belongs to the other format"
else
  for root in plugin.json mcp.json .mcp.json; do
    [ ! -e "$bundle/$root" ] ||
      refuse "the bundle carries a root $root, which Claude's directory must not"
  done
fi
# Each bundle's own files, then its signed skills: Claude's in place, OpenAI's as copies beside its
# copies of the icons listing.json names.
expected="$(node -e "
  const p = JSON.parse(require('node:fs').readFileSync(process.argv[1], 'utf8'));
  const skills = p.providers.agentPlugin.skills.files;
  const [own, named] =
    process.argv[2] === '1'
      ? [['.codex-plugin/plugin.json', '.mcp.json'], [...skills, ...p.icons.files]]
      : [['.claude-plugin/plugin.json', '.claude-plugin/icon.png', 'README.md'], skills];
  const paths = named.map((f) => f.path.replace(/^listings\/(plugin\/)?/, ''));
  console.log([...own, ...paths].join('\n'));
" "$here/listing.json" "$openai" | LC_ALL=C sort)"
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
entries="$(unzip -Z1 "$out")"
[ "$(printf '%s\n' "$entries" | LC_ALL=C sort)" = "$expected" ] ||
  refuse "$out does not hold exactly the bundle's files"
printf '%s\n' "$entries"
shasum -a 256 "$out"
