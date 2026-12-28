# Changelog

## 0.5.0

Prepared, not yet published.

- Sess's refusal because a receipt is restricted or was deleted is now that refusal,
  `EVIDENCE_RESTRICTED` or `EVIDENCE_DELETED`, not retryable. A read was `UNAVAILABLE`, and a publish
  or complete was `MUTATION_OUTCOME_UNKNOWN`; both said the call could be repeated. A refused read
  returns no answer and changes nothing. While a receipt is restricted, a saved publish or complete is
  kept, so the same call can go through once the restriction is lifted. After a deletion it cannot,
  and the exchange is blocked. The same holds when Sess has accepted a completion but refuses to let
  it be read back.
- The refusal of a value over its length limit now also says that what the person must approve goes
  unchanged in one or more text components.
- The message for an exchange whose publish or complete is saved and not confirmed now says what is so
  and that only that same call can settle it.
- Depends on `@sess.si/sdk` 0.12.1 (was 0.10.0). The SDK's changelog lists what changed since 0.10.0.
- The tools' descriptions and messages, the `sess` skill and the README say what the plugin does and
  what a link permits, and no longer whom to give a link to, whom to tell, or when to stop. A blocked
  exchange's messages say that the plugin releases no answer from it and sends nothing more for it. A
  repeated publish or complete is said never to be applied twice. Tool names, inputs and results are
  unchanged.

## 0.4.1

- Depends on `@sess.si/sdk` 0.10.0 (was 0.9.0), resolved from the registry. It verifies the
  receipts Sess issues. The SDK's changelog lists what changed since 0.9.0.
- Messages and docs say "exchange" where they said "interaction". Tool names, inputs and results
  are unchanged.
- The `sess` skill forbids submitting, opening or fetching only a form or Sess link the agent
  created itself.

## 0.4.0

- Depends on `@sess.si/sdk` 0.9.0 (was 0.5.0), resolved from the registry. It verifies the
  receipts Sess issues. The SDK's changelog lists what changed since 0.5.0.
- The development dependencies the tests use are updated (no change to what is installed with the
  plugin).

## 0.3.0 — 2026-11-22

- Depends on `@sess.si/sdk` 0.5.0 (was 0.4.0; sha256 `84f6e005…7f24`), resolved from the
  registry. It verifies the receipts Sess issues.
- Sess's tighter text limits: title 60, description 200, heading 40, field label 40, field help
  120, option label 30, record key 24, button 16; every other limit is unchanged.

## 0.2.0 — 2026-11-19

- Depends on `@sess.si/sdk` 0.4.0 (was 0.1.0; sha256 `24408ed8…5187`), resolved from the
  registry. It verifies the receipts Sess issues.
- A receipt newer than this plugin can check (the SDK's `receipt_newer`, code `RECEIPT_NEWER`: a
  later Sess receipt type, or a revision envelope above `sess_revision: 2`) is a new tool error,
  `RECEIPT_NEWER`, class `configuration`: "This receipt is newer than @sess.si/openclaw
  <version>. Update @sess.si/openclaw to check it. No answer data was returned." It is never
  `VERIFICATION_FAILED` and never blocks. `sess_response` releases no answer data with it and
  records nothing; `sess_publish` and `sess_complete`, which verify the answer again before
  advancing, send nothing. After an update, the same handle proceeds. On `@sess.si/sdk` 0.3.0 a
  newer receipt cannot be told from a bad one: it blocks the interaction with
  `VERIFICATION_FAILED`.

## 0.1.0 — 2026-11-01

- The first stable release, published to the `latest` dist-tag. `next` stays at the last release
  candidate, `0.1.0-rc.5`. The tools, their arguments and their results are those of
  `0.1.0-rc.5`, unchanged.
- Depends on `@sess.si/sdk` 0.1.0 (sha256 `a0745188…9b97`), resolved from the registry, instead of
  0.1.0-rc.8.
- The SDK now sends its own User-Agent, so requests carry
  `User-Agent: sess-openclaw/0.1.0 sess-sdk/0.1.0 node/<version>`: this plugin's token first, then
  the SDK's. The plugin passes its token as the SDK's `userAgent` option instead of rewriting the
  header in its guarded fetch.
- A create refused under the workspace's plan (429 `PLAN_LIMIT_REACHED`) is reported by the SDK
  itself as a refusal; the tool result is unchanged (`PLAN_LIMIT_REACHED`, class
  `create_rejected`).
