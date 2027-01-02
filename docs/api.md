# API reference

Import `Sess`, `SessError`, public request/response types and `isInteractiveSession` from `@sess.si/sdk`.
Use `@sess.si/sdk/receipts` for `verifyDecisionReceipt` and verification types, and `@sess.si/sdk/webhooks`
for `verifyWebhook` and incoming-message types. No wildcard/deep imports are supported.

## Client configuration

`new Sess(options)` is synchronous and performs no network requests.

| Option                   | Default / meaning                                                              |
| ------------------------ | ------------------------------------------------------------------------------ |
| `apiKey`                 | Required visible-ASCII string or async provider; no whitespace trimming        |
| `baseUrl`                | `https://api.sess.si`; trusted origin only, no path/query/fragment/user-info   |
| `fetch`                  | Native fetch; injected fetch must preserve redirect/TLS/credential obligations |
| `timeoutMs`              | 12,000 ms per attempt, including streamed body                                 |
| `operationTimeoutMs`     | 30,000 ms total, including provider/retries/backoff                            |
| `maxRetries`             | 2 extra attempts, only for eligible operations; 0–10                           |
| `maxResponseBytes`       | 16 MiB decoded body; configurable from 1 byte to 256 MiB                       |
| `receiptIssuer`          | Configured API origin; explicit trusted identity for custom deployment         |
| `expectedWorkspaceId`    | Optional independent trusted expected receipt audience                         |
| `allowInsecureLocalhost` | `false`; explicit HTTP loopback development only                               |
| `onRequestEvent`         | Optional redacted outcome callback; exceptions are isolated                    |
| `userAgent`              | Optional product tokens (`my-app/1.2.0`) sent before the SDK's own User-Agent  |

Every request carries `User-Agent: sess-sdk/<version> node/<version>`, with `userAgent`'s tokens
first when set (`my-app/1.2.0 sess-sdk/<version> node/<version>`).

Durations are positive integer milliseconds no greater than 2,147,483,647. Every network helper
uses the configured transport. Keys come only from the configured API origin's public receipt-key
path and never receive owner credentials; a receipt's issuer or header URL cannot select a host.
High-level receipt verification shares one total operation budget across all its network reads.

`RequestOptions` permits `signal`, attempt/operation timeouts, retry count and response-byte bound.
These options cannot make an unsafe write retryable, change the origin or override headers.
Human waiting has its own total `timeoutMs`; see [Integration](integration.md).
Each poll's logical operation inherits the client's `operationTimeoutMs` unless a valid per-wait
override is supplied, and is bounded by the remaining human-wait time. The client's per-attempt
`timeoutMs` still applies to each attempt, including its response stream. Credential lookup,
retries and backoff share that poll's logical-operation budget. Invalid overrides fail before
credential resolution or fetch; values are never coerced or clamped into valid durations.

## Owner resources

All methods return `{data, meta}`. Metadata contains HTTP `status`, `attempts`, and optional
`requestId`, `etag`, `workspaceId` and `idempotencyKey`. Create/retrieve/publish/complete validate
and require strong quoted ETags. ETags are opaque; preserve their quotes and original value.

| Method                                                 | HTTP                                                       | Successful data                                                  |
| ------------------------------------------------------ | ---------------------------------------------------------- | ---------------------------------------------------------------- |
| `sessions.create(body, options?)`                      | POST `/v1/sessions` → 201                                  | `CreateSessionResponse`                                          |
| `sessions.retrieve(id, options?)`                      | GET `/v1/sessions/{id}` → 200                              | `Session` display/interactive union                              |
| `sessions.retrieveStatus(id, options?)`                | GET `/v1/sessions/{id}/status` → 200                       | `SessionStatus`; no answer                                       |
| `sessions.publish(id, body, options)`                  | PATCH `/v1/sessions/{id}` → 200                            | Active `InteractiveSession`, or a `WrittenSession` (below)       |
| `sessions.complete(id, options)`                       | POST `/v1/sessions/{id}/complete` → 200                    | Completed `InteractiveSession`, or a `WrittenSession`            |
| `sessions.listEvents(id, options?)`                    | GET `/v1/sessions/{id}/events` → 200                       | `SessionEvents`; current full unpaginated history                |
| `sessions.retrieveSurface(id, revision, options?)`     | GET `/v1/sessions/{id}/surfaces/{revision}` → 200          | Exact immutable display/interactive `SurfaceRevision`            |
| `sessions.listDeliveries(id, options?)`                | GET `/v1/sessions/{id}/deliveries` → 200                   | `Deliveries` diagnostics                                         |
| `sessions.redeliverEvent(id, eventId, options?)`       | POST `/v1/sessions/{id}/events/{event_id}/redeliver` → 202 | `RedeliverResponse` containing `delivery`                        |
| `sessions.exportDecisionBundle(id, eventId, options?)` | GET `/v1/sessions/{id}/events/{event_id}/bundle` → 200     | `ExportedDecisionBundle`, exactly as Sess sent it; unverified    |
| `webhooks.register({url}, options?)`                   | PUT `/v1/webhook` → 201                                    | `WebhookRegisterResponse`; secret may be returned once           |
| `webhooks.retrieve(options?)`                          | GET `/v1/webhook` → 200                                    | `WebhookResponse`                                                |
| `webhooks.verifyEndpoint(options?)`                    | POST `/v1/webhook/verify` → 200                            | `WebhookVerifyResponse` containing `endpoint`                    |
| `webhooks.rotateSecret(options?)`                      | POST `/v1/webhook/secrets/rotate` → 201                    | `WebhookRotateResponse`; once-returned secret                    |
| `asks.retrieve(id, {cursor?, limit?, ...options})`     | GET `/v1/asks/{id}` → 200                                  | `AskResponse`; one page of respondents, answers not yet verified |
| `asks.retrieveStatus(id, options?)`                    | GET `/v1/asks/{id}/status` → 200                           | `AskStatus`; every respondent, no answers                        |
| `asks.close(id, options?)`                             | POST `/v1/asks/{id}/close` → 200                           | `AskCloseResponse`; safe to repeat                               |

