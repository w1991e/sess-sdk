# Companion adapter contract

Internal maintainer contract for the companion packages in `adapters/`. It is not part of the
`@sess.si/sdk` package, its exports or its tarball.

| Directory           | Package             | Host boundary                                      |
| ------------------- | ------------------- | -------------------------------------------------- |
| `adapters/mcp`      | `@sess.si/mcp`      | MCP stdio server for an owner-private local client |
| `adapters/openclaw` | `@sess.si/openclaw` | Native OpenClaw plugin                             |

Both packages depend directly on one exact tested `@sess.si/sdk` version. Neither depends on,
imports or activates the other. Each has its own manifest, lockfile, build, tests, file allowlist,
version and compatibility record. The root package's exports, dependencies and `files` stay
unchanged; nothing under `adapters/` enters the root tarball.

## Four logical operations

Host tool names and schemas are versioned in each adapter. The operations and their meaning are
shared. This contract covers these four only: `@sess.si/mcp` has further tools for inboxes, for links
it is given, for agents and their runs, and for receipts, which its
[README](mcp/README.md) describes.

| Operation  | Input                                                             | Behavior                                                                                                                                            |
| ---------- | ----------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| `request`  | `interaction`                                                     | Validate, persist create intent, create once, persist Session and human URL, then return or deliver the private URL and handle **before any wait**. |
| `response` | `handle`, `revision`, optional bounded `wait_ms`                  | Authorize the handle, read or perform one bounded wait for that exact revision, and fully verify an accepted answer before returning it.            |
| `publish`  | `handle`, `expected_revision`, `response_event_id`, `interaction` | Require the matching verified, unadvanced answer; persist the exact mutation; publish or reconcile with the saved replay identity.                  |
| `complete` | `handle`, `expected_revision`, `response_event_id`                | Require the matching verified answer; persist the exact mutation; complete or reconcile; confirm the terminal state.                                |

No operation accepts model-supplied API origins, credentials, workspace IDs, raw Session IDs,
callback URLs or receipt keys. A handle is opaque, adapter-issued and bound to its host scope.

## Result envelope

Domain state is nested under `interaction`:

```ts
type AdapterResult = {
  interaction: {
    handle: string;
    revision: number;
    state: 'waiting' | 'answered' | 'completed' | 'needs_resume';
    humanUrl?: string; // only to the admitted private audience
    response?: {
      eventId: string;
      actionId: string;
      data: Record<string, unknown>;
      verified: true;
      actorAssurance: 'link_holder';
    };
  };
};
```

`waiting`: no accepted answer yet for the revision. `answered`: an exact-revision answer passed
full SDK receipt verification and was current at release. `completed`: the intended terminal state was confirmed remotely.
`needs_resume`: the local wait or process ended without server cancellation; a later authorized
call resumes the same handle. Blocked recovery, validation and authority failures use the host's
error contract, not a fifth success state.

A result never fails a client that holds the tool list of an earlier release, back to 0.13.0's. A
later release can add a field or a value, or allow a longer text or list; a client ignores a field it
does not know, and reads a value it does not know as unknown, never as a success. What a result states
about itself in a fixed value never takes a second value and is never returned where it is not true:
anything new is a new field.

## Recovery state names

`create_intent`, `create_unknown`, `waiting`, `answered`, `publish_pending`, `complete_pending`,
`completed`, `needs_resume`, `blocked`.

```text
create_intent    -> waiting                 confirmed create or validated recovery body
create_intent    -> create_unknown          dispatched; outcome not confirmed
create_intent    -> (removed) | blocked     definitive non-create (reason create_not_created)
create_intent    -> create_intent           definitive non-create under host-revoked authority (no write possible)
waiting          -> waiting | needs_resume | answered | blocked
needs_resume     -> waiting | needs_resume | answered | blocked
answered         -> answered | publish_pending | complete_pending | blocked
answered         -> completed               complete only: read shows completion at expected_revision with the
                                            matching verified answer retained; nothing sent
publish_pending  -> publish_pending | waiting (revision + 1) | blocked
complete_pending -> complete_pending | completed | blocked
```