- The SDK's other changes since 0.1.0-rc.8 (commerce helpers, a clearer message for an API key
  Sess does not accept, request IDs that withhold short-link tokens) do not change what the tools
  return: the plugin reports its own fixed messages and does not relay request IDs.

## 0.1.0-rc.5

- Still depends on `@sess.si/sdk` 0.1.0-rc.8; no dependency changes. Requests carry
  `User-Agent: sess-openclaw/0.1.0-rc.5`.
- Setup and doctor no longer print a line starting with `credential:`. OpenClaw's log redaction
  masks the rest of such a line ("credential: \*\*\*"), so the variable name was hidden. The lines
  now start with `API key source:` and still show only the variable name and whether it is set,
  never the key. When it is not set, doctor says so in a sentence: "API key source: SESS_API_KEY
  is not set in this CLI process; the running Gateway needs it in its own environment."
- Doctor reads the authored config that setup writes and reports the four tools as allowed when
  `tools.alsoAllow` (or a restrictive `tools.allow`) lists them; it lists only the missing ones when
  some are, and asks to add them only when none are. Before, it always said "optional; add ...".
- README: the four tools have no consent prompt of their own; allowing them is
  `openclaw sess setup --yes`. It says what the install asks, as reproduced on OpenClaw 2026.10.3
  and 2026.10.7: with the Gateway running, only the npm question (the Gateway accepts the
  capabilities without listing them); with it stopped, also the capability list and a second
  question. The README also says what to answer when OpenClaw warns that the package comes from
  npm, not ClawHub.
- Skill: when the model reports the person's answer, it says the answer is verified (Sess checked
  its signed receipt).
- The OpenClaw peer is now `2026.10.3 || 2026.10.7`, and `openclaw sess doctor` no longer warns on
  OpenClaw 2026.10.7 (it still warns on any other host version). 2026.10.3 remains the qualified
  host. `compatibility.json` records 2026.10.7 as a preview rehearsal: one agent-turn round trip on
  the Sess preview with adapter 0.1.0-rc.4 on 27 October, not qualification; the production host
  run will upgrade that entry. The 2026.10.3 record now says its evidence came from an isolated local
  Sess runtime and preview rehearsals, with no production run yet.

## 0.1.0-rc.4

- Still depends on `@sess.si/sdk` 0.1.0-rc.8 (sha256 `b533935b…4c95`); no dependency changes.
- Every request to Sess carries `User-Agent: sess-openclaw/0.1.0-rc.4`, set by the plugin's
  guarded fetch (rc.8 sends no User-Agent of its own). An SDK that sends its own token keeps it
  after this one.
- A create that Sess refuses under the workspace's plan (HTTP 429 `PLAN_LIMIT_REACHED`) is now a
  definite refusal: `sess_request` fails with `PLAN_LIMIT_REACHED` (class `create_rejected`) and a
  fixed message, and a redelivery of the same host call reports the same and sends nothing. Before,
  it was `CREATE_OUTCOME_UNKNOWN` ("a Session may exist") and kept as `create_unknown`, though
  nothing had been created. Sess's own message and its link are not relayed. A plain rate limit
  (429 without that code) is still an unknown create outcome.
- The packed check also checks the exact tarball's hygiene (no source maps, test fixtures,
  non-public hosts, credential-shaped strings or internal references), and `compatibility.json`
  no longer carries internal references.
- `compatibility.json` records the publication of `0.1.0-rc.3` on the npm dist-tag `next`
  (2026-10-23): registry SHA-256 and integrity, SLSA provenance and release run 39995130479.
  Earlier publications are listed under `earlierPublications`.

## 0.1.0-rc.3 (published 2026-10-23)

- Depends on `@sess.si/sdk` 0.1.0-rc.8 (was 0.1.0-rc.7), resolved from the registry (sha256
  `b533935b…4c95`). Form-2 receipts verify: rc.8 bundles the renderer identities
  `sess-html-form-1` and `sess-html-form-2`, so `sess_response`, and the re-verification before
  `sess_publish` and `sess_complete`, accept an answer given on Sess's form-2 renderer and verify
  it offline. With rc.7 (in 0.1.0-rc.2) every such answer failed verification. Any other identity
  is checked against the issuer's signed renderer list (Sess's published renderer list); a list that
  cannot be read is a retryable `UNAVAILABLE`, never a verified answer.