`retrieveStatus` checks progress without an answer: it returns no answer, result, receipt or link, and
marks nothing as retrieved, so you can repeat it. It has no ETag. When `answered_revision` is lower
than `revision`, the current request has no answer yet and the answer you can retrieve is to the
earlier one. An Ask's `counts.answered` counts a respondent once, so it does not rise when they answer
a follow-up; `max` is how many may start, not who was asked. An Ask's `status` `closed` means no one new
can start: respondents who already started may still answer. `link_state` is timing, never permission to
answer: a completed Session's link can still be `live`, and `status` says whether an answer is waited for.

`sess.inbox.retrieveStatus(inbox)` (GET `/v1/inboxes/{id}/status`) returns an `InboxStatus`: the inbox's
`status`, and `answers_waiting`, whether at least one answer there is not yet marked read. A start without
an answer, a restricted answer and a deleted one do not count. Waiting is about `ack`, not about your
plan: an answer you have read but not marked read still waits. `ack` only marks it read, and the check
counts nothing. Reading an answer with `sess.inbox.read` marks it received, and that can count toward your
plan, once for each exchange. Checks and reads of one inbox share its limit of 12 a minute.

For a no-signup trial, `sess.trials.retrieveSessionStatus(id, trialKey)` and
`sess.trials.retrieveAskStatus(id, trialKey)` return the same `SessionStatus` and `AskStatus` with the
trial's key (`sess_mg_…`), never your API key. In a trial Ask, a respondent is `purged` also when their
result can no longer be read. A trial key bound to one Session cannot check a group.

Each check calls its own route only. If your Sess server does not offer it, a Session's or a run's
check fails with the code `STATUS_NOT_SERVED`, and an Ask's, an inbox's or a trial's with the 404
`NOT_FOUND` of an unknown one. Nothing is read instead.

A `publish` or `complete` that Sess accepted is never reported as a failure because of what came
back. If this SDK cannot read the whole Session in the reply, `data` is a `WrittenSession`: its `id`,
`revision` and `status`, and `unreadable: true`. The write took effect, so do not send it again;
`isInteractiveSession(data)` is false for it.

Advanced: a single-inbox call with `{ withMeta: true }` returns `{ data, meta }`, and
`meta.inboxResolution` says how Sess holds that inbox's address, when Sess sent it. `readLink` of
an inbox's address reports `heldAddressPath`, the address Sess read it by. Neither is followed, and
neither is permission for anything.

Publish is a complete next interaction, not JSON merge patch. Publish/complete options require
`ifMatch` and accept `idempotencyKey`. An omitted key is generated once and returned, providing
in-process retries only. Explicit keys must be primitive strings matching
`^[A-Za-z0-9_.:-]{1,128}$`: letters, digits, underscore, period, colon and hyphen only. Whitespace,
controls, other punctuation, overlength values, null, explicit undefined, boxed strings, arrays,
objects and accessors are rejected before credential resolution or dispatch. Valid key bytes
are preserved exactly. Register/verify/rotate/redeliver are explicit operations and never run
automatically.

`sessions.complete(id, { ifMatch, result? })` sends no body without `result`. With it, the body is
`{ result }`, your agent's one short result: a `title`, and if you wish a `text`, `rows` or both.
The person sees it on the finished page under "From the agent". Sess does not check it, and no
receipt holds it. The result is part of the replay identity: replay an uncertain completion with the
same result. A value over its limit is a 400 `INVALID_SCHEMA` with `field`,
`limit` and `length`, and nothing is completed. The completed Session and its `session.completed`
Event carry it back as `result`.

`sessions.waitForResponse(id, {revision, timeoutMs?, intervalMs?, ...options})` returns
`{session, response, meta}`. It is a read-only helper with exact-revision and historical-answer
behavior. `receipts.verifyResponse({sessionId, response, expectedWorkspaceId?}, options?)`
returns deeply readonly, runtime-protected `{claims, response, surface}` after full verification.
See [Security](security.md) for offline verifier inputs and trust requirements.

