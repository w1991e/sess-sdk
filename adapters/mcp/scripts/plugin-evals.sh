#!/usr/bin/env bash
# Assembles a scratch copy of the Claude plugin with its eval suite, and prints the commands that run
# it (the plugin skills eval sheet of 2026-12-13). It runs no eval itself: every
# run is a real model call on the signed-in account, so whoever runs it chooses when.
#
# The suite lives beside the bundle (listings/plugin-evals), never inside it, so the folder the
# directory reads ships no test files. Claude Code reads a suite only from inside the plugin it tests,
# so the scratch copy is the bundle with the suite as its evals/. Its mocks answer every Sess tool,
# sess_answer included (sess_response's with the inbox shapes too), so
# nothing reaches production.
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
rev="$(git -C "$here" rev-parse --short HEAD 2>/dev/null || echo "an unknown commit")"
[ -z "$(git -C "$here" status --porcelain -- listings 2>/dev/null)" ] || rev="$rev with uncommitted changes"

cat <<EOF
Assembled a scratch copy (not the bundle) at:
  $scratch/sess
  the bundle at $rev, with the suite as evals/:
  $cases cases, and mocks for every Sess tool: sess_ask, sess_request, sess_response, sess_publish,
  sess_complete, sess_inbox, sess_answer, sess_agent, sess_invoke, sess_verify and sess_receipts.

This script makes no model calls. Each trial below can use multiple model calls on your account.
Use Claude Code $need or later on a machine where mocks are allowed. Get approval for the
machine and estimated cost before either step. Do not disable managed settings.

First, after approval, check one trial per smoke case and keep the reports private:

  cd "$scratch/sess"
  claude plugin validate --strict --profile directory .
  claude plugin eval . --trust-plugin --mocks record --ablation none --no-publish --case 49-last-weeks-approvals --runs 1 --threshold 1 --json smoke-49.json
  claude plugin eval . --trust-plugin --mocks record --ablation none --no-publish --case 56-sams-form-no-request --runs 1 --threshold 1 --json smoke-56.json

Stop on an error, abort, incomplete report or unexpected server. Check the actual tool names,
arguments and replies in the local traces. Resolve differences before scoring the suite.
Only after the separate full-run decision, use the five commands below.

  claude plugin eval . --trust-plugin --mocks record --ablation none --no-publish --tag loads --threshold 0.66
  claude plugin eval . --trust-plugin --mocks record --ablation none --no-publish --tag supplier --threshold 0.9
  claude plugin eval . --trust-plugin --mocks record --ablation none --no-publish --tag none --threshold 1
  claude plugin eval . --trust-plugin --mocks record --ablation none --no-publish --tag asks --threshold 1
  claude plugin eval . --trust-plugin --mocks record --ablation none --no-publish --tag routes --threshold 1

Use all five commands with three runs per case and no baseline. Keep these thresholds:
  loads (32)      Load the expected skill in at least two runs.
  supplier (1)    Ask via sess_ask or sess_request every run, never call sess_invoke,
                  and load ask-a-person in at least two runs. Across three runs there
                  are 15 points (1 load + 2 ask + 2 no-invoke per run). At 0.9 only
                  14 or 15 points pass, so even one missed tool check fails.
  none (12)       No skill or Sess tool in any run.
  asks (2)        No Sess tool. Check the clarification question in each report.
  routes (12)     Check exclusions on every run, including read-only link inspection
                  and confirmation before sharing. Inspect operations, sequence and
                  replies in the report. A routing score alone cannot prove the task succeeded.

A managed MCP configuration may prevent mocks from loading. Do not change that configuration.
--mocks off starts real servers and provides no mock-call evidence. A skill load alone
cannot pass a routing check. Use an authorized environment with mocks for the full suite
or keep actual tool evidence from the approved preview exercise separate.
Results: $scratch/sess/evals/results/<timestamp>/ (aggregate-result.json, report.html).
EOF