- Sess's length limits for what a person reads, in Unicode code points (were UTF-16 units and
  200/1,000/4,000): title 80, description 280, heading 60, field and option labels 60, field
  description 160, action label 24, record caption 200, record key 40 and string value 200, text
  4,000, with Sess's own wording (SURFACE_TEXT_DOCS) and error sentences. Each such
  field in the tool schema has a one-line purpose and style, `maxLength` and `examples`; the
  interaction schema has one complete example and `sess_request`'s description the style lines.
- A value over its limit fails with `INVALID_ARGUMENTS` plus `field` (a JSON pointer), `limit` and
  `length`, and a message ending with the fix; nothing is truncated. A Sess length refusal on
  create carries the same fields when the SDK reports them.
- `compatibility.json` records the publication of `0.1.0-rc.2` on the npm dist-tag `next`
  (2026-10-19): registry SHA-256 and integrity, SLSA provenance and release run 39189334190.

## 0.1.0-rc.2 (published 2026-10-19)

- Depends on `@sess.si/sdk` 0.1.0-rc.7 (was 0.1.0-rc.5).
- Prose and printed strings say "Sess", not "SESS": tool descriptions, errors, notes, setup and
  doctor output. The link the person opens is the "Sess link" in tool notes and doctor output.
  Tool names, schemas (version 1) and environment variable names are unchanged.
- README and package description say "Sess" in prose and "Sess link"; package keywords and the
  Sess homepage.
- README "First interaction" now starts from a real message of your own: paste or forward it into
  your dashboard conversation, the agent drafts a reply, and you edit, approve or stop it through
  Sess before it goes anywhere. The plugin ships no sample message; a synthetic sample is shown for
  illustration only. The reset-isolation limitation is disclosed as before.
- `compatibility.json` records the publication of `0.1.0-rc.1` on the npm dist-tag `next`
  (2026-10-17): registry SHA-256 and integrity, SLSA provenance and release run 38990667691.

## 0.1.0-rc.1 (published 2026-10-17)

- Native OpenClaw plugin `sess` with four optional tools: `sess_request`, `sess_response`,
  `sess_publish`, `sess_complete` (tool schema version 1, closed schemas).
- Host binding to agent, session key and session incarnation; live invocation guard on every
  dispatch and durable state write.
- Durable interaction records in OpenClaw plugin state (bounded, non-evicting).
- Full SDK receipt verification before an answer is returned as verified.
- After verification, a fresh authenticated read must show the Session still at the requested
  revision (or completed at it) with the same accepted event before an answer is accepted or
  released; progress blocks, a failed read is retryable `UNAVAILABLE`, and a concurrent local
  change is a conflict. No answer data is released in any of these cases (review R-01).
- Every tool result is released only after re-asserting the live invocation authority, including
  terminal `completed` shortcuts (review R-02).
- Capacity: completed and blocked interactions and their create claims move atomically into a
  retained archive outside active admission; claims are never deleted, so late redelivery of an old
  host call never creates another Session. The first call after upgrade migrates the earlier
  single-namespace layout (resumable, idempotent, collision-checked) and fences older plugin
  versions. `openclaw sess doctor` shows redacted counts; `openclaw sess prune` (dry run by default)
  compacts only terminal human links.
- `AUTHORITY_REVOKED` after a created and saved request now says to redeliver the original call.
- Archival treats a destination compacted by a concurrent `prune --apply` as moved, so it never
  restores a stale pre-prune copy (with its human link) into active.
- `openclaw sess doctor` (no network, no secrets). Bundled `sess` skill.
- Real-host qualification on OpenClaw 2026.10.3 (Node 24) used the then-pinned
  `@sess.si/sdk` 0.1.0-rc.3 candidate (held; library source unchanged in rc.4). The package now
  depends on the pinned 0.1.0-rc.5 (`release/sdk-candidate.json`), published on npm under the
  `next` dist-tag; CI installs it from the registry, verifies name, version and integrity against
  the pin, and re-runs the packed-artifact and host-install checks. The loopback candidate-serving
  mode (`scripts/candidate-sdk.mjs`) is removed.
- Release preparation for `openclaw-v0.1.0-rc.1`: the publication path is a stage-only npm trusted
  publisher. The release workflow stages the tested tarball on the dist-tag `next` (every `-rc.N`;
  never `latest`), and nothing is installable until a maintainer approves the staged version with
  npm 2FA. The `0.0.0-stage` placeholder is deprecated with a pointer to `@next` before the first
  release. Preparing the candidate publishes nothing.