No tool operation leaves `create_unknown`, `blocked` or `completed`; leaving `create_unknown` or
`blocked` is an explicit operator action. A block is reported only after it is persisted; a stale
observation reports a conflict.

## Invariants

- Create is never retried automatically; `create_unknown` is left only by explicit operator
  resolution.
- Publish and complete replay only the saved resource, body, `If-Match`, idempotency key and
  credential scope.
- `verified: true` only after `client.receipts.verifyResponse` for the exact Session, revision,
  event and immutable Surface. Actor assurance is `link_holder`.
- The human URL is a bearer capability: never logged, traced or placed in diagnostics.
- A wait is a bounded read. No unbounded wait, no model polling loop, no claim that an agent
  wakes up after its run has ended.
- No hosted service, webhook receiver or private host API.

## Create outcomes

- SDK outcome `not_sent` or `rejected`, or a host refusal before dispatch, means no Session exists.
  Return a non-retryable create-rejected error with no handle and no URL. The adapter deletes the
  intent, or keeps it `blocked` when it must remember a host call identity; a redelivery of that
  call reports the same class and sends nothing. Exception: when the host itself revoked the call
  before dispatch, the adapter cannot write under that revoked authority, so the intent stays
  `create_intent` and a redelivery reports create-outcome-unknown. This is the conservative
  direction; nothing is ever created twice.
- HTTP 429 `PLAN_LIMIT_REACHED` is Sess refusing the create under the workspace's plan: no Session
  exists. It is a `create_rejected` with its own stable code `PLAN_LIMIT_REACHED`, not retryable,
  and a fixed message that states only the limit (Sess's owner text and its link are not relayed).
  An SDK that predates this rejection reports it as `unknown_outcome`; a create is attempted
  exactly once, so a single-attempt coded 429 is still that refusal. A 429 without that code (a
  rate limit, `RATE_LIMITED` or none) remains `create_unknown`.
- Any other failure is `create_unknown`, unless the original create call's error yields a validated
  `SessError.getRecoveryResult()` body, which is a confirmed create (the adapter still reports the
  protocol defect). A later call cannot resolve `create_unknown`.
- If a confirmed or recovered create cannot be saved locally, return a non-retryable error saying a
  Session was created and the request must not be repeated.

## Response outcomes

- `revision` different from the handle's current revision → conflict, with no network call and no
  state change.
- `wait_ms: 0` is a single authenticated read (`sessions.retrieve`; `waitForResponse` requires a
  positive timeout). No answer while the Session is open at that revision → `waiting`.
  `WAIT_TIMEOUT` → `needs_resume`.
- Local cancellation persists `needs_resume` where possible and cancels nothing remotely.
- For a read at the handle's current revision: `NOT_INTERACTIVE`, `CLOSED_WITHOUT_RESPONSE`,
  `REVISION_SUPERSEDED` (wait or read-once path), or an answer whose Session has moved past that
  revision → `blocked`, before any answer data is released.
- `receipt_verification` with `KEY_RESOLUTION_FAILED` or `KEY_FETCH_COOLDOWN` → retryable
  unavailable. `VERIFICATION_CONTEXT_MISSING` → configuration error naming the expected-workspace
  setting. Neither records anything nor changes state.
- `receipt_newer` (`RECEIPT_NEWER`, @sess.si/sdk 0.4.0 and later: a receipt type or revision
  envelope newer than the installed SDK reads) → the adapter's `RECEIPT_NEWER` error, class
  `configuration`: not retryable until the package is updated; it records nothing, changes no state
  and releases no answer data; never `verification_failed` or `blocked`. Its message is "This receipt
  is newer than {package} {version}. Update {package} to check it. No answer data was returned."
  (signed 2026-11-17), with the adapter's own package name and version. The
  same applies to the re-verification before publish or complete: nothing is sent.
- **Currentness at release.** Receipt verification proves a retained historical answer, not
  that its revision is still current. After verification succeeds, and again before re-releasing a
  cached `answered` result, the adapter performs a fresh authenticated read of the Session and
  releases answer data only if the Session is still at the requested revision with that accepted
  event, or completed at that same revision with the event retained. Order: verify, then the fresh
  read, then persist `answered`; a failed read → no state change: retryable unavailable, or, where
  an adapter documents it, a non-retryable not-found for Sess's definite not found (the MCP
  connector documents its exceptions to this contract in `adapters/mcp/README.md`, section "Error
  classes"; the OpenClaw adapter keeps the default); observed
  progress or any other observation (event missing or different, unexpected status or revision) →
  `blocked`; in every such case no answer data is released. Local
  generation, revision and state are re-checked with compare-and-apply after every await; a stale
  observation never overwrites a concurrently changed local record and reports a conflict.
- Every other `receipt_verification` code (that is, not `receipt_newer`, above) → `blocked` with a verification-failed error. This
  includes `UNKNOWN_KEY_ID`, which fails closed and needs operator review. Since `@sess.si/sdk`
  0.12.1 a key published inside the SDK's key refresh cooldown no longer causes it: the SDK waits
  for the rest of the cooldown, refreshes the key set once and verifies again, and only a key still
  absent then is `UNKNOWN_KEY_ID`.
- Other SDK errors during the read, wait or verification (`api`, `transport`, `timeout`,
  `unknown_outcome`) → no state change: retryable unavailable, except that an adapter may report
  Sess's definite not found as a non-retryable not-found, as it documents (for the MCP connector,
  its README's "Error classes", above). `aborted` → local cancellation
  above. `protocol` and `configuration` → non-retryable error, no state change.
- Exception: Sess's two evidence refusals of any of these reads (409 `EVIDENCE_RESTRICTED`, 410
  `EVIDENCE_DELETED`, matched by status and code) → not retryable, returned under their own codes, no
  state change, no block, and no answer data, a locally saved answer included. A read that only adds
  to an answer (its question) is one of these reads: refused so, the answer is withheld too. Where
  the adapter already recorded `completed`, the result stays `completed` without the answer. The MCP
  connector refuses a whole read of a group or an inbox when Sess refuses one of its answers for
  checking: it relies on Sess leaving the affected submissions out of that read before it answers.