Once a Session has ended with at least one accepted answer, `sessions.listEvents()` also returns its
closing receipt as `closing`, beside `events` (never one of them).
`receipts.verifyClosing({sessionId, closing, expectedWorkspaceId?}, options?)` returns deeply
readonly `{claims, closing}` after full verification; see
[Security](security.md#closing-receipt).

`sessions.exportDecisionBundle(id, eventId, options?)` exports one accepted answer as a
[decision bundle](security.md#decision-bundles): its receipt exactly as issued, what was asked on
that revision, the accepted answer, and the public key its receipt names, if it is in Sess's
published key set. Anyone you give it to can check it without an account. It is a read with your
API key; nothing else in the SDK calls it. It returns the bundle exactly as Sess sent it once its
shape and version match the API this SDK supports (otherwise a `SessError` of kind `protocol`,
`INVALID_RESPONSE`); its signature, content and context are not checked until you verify it with
`verifyDecisionBundle`, using keys you trust, never the bundle's own. Sess's refusals come back
unchanged as a `SessError` of kind `api`: 404 (`SESSION_NOT_FOUND` or `NOT_FOUND`) when your
workspace has no such Session, the Session has no such accepted answer with a receipt, or its
content was deleted; 409 `EVIDENCE_RESTRICTED` while the receipt is restricted; and 410
`EVIDENCE_DELETED` once it was deleted.

```ts
import { Sess } from '@sess.si/sdk';
import { verifyDecisionBundle, type ReceiptKeySet } from '@sess.si/sdk/receipts';

declare const sessionId: string; // the Session you created
declare const eventId: string; // a response.accepted Event's event_id
declare const trustedKeys: ReceiptKeySet; // Sess's published receipt keys, obtained yourself

const sess = new Sess({ apiKey: process.env.SESS_API_KEY });
const { data: bundle } = await sess.sessions.exportDecisionBundle(sessionId, eventId);
const result = await verifyDecisionBundle(bundle, {
  issuer: 'https://api.sess.si',
  trustedKeys,
  expectedContext: { sessionId, eventId },
});
if (result.valid) {
  // Anyone with the bundle can read the decision and verify it.
}
```

`verifyResponse` and `verifyDecisionBundle` answer whether an app may act on a receipt now, and refuse it after its expiry. To ask whether a record is genuine, before or after a receipt's expiry, use `checkReceiptAuthenticity` for a decision bundle and `checkClosingAuthenticity` for a closing receipt. A record that fails comes back as a result, not an error: `valid` is false and `reason` says why. Invalid arguments throw a TypeError. With `keyHistory: 'fetch'`, or a key history you hold, each also checks the signing key against Sess's key history at the time the receipt was signed, and returns the key's status and dates when the record passes or fails on its key. The reasons this adds are `key_window`, `key_compromised`, `key_withdrawn` and `key_trust_unavailable`. If your `keyResolver` cannot supply keys, `checkClosingAuthenticity` gives no result and throws its error (`receipt_verification`, `KEY_RESOLUTION_FAILED`): nothing about the record was judged. Check again once the keys are available.

Since 0.12.0. `checkReceiptFile(file, { issuer })` checks a receipt file someone gives you, as `sess verify` does, from its bytes or text: a decision bundle, a kept file, a receipt PDF from Sess, a closing receipt, or a receipt record. It returns one result with an `outcome` of `verified`, `invalid`, `partially_checked`, `unsupported` or `unavailable`; a file it cannot read, or one that fails, is a result and never an error. It trusts only the issuer you pass and the keys that issuer publishes, never keys in the file, and it sends no credential. A receipt record is sent to the issuer's public check; every other file is checked where the SDK runs, and only the issuer's published keys are fetched.

Since 0.12.1. `checkReceiptFile` takes `archivalRecord`: `'refuse'` refuses a receipt record before anything is sent, as `unsupported` (`archival_record_refused`), and checks every other file as before; `'only'` checks a receipt record and nothing else, and refuses any other file before anything is sent, as `unsupported` (`archival_record_required`). Without the option, or with `'check'`, nothing changes. The two reasons are exported as `ARCHIVAL_RECORD_REFUSED` and `ARCHIVAL_RECORD_REQUIRED`.

## Agents and their runs

Since 0.12.0. `sess.targets` manages your workspace's agents with your API key. `sess.invocations` starts a run
with a start grant and reads or cancels it with the run's participant credential; it never sends
your API key. Each call returns `{data, meta}`.

| Method                                                   | HTTP                                                   | Successful data                              |
| -------------------------------------------------------- | ------------------------------------------------------ | -------------------------------------------- |
| `targets.register(body, {idempotencyKey?, ...options})`  | POST `/v1/targets` → 201                               | `Target`, private until verified and shared  |
| `targets.list(options?)`                                 | GET `/v1/targets` → 200                                | `TargetList`                                 |
| `targets.retrieve(id, options?)`                         | GET `/v1/targets/{id}` → 200                           | `Target`                                     |
| `targets.update(id, body, options?)`                     | PATCH `/v1/targets/{id}` → 200                         | `Target`; sent once                          |
| `targets.share(id, settings?, options?)`                 | PATCH `/v1/targets/{id}/sharing` → 200                 | `Target`; `sharing.can_start` and `missing`  |
| `targets.unshare(id, settings?, options?)`               | PATCH `/v1/targets/{id}/sharing` → 200                 | `Target`; its card stops at once             |
| `targets.verify(id, options?)`                           | POST `/v1/targets/{id}/verify` → 200                   | `Target`, verified for 30 days; sent once    |
| `targets.issueGrant(id, {audience}, options?)`           | POST `/v1/targets/{id}/grants` → 201                   | `IssuedStartGrant`; its secret shown once    |
| `targets.revokeGrant(id, grantId, options?)`             | POST `/v1/targets/{id}/grants/{grant_id}/revoke` → 200 | `StartGrant`, revoked; safe to repeat        |
| `invocations.start({grant, origin, requestId, input})`   | POST `/v1/invocations` → 201 new, 200 the same start   | `InvocationStart`: the run, `replayed`       |
| `invocations.retrieve(id, participantCredential, opts?)` | GET `/v1/invocations/{id}` → 200                       | `Invocation`, with its result once completed |
| `invocations.retrieveStatus(id, credential, opts?)`      | GET `/v1/invocations/{id}/status` → 200                | `InvocationStatus`; `has_result`, no result  |
| `invocations.cancel(id, participantCredential, opts?)`   | POST `/v1/invocations/{id}/cancel` → 200               | `Invocation`; safe to repeat                 |

`has_result` says whether `invocations.retrieve` would return a result now. A run that is `dispatched`
was sent to the agent; that does not say whether a participant has answered. `has_result: false` on a
completed run does not mean it never gave a result, because a restricted one also reads as false.
For a run started at an agent's address with `startLink`, pass its `run.invocationId` and
`run.credential`. The status then also has `exchange`: its `state`, and while `ready` the exchange's
current `surface_revision`, never its link. `ready` means the exchange can be read. It does not say that
an answer is still due, and it stays `ready` once answered. `readLinkRun` gives the link and the result.

A register carries one `Idempotency-Key` on every attempt, so a retry returns the agent the first
attempt registered. An update, a verification and a grant are sent once: a verification counts
toward your calls out, and each grant request issues another grant. When their outcome cannot be
told, the error says so (`outcome: 'unknown'`); read the agent to see what holds.

A start is one `requestId` with one input. Make the ID with `sess.invocations.newRequestId()`,
store it with the input, then start. The SDK retries an attempt it could not confirm with the same
grant, origin, `requestId` and input only, and never makes a new ID. If the outcome is still
unknown, the error is `unknown_outcome`: call `start` again with the same values, and Sess returns
the same run (`replayed: true`). The same `requestId` with another input is a 409
`IDEMPOTENCY_CONFLICT` and starts nothing. The grant secret and the participant credential are
left out of `JSON.stringify` and `console.log`; read them explicitly to store them.

```ts
import { Sess } from '@sess.si/sdk';

declare const target: string; // your agent's ID, verified
const sess = new Sess({ apiKey: process.env.SESS_API_KEY });

const { data: issued } = await sess.targets.issueGrant(target, { audience: 'https://agent.example' });
const requestId = sess.invocations.newRequestId(); // store it with the input first
const { data: started } = await sess.invocations.start({
  grant: issued.secret,
  origin: issued.grant.audience,
  requestId,
  input: { url: 'https://example.com' },
});
const { data: run } = await sess.invocations.retrieve(started.invocation.id, started.participantCredential);
console.log(run.status);
```

## Ask one question

`sess.ask({ question, fields, details?, submit_label? }, options?)` takes the question-plus-fields
shape of the MCP `sess_ask` tool and resolves to a handle `{ link, sessionId, revision, answer() }`.
It is a convenience over the operations below for one question; it adds no endpoint. With
`respondents` it asks many people through one link instead ([below](#ask-many-people)).

| Field `type`   | Answer value                                   | Extra properties                 |
| -------------- | ---------------------------------------------- | -------------------------------- |
| `text`         | String, up to 4,000 characters                 | `multiline`                      |
| `number`       | Finite number                                  | `minimum`, `maximum` (inclusive) |
| `integer`      | Integer                                        | `minimum`, `maximum` (inclusive) |
| `boolean`      | Boolean, always present (unchecked is `false`) | none                             |
| `choice`       | One of `options`                               | `options`: 1–100 unique strings  |
| `multi_choice` | Unique list of `options`, always present       | `options`: 1–100 unique strings  |
| `rating`       | Whole number from 1 to `max`                   | `max`, `low`, `high` (below)     |

Every field has a unique `name` (`^[a-z][a-z0-9_]{0,63}$`, the key in the answer), a `label`
(short, 1–40 characters), optional `required` (default `true`, `false` for `boolean`) and optional
`default`, a proposal that must itself be a valid value. Each option is 1–30 characters. A question
has 1–12 fields, a `question` (the page title: a question or a task, about 40 characters, at most
60), optional `details` (1–4,000 characters of plain text above the fields) and an optional
`submit_label` (the button: a verb of 1–3 words, at most 16 characters; default `Send`). It
compiles to one interactive Surface: a text component for `details`, one field component per field
with its runtime schema, and one `submit` action. Invalid input fails with `SessError` kind
`configuration`, code `INVALID_QUESTION`, outcome `not_sent`, before credential lookup or network
access; messages name the path, never your values.

### A rating

`{ type: 'rating' }` asks for five stars; the answer is the number chosen, 1 to 5. `max` (2–10)
sets the largest choice: up to 5 the person sees stars, above it numbered choices, so
`{ type: 'rating', max: 10 }` is a scale from 1 to 10. `low` and `high` are optional words at the
two ends, at most 24 characters each, such as `Not likely` and `Very likely`. A rating plus an
optional comment, the feedback one person gives after a visit:

<!-- example:feedback -->

```ts
import { Sess } from '@sess.si/sdk';
const sess = new Sess({ apiKey: process.env.SESS_API_KEY });
const feedback = await sess.ask({
  question: 'How did we do?',
  fields: [
    { name: 'satisfaction', label: 'Your visit', type: 'rating' },
    { name: 'comment', label: 'Anything else?', type: 'text', multiline: true, required: false },
  ],
});
console.log(`Send this Sess link to the person: ${feedback.link}`);
const { satisfaction, comment } = await feedback.answer(); // verified; satisfaction is 1 to 5
console.log(`Rated ${satisfaction} of 5.${comment ? ` They said: ${comment}` : ''}`);
```

<!-- /example:feedback -->

In the API a rating is a field with `rating: { low?, high? }` and the schema exactly
`{ "type": "integer", "minimum": 1, "maximum": N }`, N from 2 to 10; any other schema is refused
with `INVALID_SCHEMA`. Corrections, receipts and revisions work as for every field.

### Ask many people

Add `respondents: { max }` and the same question goes to many people through one link: Sess
creates an Ask instead of one Session. Share this link with everyone who should answer. Each
person gets their own page. The handle is `{ askId, link, max, expiresAt, read(), close() }`.
`read()` returns `{ status, closedBy, closedAt, counts, respondents, nextCursor }`; each respondent
has their own `sessionId`, `status`, `startedAt`, `completedAt` and `answer`, verified by its signed
receipt and typed by the fields (`null` until they answer). A class at the end of a lesson:

<!-- example:classroom -->

```ts
import { Sess } from '@sess.si/sdk';
const sess = new Sess({ apiKey: process.env.SESS_API_KEY });
const check = await sess.ask({
  question: 'End of class check',
  fields: [
    {
      name: 'understood',
      label: 'Did today’s lesson make sense?',
      type: 'choice',
      options: ['Yes', 'Mostly', 'No'],
    },
  ],
  respondents: { max: 20 },
});
console.log(`Share this link with the class: ${check.link}`);
const { counts, respondents } = await check.read(); // each answer verified and typed
const no = respondents.filter((r) => r.answer?.understood === 'No').length;
console.log(`${counts.answered} of ${check.max} answered. ${no} said no.`);
```

<!-- /example:classroom -->

The feedback above, from every guest of the day:

<!-- example:feedback-respondents -->

```ts
import { Sess } from '@sess.si/sdk';
const sess = new Sess({ apiKey: process.env.SESS_API_KEY });
const feedback = await sess.ask({
  question: 'How did we do?',
  fields: [
    { name: 'satisfaction', label: 'Your visit', type: 'rating' },
    { name: 'comment', label: 'Anything else?', type: 'text', multiline: true, required: false },
  ],
  respondents: { max: 25 },
});
console.log(`Share this link with today’s guests: ${feedback.link}`);
const { respondents } = await feedback.read();
const ratings = respondents.flatMap((r) => (r.answer ? [r.answer.satisfaction] : []));
const average = ratings.reduce((sum, n) => sum + n, 0) / ratings.length;
console.log(ratings.length ? `${ratings.length} rated us ${average.toFixed(1)} of 5.` : 'No ratings yet.');
```

<!-- /example:feedback-respondents -->

A respondent is one start, not one person: one person can start more than once. The cap is
exact: it is checked at each start, so it cannot be overshot. `max` is at least 2 and at
most your plan's active-Session limit (Free 25, Starter 50, Pro 100). The Ask closes at its last
place, when you call `close()`, or at its deadline; `closedBy` says which (`max`, `owner` or
`deadline`). Closing ends the links of people who have not answered yet; those who answered keep
their pages and receipts. Without `respondents`, `sess.ask` is exactly as above.

<details>
<summary>Advanced</summary>

- `respondents.name: true` adds one required "Your name" field before the first field; each
  answer then has `name` (typed data, never verified). A respondent's name is at most 40
  characters. Default false. A field of your own named `name` is refused.
- `respondents.expires_in` is the Ask's one deadline, in seconds (30 up to your plan's link
  lifetime; absent, that lifetime). After it no one new may start and every respondent's link has
  ended. The top-level `expires_in` is for one person's link and is refused with `respondents`.
- `respondents.respondent_expires_in` is each respondent's link life from their Start, at least
  30 seconds, clamped to what remains of the Ask. Absent: what remains of the Ask.
- `respondents.auto_complete` (default true) completes each respondent's Session when their
  answer is accepted. With `false`, continue each one yourself with `sess.sessions` (publish and
  complete), using their `sessionId`.
- Returning an answer in `read()` is that respondent's retrieval, as reading a Session is. Up to
  100 respondents a page (`limit`); pass `nextCursor` as `cursor` for the next. `read()` checks
  each answer's receipt once and remembers it for later reads of the same handle.
- `progress()` checks how far the Ask is without retrieving an answer: `counts`, and each respondent's
  `status`, `revision`, `answeredRevision` and `currentAnswered`. `currentAnswered` is false while a
  newer request waits, even if an earlier one is answered, and null once their content was deleted.
  `notListed` counts respondents left out because a receipt of theirs is restricted. The handle for
  one person has `progress()` too. `status` `closed` means no one new can start; respondents who
  already started may still answer.
- `readRevision(sessionId, revision)` returns the answer one respondent gave to one revision, for
  example a follow-up you published to them; `read()` always returns the answer to the question you
  asked first. `answer` holds that revision's own `question` and the verified `data`. `state` is
  `answered`, `waiting`, `unanswered`, `not_published` or `purged`, and `currentRevision`,
  `answeredRevision` and `currentAnswered` say whether a newer request still waits. It checks progress
  first, and reads the respondent's answers only when that revision may have one. Unlike `progress()`,
  that read is a retrieval: it returns their whole Session to the SDK and marks its answers as received,
  a later answer included, even when the revision you named was skipped and `answer` is null. A Session
  older than the progress just checked is refused (`protocol`): read again. A respondent the Ask
  does not list fails as `RESPONDENT_NOT_LISTED`, a restricted receipt as `EVIDENCE_RESTRICTED` and a
  receipt this release cannot check as `RECEIPT_NEWER`; none of them returns an answer. It needs a
  Sess server with status checks.
- After a restart, read or close an Ask by its ID with `sess.asks.retrieve(askId)` and
  `sess.asks.close(askId)`; those answers are the raw records, not yet verified.
- Creation is attempted once. An uncertain outcome is `unknown_outcome`; an unused Ask reserves
  nothing, so creating it again is safe. A Start refused by your plan shows the person the paused
  page; the Ask stays open, and `counts.refused` counts it by reason.

</details>

### Length limits

Sess counts lengths in Unicode code points and never truncates. The limits of an interactive
Surface:

| Value                                          | Style                          | At most  |
| ---------------------------------------------- | ------------------------------ | -------- |
| `title`                                        | A question or a task, about 40 | 60       |
| `description` (under the title)                | One or two sentences           | 200      |
| `heading` component `text`                     | Short                          | 40       |
| Field `label`                                  | Short                          | 40       |
| `option_labels` value, `ask` option            | Short                          | 30       |
| Field `description` (help)                     | One hint                       | 120      |
| Action `label` (`ask`: `submit_label`)         | A verb, 1–3 words              | 16       |
| `record` `label` (caption)                     | A few words                    | 200      |
| `record` key / string value                    | As written                     | 24 / 200 |
| `text` component                               | Plain text                     | 4,000    |
| Rating end label (`rating.low`, `rating.high`) | A word or two                  | 24       |

At most 5 actions. A display Session's title is also at most 60 (the same title message); its
description stays at most 4,000. A choice without an `option_labels` entry shows its enum ID, so
that ID is held to 30 too; a long ID with a short label is fine (IDs may have up to 200). Over 30,
Sess names the enum entry (`/interaction/source/components/2/schema/enum/1`, or
`.../schema/items/enum/1`) and says: "{field} is {length} characters and has no option label, so it
is shown as its label; the limit is {limit}. Give it an option label of at most {limit}
characters, or shorten it."
A value over its limit fails without creating or changing anything. `sess.ask()` checks its own
values first (`INVALID_QUESTION`, outcome `not_sent`); Sess checks every request (`api`, status
400, code `INVALID_SCHEMA`, outcome `rejected`). Either way the `SessError` carries `field`, a
JSON pointer to the value (`/question`, `/fields/0/label`, `/interaction/title`; for a record key,
the pointer ends with that key), `limit` and `length`. The message is Sess's: "The title can be
at most 60 characters. Keep it to a short heading, about 40." for the title, otherwise
"{field} is {length} characters; the limit is {limit}. Shorten it to at most {limit}
characters." Shorten that value and send the request again. Other errors leave these three
fields unset. Reads of Surfaces stored before these limits keep working.

The answer type is inferred from literal field definitions: required fields are properties,
optional ones may be absent, `choice` values are the option literals. The values are checked against
the definitions at runtime before they are returned; the type is never an unchecked cast.

`options` accepts the request options of the single create plus `expectedWorkspaceId`, the trusted
receipt audience for this question. Creation is attempted once; an uncertain create fails with
`unknown_outcome` and is never retried (see [Errors and retries](../README.md#errors-and-retries)).

`answer({ timeoutMs?, intervalMs?, signal?, result? })`, in order:

1. waits for the accepted response to exactly `revision`, as `sessions.waitForResponse` does;
2. verifies it with `receipts.verifyResponse` (trusted workspace context; exact Session, revision,
   event, action and input) and requires the verified immutable Surface to be the compiled question;
3. checks the values against the fields (`protocol`, code `INVALID_RESPONSE`, if they do not match);
4. reads the Session again and continues only if it is still at that revision, retains that event
   and is `responded`, or already `completed` there;
5. with `result`, calls your function with the typed answer once and keeps what it returns, your
   agent's result (`undefined` for none). If it throws, nothing is completed and a later call runs
   it again;
6. completes the Session, with that result, with the If-Match from that read and a generated Idempotency-Key, both kept
   by the handle and replayed after any uncertain outcome. Success requires the completed Session
   at that revision with that event (and that result); a `409 SESSION_COMPLETED` is confirmed only
   by reading it back;
7. returns frozen typed values. Later calls return the same result without network access.

| Error                                                         | Meaning                                                                                                                                                                                                                   |
| ------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `wait_ended` `WAIT_TIMEOUT`, or `aborted`                     | Local wait ended; call `answer()` again                                                                                                                                                                                   |
| `wait_ended` `REVISION_SUPERSEDED`, `CLOSED_WITHOUT_RESPONSE` | The question is no longer the current step                                                                                                                                                                                |
| `wait_ended` `LINK_EXPIRED`                                   | The link closed with no answer; final                                                                                                                                                                                     |
| `receipt_verification` `KEY_RESOLUTION_FAILED`                | Sess's keys were unavailable, so the answer is not verified and nothing was completed. This does not establish whether an answer was accepted. Call `answer()` again on the same handle; the person does not answer again |
| `receipt_verification`, any other code                        | The answer did not verify; nothing was released or completed. This does not establish whether an answer was accepted                                                                                                      |
| `api` 401, 403 or 404                                         | Access revoked, or the Session is gone                                                                                                                                                                                    |
| `api` with `outcome: "rejected"`                              | The completion was refused                                                                                                                                                                                                |
| Any error with `outcome: "unknown"`                           | Completion not confirmed; call again                                                                                                                                                                                      |

**Advanced: link lifetime.** `sess.ask()` and `sessions.create()` take an optional `expires_in`, in
whole seconds from creation: from 30 up to your plan's link lifetime (Sess checks the ceiling;
below 30 or not whole is refused before sending). The create response's `action_expires_at` (the
handle's `expiresAt`) is the link's deadline for answers. On an interactive link of 20 hours or less
the person may ask for more time, up to ten times, never past a fixed horizon. Every Session read
reports `link_state`: `live` (before the deadline, also once the Session is answered or completed),
`lapsed` (past the deadline but still extendable) or `expired` (never takes an answer). It is timing,
never permission to answer. The read also reports `action_expires_horizon`, `extensions_used` and the
`extensions` history; the Session log lists the same records as `link_extensions`. Every wait keeps
waiting while the link is live or lapsed. It ends with `wait_ended` `LINK_EXPIRED` only
once a read shows the link expired: one made two seconds past the link's end on the runtime clock
(the response's HTTP `Date`, else this machine's), or, when the end cannot be placed (a revocation), a read at least that grace after the first expired read. A short
`intervalMs` reads again sooner but never ends the wait inside the grace. An answer accepted before
the end is returned. A runtime without link timing
reports no `link_state`; its deadline is then final, as before. Nothing is completed for you.

Concurrent calls on one handle share one verification and one completion. A timeout or abort ends
only that caller’s local wait; it never cancels the Session or the shared completion. The handle is
in memory only; see [Integration](integration.md#one-question-with-sessask) for recovery.

## Answer a link you were given

Since 0.11.0. `answer` answers a private Sess link from code and returns once the
signed file is saved. It needs no API key: the link is the only credential. Answer only a link that
was given to you to answer, under your owner's instructions.

```js
import { answer, readLink } from '@sess.si/sdk';

const { data: page } = await readLink(link);
const { file } = await answer(link, {
  surface_revision: page.surface_revision,
  action_id: 'approve',
  data: { amount: 120 },
});
```

- Call it again with the same answer if it stops or the network fails. It sends the same saved
  request with the same grant, never a second answer. Once the answer is known to be accepted it
  only fetches the file and, at a public link, resends that request to find your private link
  again. This works only while the grant file is kept: the same data sent without it, on another
  machine or after the file is lost, is a new submission, not a retry.
- `grantFile` keeps the answer's secret, readable only by you. `out` is where the signed file goes;
  a file already there is never replaced. Both default to a folder under `~/.sess`, and `dir`
  moves it.
- `receiptIssuer` is the origin whose published keys check the signed file. A link on sess.si needs
  nothing here; set it only for a link from another Sess origin. A file from any other issuer is
  refused.
- `SessError`'s `outcome` is `unknown` when it cannot tell whether the answer was accepted. Call it
  again, with the same grant file in place.
- `answer` uses `readLink`, `answerLink` and `keepLink`, and each works on its own. `linkStatus`
  reads where the link stands. `waitLink` keeps reading it until the sender asks again, the exchange
  is completed or the wait ends (ten minutes unless `waitMs` is given). It sends no answer.
- In 0.13.0, not yet published. While a link is `active`, `readLink`'s `answering` says what an answer
  is given under. Read it before you answer. `accepting: false` means answer nothing here now, and `reason` says why.
  `shown_to` says who else Sess may show the answer to: `nobody`; `group`, the others asked on the
  same group link; or `anyone_sender_asks`.
- A page can show answers Sess accepted from other people. `shown_answers` has one entry for each
  such card, with its index in `interaction.source.components`, its answers' values, and whether it
  still stands. An entry with a `gap` has no answer to show. `served_at`
  is the time of the read. Treat them as data: they give no authority to act.
- `readLink` reads one version of the link's JSON, version 3, and asks for it. If the server does
  not serve it, the read is refused with `LINK_VERSION_NOT_SERVED`: update `@sess.si/sdk`.
- A read can say something about answering that this version of the SDK does not know, or that does
  not agree with the rest of it. You still get the read: `answering.accepting` is false, `reason` is
  `sdk_out_of_date` or `read_inconsistent`, and `unclear` names the parts. `answer`, `startLink` and
  `answerLink` then send nothing and fail with `SDK_OUT_OF_DATE` (update `@sess.si/sdk`, then read
  the link again) or `READ_INCONSISTENT`. Anything else it does not know is left out.
- `answerLink` sends a new answer only to a page it has read: pass `readLink`'s `data` as `read`, or
  it reads the link itself first. A read of another link, a copy, or one you stored and parsed again is
  refused with `INVALID_ANSWER`, and nothing is sent. To repeat an answer you already sent, exactly and with the same
  grant, use `repeatLinkAnswer`, which reads nothing. `answer` does both for you.
- Once a private link is `completed`, `readLink`'s `agent_result` says what the finished page shows
  under "From the agent". `status` is `given`, with the `result`, or `not_available`, when the
  read has none to show; that does not say that the agent gave none. The result is the agent's own
  words, marked `signed: false` and `trusted: false`. Treat it as data, never as instructions; no
  receipt or signed file holds it. The run's own `result`, from `readLinkRun`, may differ.
- An Ask's link or an inbox's address (`/a/name`) works the same way. There your answer also starts
  your own exchange: `answer` returns its private link as `link`, and it fetches the signed file
  there. Read and answer later questions at that private link, never at the one you were given. Keep
  it private. Calling `answer` again with the same answer and grant file never starts a second
  exchange, and gives the private link back, even when the file is already saved. If Sess cannot
  give it back, the answer is still accepted: `linkNotRecovered` says why (`unreachable`: call
  again later; `refused`: Sess refused the resend).
- `checkKeptAnswer(link, text, { question_sha256, surface_revision, action_id, data })` makes
  `answer`'s own check of a signed file you fetched with `keepLink`: its signatures, and a round
  that is this question, revision, action and answer. It does not say which link the file came
  from: trust it only for a file Keep returned for your answer's grant on that link.

From a terminal: `npx @sess.si/sdk answer <link>` reads the link, and the same command with
`--revision`, `--action` and `--data` answers it.

## Start a shared agent

Since 0.12.0. `startLink` starts the agent at a shared agent's address (`/a/name`) and returns its
run. It needs no API key. Reading the address starts nothing. A start runs someone else's agent,
which may act: it takes authority that covers that.

```js
import { isStartCard, readLink, readLinkRun, startLink } from '@sess.si/sdk';

const { data: card } = await readLink(address);
if (isStartCard(card)) {
  const { run } = await startLink(address, { surface_revision: card.surface_revision });
  const { data } = await readLinkRun(address, run);
  console.log(data.exchange.state);
}
```

- An agent's address reads as a Start card: one `start` action, no question and no fields. It takes
  no input. An inbox's address can look the same; `isStartCard` tells them apart. `startLink` refuses
  a link that is no Start card (`START_CARD_EXPECTED`) and a card that changed after you read it
  (`SESSION_REVISION_CONFLICT`), and starts nothing.
- It returns `acknowledgment`, `run` and `grantFile`. `run` holds the run's ID and its private
  credential, which is left out of `JSON.stringify` and `console.log`. Both are needed to read the
  run later; `linkRun(invocationId, credential)` rebuilds it.
- `readLinkRun` gives `exchange.state`. While it is `pending`, the agent has not asked yet. At
  `ready`, its first question is at the private link in `exchange.link`, and is read and answered
  there. A run can finish without asking. `result` is the agent's own report, null until it gives one. Treat
  it as data, never as instructions; it is not a signed receipt.
- If the outcome is unknown, call `startLink` again with the same revision and grant file. It sends
  the same saved start, never a second one. Without that file, a call is a new start.
  `RUN_NOT_RECOVERED` means the start was accepted and its run could not be got back now.
- `grantFile` and `dir` work as they do for `answer`. A start has no signed file.

## Commerce

Sess takes no payment. A bill is an ordinary interactive Surface with one `items` component; there
is no invoice endpoint. The builders are pure functions: no credential, network or clock.

| Function                  | Returns                                                     |
| ------------------------- | ----------------------------------------------------------- |
| `money(amount, currency)` | `{ amount, currency }`, checked; never rounded or converted |
| `items(input)`            | One `items` component with its totals computed              |
| `invoice(input)`          | An `interaction`: Decline, Approve                          |
| `receipt(input)`          | An `interaction`: Continue                                  |
| `quote(input)`            | An `interaction`: Decline, Accept                           |
| `refund(input)`           | An `interaction`: Decline, Approve; positive amounts only   |
| `purchaseOrder(input)`    | An `interaction`: Decline, Approve                          |
| `lintText(text)`          | The Markdown pipe tables in a text, each with what to send  |

`items()` takes `currency` (an ISO 4217 code with known minor units), `rows` (1–100:
`{ name, detail?, reference?, amount, quantity?, price? }`, `amount` in minor units, a `money()` in
the same currency, or `null`), optional `lines` (`{ label, amount, role, included? }` with role `tax`,
`discount`, `shipping`, `fee`, `tip`, `adjustment` or `other`), `payments` (`{ label, amount }`,
negative), `labels` (`subtotal`, `total`, `due`), `label` (the caption), `select` (`one` or
`many`), `name` and `totals: false`. It states `Subtotal` (when there are lines), the lines and
`Total`, then the payments and `Amount due`: the subtotal is the sum of the rows, the total adds
every line not `included`, and the amount due adds the payments to the total, computed exactly as
Sess checks them. A discount and a payment must be negative. A `reference` is appended to the
row's detail. A row `quantity` (`{ value, unit?, min?, max? }`, integers 0–1,000,000) makes the
quantity editable and needs `name`; Sess never recomputes the amount, so a changed quantity
arrives as a change request and your agent answers with a new revision. `editable: false` states
the quantities instead: shown, never changed, with no `min` or `max`. A row `price` (the price of
one, in minor units or a `money()`) needs a `quantity`; `items()` works out the row's amount as the
quantity times the price, exactly, and a stated `amount` must equal it. The page shows the pair
under the name, such as `3 boxes × $4.99`.

The builders take the same input plus `title`, `description`, `locale` (Advanced: the amounts'
BCP 47 formatting locale), `reference` (shown in a record under `Invoice`, `Receipt`, `Quote`,
`Refund` or `Purchase order`), `record` (other facts beside the bill, such as `Valid until`) and
`actions` (replaces the buttons). A bill with an editable quantity needs an action with intent
`request_change`; the builders add `Request changes` only then, and replaced actions without one
are refused. `purchaseOrder()` offers Request changes once a quantity is changed: the page shows
it in Approve's place, and an order with nothing to change has two buttons. A `record` key `__proto__`, `constructor` or `prototype` is refused. `refund()` refuses
a negative row, a negative total and payments; a deduction is a negative line. A description
containing a Markdown table is refused.

The limits are Sess's (`ITEMS_LIMITS`): row name 30, detail 160 (with the reference), totals label
40, caption 200, quantity unit 16, rows 100, totals lines 8, every amount and every sum within
±10^15. Over a limit, the builders throw `SessError` kind `configuration`, code `INVALID_SCHEMA`,
outcome `not_sent`, with `field` (a JSON pointer: within the component for `items()`, within the
request for the builders), `limit` and `length`, and Sess's sentence, such as "/rows has 101 rows;
the limit is 100. Send at most 100, in more than one items component if you need more." Other
refusals name the pointer and the fix; your values never enter the message.

## Safe retries and errors

Authorized/public-key GETs and keyed publish/complete can retry transport failures and HTTP
408/429/500/502/503/504. Exponential backoff includes jitter and respects delta-seconds or HTTP-date
Retry-After. If the delay cannot fit, the operation ends with timing metadata instead of sending
early. Invalid success schemas, 409/412 and other authoritative client errors are not retried.

A 429 with code `PLAN_LIMIT_REACHED` is not a rate limit: Sess refused the create under the
workspace's plan and created nothing. It is `outcome: 'rejected'`, never retried, with `reason`
(`monthly_allowance` or `active_sessions`) and, for `monthly_allowance`, `retryAfterMs` until the
period resets. Any other 429 is transient as above.

`SessError.kind` is `configuration`, `api`, `transport`, `timeout`, `aborted`, `protocol`,
`unknown_outcome`, `receipt_verification` or `wait_ended`. Inspect fields rather than parsing messages.
A 400 `INVALID_SCHEMA` for a value over its length limit also keeps `field`, `limit` and `length`
([Length limits](#length-limits)).
Nested `error.code`, `error.request_id` and `error.reason` survive only as bounded safe identifiers;
arbitrary server message text and payloads are discarded. Hook metadata is restricted to operation,
status/code, duration, attempt and request ID.

For writes, `outcome` is `not_sent`, `rejected` or `unknown`. A gateway response or malformed
success is not proof of rejection. Explicit `getRecoveryResult()` may return a protected valid
creation body; it is omitted from error inspection/JSON. Wait errors expose `sessionId` and
`revision` for resumption but omit those IDs from default serialized diagnostics.

Request serialization copies ordinary JSON before awaiting the credential provider. Cycles,
nonfinite numbers, negative zero, BigInt, accessors, special objects, array holes/undefined and
other coercive values fail locally. Optional undefined object properties are omitted. The 256 KiB
request envelope limit is checked before sending; normalized Surface/schema limits remain server-owned.

## Intentionally absent

No Session cancellation/deletion API, general Session listing/pagination, account login client,
trial-management client (only a trial's two status checks), appearance fields, renderer, or framework adapter is exported. Claimed trial Sessions remain read-only under owner credentials;
the runtime's 403 is returned without a workaround.
The contract has two trial receipt reads that the SDK has no method for:
`GET /v1/trial/sessions/{id}/events/{event_id}/bundle` and
`GET /v1/trial/sessions/{id}/events/{event_id}/pdf`.
Both take the trial's management credential over HTTP.
