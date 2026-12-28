#!/usr/bin/env bash
# Run the same offline connector checks as the adapter tests. Requires local dependencies.
# The optional scratch copy is local only. Neither mode starts a model or connects to Sess.
set -euo pipefail
cd "$(dirname "$0")/.."
case "${1:-}" in
  --prepare-diagnostics) exec node scripts/prepare-plugin-diagnostics.mjs ;;
  "") ;;
  *) echo "usage: $0 [--prepare-diagnostics]" >&2; exit 2 ;;
esac
exec ./node_modules/.bin/vitest run tests/plugin-skills.test.ts tests/plugin-diagnostics.test.ts tests/eval-*.test.ts \
  tests/receipts.test.ts tests/recent.test.ts