- While a publish or complete is pending, `response` returns a conflict saying that the request is
  saved and unconfirmed and that only the same call can settle it.

## Mutation outcomes

- `SessError.outcome === 'rejected'` (a definitive coded 4xx from the SDK rejection table with no
  possible earlier write) → not retryable, and `blocked` unless the adapter documents an exception
  for Sess's not found (which never blocks: the saved request is kept pending). The MCP connector
  documents this exception in its README's "Error classes" (above); the OpenClaw adapter keeps the
  default and blocks.
- Exception: `SESSION_COMPLETED` on complete. Read the Session; if it is completed at
  `expected_revision`, record and report `completed`; if the read fails, keep the mutation pending
  (retryable, or not retryable when the adapter reports Sess's not found, or its 409
  `EVIDENCE_RESTRICTED`, to that read). Where Sess answers that read 410 `EVIDENCE_DELETED` → not
  retryable, and `blocked` with the saved request kept: no later call can settle it. Otherwise block.
- Exception: Sess's two evidence refusals of the publish or complete itself, whatever the SDK's
  `outcome`. 409 `EVIDENCE_RESTRICTED` → not retryable, the mutation kept pending, no block: the same
  call can go through once the restriction is lifted. 410 `EVIDENCE_DELETED` → not retryable, and
  `blocked` with the saved request kept. Each says that this attempt changed nothing and, where the
  request was sent before, that it does not show whether that attempt went through.
- A `not_sent` failure caused by the SDK's own deterministic input or configuration checks (kind
  `configuration`, for example a corrupt saved `If-Match`) → `blocked`, because an identical replay
  can never succeed.
- Every other failure (`not_sent`, `unknown`, 408/429/5xx, transport, timeout, abort, host
  revocation) keeps the mutation pending and is reported as a retryable unknown outcome.
- A confirmed result with an unexpected Session, revision or status → `blocked`.

## Replay

- Saved identity, persisted before dispatch and never regenerated: operation, Session ID,
  `If-Match`, idempotency key, credential generation, `expected_revision`, `response_event_id` and
  the publish body. A changed credential or origin refuses replay.
