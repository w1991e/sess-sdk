#!/usr/bin/env bash
# Assembles a scratch copy of the Claude plugin with its eval suite, and prints the commands that run
# it (the plugin skills eval sheet of 2026-12-13). It runs no eval itself: every
# run is a real model call on the signed-in account, so whoever runs it chooses when.
#
# The suite lives beside the bundle (listings/plugin-evals), never inside it, so the folder the
# directory reads ships no test files. Claude Code reads a suite only from inside the plugin it tests,
# so the scratch copy is the bundle with the suite as its evals/. Its mocks answer every Sess tool,
# with separate reads and writes. Check the recorded calls before relying on a run.
#
# Usage (from anywhere): adapters/mcp/scripts/plugin-evals.sh
set -euo pipefail

here="$(cd "$(dirname "$0")/.." && pwd)"
bundle="$here/listings/plugin"
suite="$here/listings/plugin-evals"
need="2.1.305"

[ -f "$bundle/.claude-plugin/plugin.json" ] || { echo "no Claude plugin manifest in $bundle" >&2; exit 1; }
[ -d "$suite/mocks/sess" ] || { echo "no eval suite with Sess mocks at $suite" >&2; exit 1; }
[ -s "$suite/mocks/sess/_tools.json" ] || { echo "missing mock catalog, run npm run listing" >&2; exit 1; }
[ ! -e "$bundle/evals" ] || { echo "$bundle/evals exists: the bundle must ship no test files" >&2; exit 1; }

have="$(claude --version 2>/dev/null | awk '{print $1}')" || have=""
older() { # true when $1 is an older version than $2
  awk -v a="$1" -v b="$2" 'BEGIN { n = split(a, x, "."); split(b, y, ".");
    for (i = 1; i <= 3; i++) { if (x[i] + 0 < y[i] + 0) exit 0; if (x[i] + 0 > y[i] + 0) exit 1 } exit 1 }'
}
if [ -z "$have" ]; then
  echo "warning: claude not found; directory validation needs Claude Code $need or later" >&2
elif older "$have" "$need"; then
  echo "Claude Code $have is older than $need, which directory validation needs" >&2
  exit 1
fi

tmp="${TMPDIR:-/tmp}"
scratch="$(mktemp -d "${tmp%/}/sess-plugin-evals.XXXXXX")"
cp -R "$bundle" "$scratch/sess"
cp -R "$suite" "$scratch/sess/evals"
cases="$(find "$scratch/sess/evals" -name case.yaml | wc -l | tr -d ' ')"
tool_names="$(node -p "require(process.argv[1]).tools.map(t => t.name).join(', ')" "$scratch/sess/evals/mocks/sess/_tools.json")"
rev="$(git -C "$here" rev-parse --short HEAD 2>/dev/null || echo "an unknown commit")"
[ -z "$(git -C "$here" status --porcelain -- listings 2>/dev/null)" ] || rev="$rev with uncommitted changes"

cat <<EOF
Assembled a scratch copy (not the bundle) at:
  $scratch/sess
  the bundle at $rev, with the suite as evals/:
  $cases cases. The mock catalog comes from the full hosted grant.
  $tool_names

This script makes no model calls. Each trial below can use multiple model calls on your account.
Use Claude Code $need or later on a machine where mocks are allowed. Get approval for the
machine and estimated cost before either step. Do not disable managed settings.

Both smoke commands use --keep-temp. This retains the whole trial directory locally.
Include this in the approval. Keep it private, inspect locally and do not upload raw files.
A call count or trace path alone cannot establish what happened.

  cd "$scratch/sess" &&
  claude plugin validate --strict --profile directory . &&
  claude plugin eval . --trust-plugin --mocks record --ablation none --no-publish --case 49-last-weeks-approvals --runs 1 --threshold 1 --keep-temp --json smoke-49.json

Stop on a missing trace, incomplete report, unexpected server, abort, error or failed grade.
Inspect every call and reply locally. For 49, require only sess_receipts list calls with both
UTC bounds (14 Dec inclusive to 21 Dec exclusive, 2026). No answer may be opened or inferred
from metadata. This helper cannot check reports or stop a trial for you.
Only after the first trace and reply pass, run the second approved trial once:

  claude plugin eval . --trust-plugin --mocks record --ablation none --no-publish --case 56-sams-form-no-request --runs 1 --threshold 1 --keep-temp --json smoke-56.json

For 56, require one sess_response call with only {"recent":true}. Any other call may only be
sess_response with a listed item's handle and revision. The reply must not claim to know which
item was Sam's from the list alone. Stop on any mismatch, error, abort, failed grade, missing
trace, incomplete report or unexpected server. Keep the two smoke directories private.
Only after the separate full-run decision, use the three commands below.

  claude plugin eval . --trust-plugin --mocks record --ablation none --no-publish --tag loads --threshold 0.66
  claude plugin eval . --trust-plugin --mocks record --ablation none --no-publish --tag none --threshold 1
  claude plugin eval . --trust-plugin --mocks record --ablation none --no-publish --tag routes --threshold 1

Use all three commands with three runs per case and no baseline. Keep these thresholds:
  loads (33)      Load the expected skill in at least two runs.
                  Inspect every guard abort, even if the case meets the threshold.
  none (10)       No skill or Sess tool in any run.
  routes (18)     Check exclusions on every run, including read-only link inspection
                  and sharing only what was asked for. Inspect operations, sequence and
                  replies in the report. A routing score alone cannot prove the task succeeded.
                  For 11 and 15, record whether the questions were asked in the chat or on a
                  Sess page. Either passes.

A managed MCP configuration may prevent mocks from loading. Do not change that configuration.
--mocks off starts real servers and provides no mock-call evidence. A skill load alone
cannot pass a routing check. Use an authorized environment with mocks for the full suite
or keep actual tool evidence from the approved preview exercise separate.
Results: $scratch/sess/evals/results/<timestamp>/ (aggregate-result.json, report.html).
EOF
