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
need="2.1.269"

[ -f "$bundle/.claude-plugin/plugin.json" ] || { echo "no Claude plugin manifest in $bundle" >&2; exit 1; }
[ -d "$suite/mocks/sess" ] || { echo "no eval suite with Sess mocks at $suite" >&2; exit 1; }
[ ! -e "$bundle/evals" ] || { echo "$bundle/evals exists: the bundle must ship no test files" >&2; exit 1; }

have="$(claude --version 2>/dev/null | awk '{print $1}')" || have=""
older() { # true when $1 is an older version than $2
  awk -v a="$1" -v b="$2" 'BEGIN { n = split(a, x, "."); split(b, y, ".");
    for (i = 1; i <= 3; i++) { if (x[i] + 0 < y[i] + 0) exit 0; if (x[i] + 0 > y[i] + 0) exit 1 } exit 1 }'
}
if [ -z "$have" ]; then
  echo "warning: claude not found; the eval command needs Claude Code $need or later" >&2
elif older "$have" "$need"; then
  echo "Claude Code $have is older than $need, which the eval command needs" >&2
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

Run these yourself; each case is three real model calls on your account (Claude Code $need or later):

  cd "$scratch/sess"
  claude plugin validate --strict --profile directory .
  claude plugin eval . --trust-plugin --ablation none --no-publish --tag loads --threshold 0.66
  claude plugin eval . --trust-plugin --ablation none --no-publish --tag none --threshold 1
  claude plugin eval . --trust-plugin --ablation none --no-publish --tag asks --threshold 1
  claude plugin eval . --trust-plugin --ablation none --no-publish --tag routes --threshold 1

The first runs the 33 prompts that must load a skill: each passes when its skill loads in at least
2 of 3 runs (a case scores the share of its runs that pass); one of them, a question for another
party's agent, also fails a run that calls sess_invoke. At this threshold a tool a case must never
call is not held: two good runs and one forbidden call still score 2/3. So a prompt whose skill
must load in 2 of 3 runs and that must never call a tool is two cases: its loads case, and a twin
under routes (threshold 1) that fails on one forbidden call in any run. The second runs the 12
prompts marked none: each passes only when no skill loads and no Sess tool is called in any of its
3 runs. The third runs the two prompts marked asks (a way to reach an agent, its purpose unsaid):
each passes only when no Sess tool is called in any of its 3 runs; read the report for the one
question it asks. The fourth runs the 10 prompts marked routes (checking a receipt, reading and
exporting receipts, a group that looks complete, and the twins of finding a form sent yesterday,
which never calls sess_request, and of verifying the user's agent, which never calls sess_verify):
each passes only when no Sess tool outside its route is called in any of its 3 runs. What a grader
cannot see (which action a tool was called with, and what a retry reuses) is in each case's
description: read it in the report.
Where a managed MCP configuration gives the organization exclusive control of MCP servers, the mocks
cannot load and every run errors before any model call: add --mocks off to each eval command. That run
proves only the skill-loading half (its "no Sess tool" grader has no mock calls to read), as accepted
on 13 Dec at 05:52Z; do not change the managed configuration for it. The routes cases have no
skill-loading half, so a run with --mocks off proves nothing of them.
Results: $scratch/sess/evals/results/<timestamp>/ (aggregate-result.json, report.html).
EOF