- While pending, a call with the same operation, `expected_revision`, `response_event_id` and a
  canonical-JSON-equal body replays the saved identity; any other call is a conflict and sends
  nothing.
- After confirmation the adapter keeps `{operation, expected_revision, response_event_id}` plus,
  for publish only, `sha256(canonical body)` (complete has no body). An exact repeat returns the
  confirmed result without a network call only while it is still true: publish → `waiting` at
  `expected_revision + 1` only while the handle is `waiting` or `needs_resume` at exactly that
  revision; complete → `completed`. Any other repeat, including an exact publish repeat after the
  handle has advanced, is a conflict and sends nothing.
- Canonical JSON: object keys sorted by UTF-16 code units, no whitespace, `JSON.stringify` for
  primitives, finite numbers only.

## Duplicate request delivery

A host with a durable tool-call identity claims it atomically with the create intent; a redelivery
never creates again and reports, by stored state:

- `waiting` with `humanUrl` while `waiting` and still admitted;
- `completed` (no URL);
- a conflict while a mutation is pending;
- create-outcome-unknown for `create_intent` or `create_unknown`;
- create-rejected for a `blocked` record with reason `create_not_created`;
- the blocked error for any other `blocked` record;
- `needs_resume` without a URL only for `answered` or `needs_resume` (meaning: read again with
  `response`).

A host without a durable call identity treats every call as new, and its tool description tells the
model not to repeat `request`.

## Release authority

A host with live invocation authority asserts it again at the final tool-result release boundary,
after every awaited step; a revoked or cancelled invocation releases no result, status or data.
Captured conversation labels never substitute for current authority. Dispatch and storage guards
remain in place.

## Human URL release

Returned only in the `request` result (confirmed or recovered create, or redelivery of that same
host call while `waiting`). Never returned by `response`, `publish` or `complete`, never placed in
errors, notes, diagnostics or telemetry, and removed from local state on `completed`.

## Error classes

Each adapter documents how its codes map to: `invalid_arguments`, `not_found`, `conflict`,
`create_rejected`, `create_unknown`, `created_not_saved`, `outcome_unknown` (retryable),
`mutation_rejected` (blocked), `evidence_refused` (not retryable; blocked only by a deletion that
refuses a publish or complete, or a completion's read-back), `verification_failed` (blocked), `blocked`, `unavailable`
(retryable), `configuration`, `store`. SDK `protocol` errors during a read, wait or verification use the `configuration` class:
non-retryable, with no state change. Protocol errors on a dispatched create or mutation follow
the create and mutation outcome rules (`create_unknown` or recovery; pending retryable unknown).

## Validation

Interaction ≤ 32 KiB serialized; arguments ≤ 40 KiB. Reject C0 controls except tab, LF and CR, DEL,
C1 controls and bidi overrides (U+202A–U+202E, U+2066–U+2069) in every string. Reject the object
keys `__proto__`, `constructor` and `prototype` at every depth (including record and
`option_labels` keys); field names `constructor` and `prototype` are therefore reserved. 1–5 actions, 1–64 components, ≤ 24 fields, ≤ 50
record entries, ≤ 100 enum values. Field-schema rules converge on one shared validator.

## Shared fixtures

`fixtures/plan-afternoon/` holds synthetic test data both adapters use: a first interaction, an
accepted answer for it and the next revision. Weather values are illustrative. Fixtures are test
inputs only and are not shipped in either package.

## Convergence

Recorded once both adapters had landed. Decisions:

- Extract now, as shared pure logic: canonical JSON with its body digest, and verification-error
  classification (`transient | configuration | genuine | newer | other`; `newer` added with sdk
  0.4.0's `receipt_newer`).
- Extract later, after the rules above are aligned: interaction validation and its limits.
- Never share: host binding/authority, storage, tool schemas and result packaging, diagnostics.
  These are host contracts; drift is caught by tests against this document instead.

Shared pure logic ships as a byte-identical vendored file inside each package; a test proves
equality with the canonical source; no package imports a sibling at runtime.
