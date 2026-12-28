#!/usr/bin/env bash
# Run the same offline connector checks as the adapter tests. Requires local dependencies.
# No Claude installation, account, model trial, scratch plugin or live Sess connection.
set -euo pipefail
cd "$(dirname "$0")/.."
exec ./node_modules/.bin/vitest run tests/plugin-skills.test.ts tests/eval-*.test.ts \
  tests/receipts.test.ts tests/recent.test.ts
