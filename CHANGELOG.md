# Changelog

## Next

Not part of 0.13.0; the release that takes these gives them its version.

- The name a respondent gives on a group link is now at most 40 characters, down from 80. Update before
  you create an Ask that collects names (`respondents.name: true`). Answers are checked against the
  exact page the Ask was created with, so if the SDK and the server disagree on the limit (an earlier
  SDK with the new server, or this one with an earlier server), the Ask is created but its answers are
  refused with `RECORD_BINDING_MISMATCH`. Updating afterwards does not repair that Ask: create it again,
  or read its answers with `sess.asks.retrieve`. Asks created before this change, and Asks without
  names, read as before.

- Check progress without retrieving an answer: `asks.retrieveStatus`, `sessions.retrieveStatus` and
  `invocations.retrieveStatus`, and `progress()` on both handles of `sess.ask`. They return no answer,
  result, receipt or link and mark nothing as retrieved. They say which revision was last answered, so
  a newer request without an answer is told apart from an answered one. Where a Sess server does not
  offer them, the check fails as `STATUS_NOT_SERVED` (an Ask's as `NOT_FOUND`); the full read is
  never sent instead.
- `invocations.retrieveStatus` of a run started at an agent's address also says where its exchange
  stands (`exchange.state`, and `surface_revision` while `ready`), without the link.
- `sess.inbox.retrieveStatus(inbox)` says whether an answer waits at an inbox, without reading one. It
  marks none read. A server without the check answers `NOT_FOUND`, as for an unknown inbox.
- `sess.trials.retrieveSessionStatus(id, trialKey)` and `sess.trials.retrieveAskStatus(id, trialKey)`
  make the same checks on a no-signup trial, with the trial's key. A server without them answers
  `NOT_FOUND`.
- The handle for many people reads one respondent's answer to a named revision:
  `readRevision(sessionId, revision)`, verified against that revision's own question and receipt. It
  says when the revision has no answer yet, was never answered, does not exist yet or was deleted,
  and whether a newer request waits. A Session older than the progress it just checked is refused, not
  returned. Unlike `progress()`, it can mark the respondent's answers as received, a later one
  included. `read()` is unchanged: the answer to the question asked first.
- The reference and the type comments say what `link_state` and an Ask's `closed` do not mean: a `live`
  link is timing, never permission to answer, and respondents who already started may still answer a
  closed Ask.

## 0.13.0 — unreleased

- The README and the SDK's own comments say what the link permits: anyone who holds it can answer,
  and a raw link in diagnostic logs lets whoever can read those logs answer too. They no longer say
  where to send it.
- Six error messages that `waitLink`, `answer` and `startLink` can give after a read of the link no
  longer end "Nothing was sent.", which could be read as saying that Sess was never asked; the read
  itself is a request. A wait that ended (`WAIT_TIMEOUT`) or was aborted now ends "This wait sent no
  answer.", and an address that starts an agent given to `answer` (`START_CARD`) ends "This call sent
  no answer or start.": an earlier call may have sent one. A grant file that cannot be written
  (`INVALID_GRANT_FILE`) and an agent's address whose read is no Start card end "No answer or start
  was sent.", and a link that is no Start card given to `startLink` (`START_CARD_EXPECTED`) ends "No
  answer was sent." The comments on the three functions agree. No code, outcome or condition changed.
- Three refusals of a link that takes no answer here (`LINK_PAGE_ONLY`, `LINK_NOT_ACTIVE` and the
  command's line for a link it cannot answer) no longer say to give the link to your owner.
- The comment on `sessions.exportDecisionBundle` says which key a bundle holds: the public key its
  receipt names, if it is in Sess's published key set.
- The package description and the README's introduction say that an agent can answer links, keep an
  inbox and start shared agents, as well as ask.
- `readLink`, and with it `answer`, `startLink` and `sess answer`, reads one version of the link's
  JSON, version 3, and asks for it. Versions 1 and 2 are no longer read, and no other version is
  tried. A server that does not serve version 3 refuses the read with 406: it is not sent again, and
  its code is `LINK_VERSION_NOT_SERVED`. A 406 that carries a code of Sess's own keeps that code. A
  body of another version is refused as `INVALID_RESPONSE`.
- An active link's read has `answering`: whether the page is `accepting` an answer now, the `reason`
  when it is not, and who else Sess may show the answer to (`shown_to`). A page that shows accepted
  answers has `shown_answers`: each card's answers, their values and whether they still stand. Every
  read has `served_at`. The types `LinkAnswering`, `LinkShownAnswer` and `LinkShownAnswers` are
  exported.
- A card filled from a group link counts its people in `respondents` (`max`, `started`, `answered`), in
  a link's read and in the page its owner reads back.
- A new answer is sent only to a page this SDK has read and understood. A member of the read that it
  does not know is left out, unless it bears on answering. Something it does not know in the question,
  its actions, the response schema, `answering` or a card, or something missing or in disagreement
  there, leaves the read to be shown: `answering.accepting` is false, `reason` is `sdk_out_of_date` or
  `read_inconsistent`, and `unclear` names the parts. `answer`, `startLink` and `answerLink` then
  refuse with `SDK_OUT_OF_DATE` or `READ_INCONSISTENT` before anything is sent.
- `answerLink` takes the read it answers as `read`. Without one it reads the link first, one request
  more than before. The read must be the object `readLink` returned for that same link: another link's,
  a copy, or one stored and parsed again is refused with `INVALID_ANSWER` before anything is sent.
  `repeatLinkAnswer` is new: it repeats an answer already sent, exactly, and reads
  nothing. Repeat an answer whose outcome is unknown with it, not with `answerLink`; `answer` does so
  itself. The message of that outcome names both.
- A read whose `state` or `address_kind` this SDK does not know is returned, `state` as `unknown`, and
  is never answered; before, it was refused as `INVALID_RESPONSE`.
- Types: `LinkRead` has `version: 3` and always has `help`; its `state` can be `unknown`. A finished
  private link's `agent_result` is `given` or `not_available`. It is no longer `none`: a read without
  a result does not say that the agent gave none.
- `sessions.create` and `publish` take an `answers` component and `answers_shown_to`. A page read back
  may have a component of a type this SDK does not know: it is carried as sent, and
  `isUnknownComponent` tells it. Types: a stored page's components include `UnknownComponent`.
- A `publish` or `complete` that Sess accepted is a success whatever it returned; before, one whose
  page had an `answers` component was reported as `INVALID_RESPONSE`. Where the Session in the reply
  cannot be read whole, `data` is a `WrittenSession` (`id`, `revision`, `status` and
  `unreadable: true`), never a Session that was not checked. Types: `publish` and `complete` return
  either; `isInteractiveSession` tells them apart.
- `verifyWebhook` accepts a `response.accepted` or `ask.closed` message with a member it does not know,
  and returns only the members it knows; before, it refused the message. Nothing else is relaxed.
- Contract snapshot from Sess runtime commit `62751cc` (see `contract/contract-lock.json`). The
  generated types gain the two trial reads of an accepted answer's receipt, its decision bundle and
  its PDF; more 409, 410 and 503 answers, for a receipt that is restricted, was deleted or cannot be
  checked just now; the `Sess-Pdf-Text` header on a receipt PDF; and version 3 of the link's JSON,
  the `answers` component and `answers_shown_to`. The contract's types of the two webhook messages,
  `WebhookDelivery` and `AskClosedDelivery`, now allow members they do not name. So on a
  `response.accepted` event (`WebhookEvent`), a misspelt member compiles and has the type `unknown`,
  where it was a compile error. What `verifyWebhook` returns does not change with the types: only the
  members it knows.

## 0.12.1 — 2026-12-25

- `checkReceiptFile` checks a receipt record against its contract before anything is sent. A
  record over the contract's size is refused as `unsupported` (`too_large`); one with an extra or
  missing field or a value of the wrong type is refused as `invalid` (`malformed`). Neither sends
  anything. A record that passes is sent to the issuer's public check as checked: re-serialized,
  with the parts the contract leaves open as supplied.
- `checkReceiptFile` takes `archivalRecord`: `'refuse'` refuses a receipt record before anything is
  sent, as `unsupported` (`archival_record_refused`), and checks every other file as before;
  `'only'` checks a receipt record and nothing else, and refuses any other file before anything is
  sent, as `unsupported` (`archival_record_required`). A record is still checked against its
  contract first. Without the option, or with `'check'`, nothing changes. The two reasons are
  exported as `ARCHIVAL_RECORD_REFUSED` and `ARCHIVAL_RECORD_REQUIRED`.
- `sess.receipts.verifyResponse` and `verifyClosing` no longer reject a receipt signed under a key
  published in the ten seconds since the last key fetch. Inside that cooldown, a verification that
  meets an unknown key waits for the rest of it, never past its own deadline, then refreshes the
  key set once from the configured Sess origin, shared with every other waiting verification, and
  verifies the same receipt again. A key still absent then is rejected as `UNKNOWN_KEY_ID`, as
  before. A verification whose deadline ends during the wait fails with a timeout, not as an
  unknown key. If that refresh fails, every waiting verification fails with
  `KEY_RESOLUTION_FAILED`.
- Contract snapshot from Sess runtime commit `77878bc` (see `contract/contract-lock.json`). The
  connector's authorization metadata types (`ProtectedResourceMetadata` and
  `AuthorizationServerMetadata`) now take every permission Sess offers in `scopes_supported`,
  including `sess:inboxes` and names added later; they took only `sess:interact`. A granted
  `scope` (`OAuthTokenResponse`) is the space-separated list of permissions. Generated types also
  gain `LinkReadResponseV2` and the `Sess-Link-Version` header on `GET /s/{token}`, with
  `Content-Location` on an inbox address's read, `address_kind` on a link read, a 429 answer to a
  link's answer, and the sign-in pages' `intent` field and 409 `STEP_UP_STALE` answers.

## 0.12.0 — 2026-12-20

- Start another agent at its public address: `startLink(address, { surface_revision })` starts it
  once and returns its run. An agent's address shows a Start card with one `start` action and no
  question, and its read says `address_kind: "agent"`. Only that member makes a read a Start card
  (`isStartCard`): an inbox that looks the same is answered as an inbox, a read without the member
  is never started, and any other value is refused. `answer` refuses a Start card and sends
  nothing. The start's
  grant file is saved before it is sent. When the outcome is not known, call `startLink` again with
  the same grant file: it sends the identical start, which never starts the agent twice. A new
  start is never sent in its place.
- `readLinkRun(address, run)` reads where the run stands: `pending` until the agent asks its first
  question, then `ready` with that question's private link; or `finished`, `failed`, `cancelled`,
  `expired` or `revoked`. It reads the run with the run's own credential, which is never shown or
  serialized; `linkRun` rebuilds a run from a saved ID and credential. The same read returns
  `result`: the agent's final result once it reports one, null before. It is the agent's own
  report, not a signed receipt and not proof of what was done. A start whose reply was lost is
  repeated identically, which returns the same run, and that run is read the same way.
- `readLink` returns the agent's result on a finished private link: `agent_result`, the title, text
  and rows the finished page shows under "From the agent". It is present on every `completed` read
  of a private link and nowhere else, with a `status`: `given`, with the `result`; `none`, when the
  page shows none; or `not_available`, when the Sess server answered an earlier version of the read,
  which cannot say. The result is the agent's own words, marked `signed: false` and
  `trusted: false`: Sess does not check it and no receipt or signed file holds it. A run's own
  `result` (`readLinkRun`) is another thing and may differ. `readLink` now sends
  `Sess-Link-Version: 2`, and its `version` is 2 from a server that answers it, otherwise 1; every
  other member reads as before. A server that refuses the version answers 406, which is never
  retried. `npx @sess.si/sdk answer <link>` prints the same.
- `sess.targets` manages your workspace's agents with your API key: `register`, `list`,
  `retrieve`, `update`, `share`, `unshare`, `verify`, `issueGrant` and `revokeGrant`. A register
  sends one `Idempotency-Key` on every attempt; an update, a verification and a grant are sent
  once, and an outcome that cannot be told is `outcome: 'unknown'`.
- `sess.invocations` starts a run with a start grant and reads or cancels it with the run's
  participant credential; it never sends your API key. A start is one `requestId`
  (`sess.invocations.newRequestId()`) with one input: a retry sends the same values only, and the
  same `requestId` returns the same run (`replayed: true`). The grant secret and the participant
  credential are left out of `JSON.stringify` and `console.log`.
- `checkReceiptFile(file, { issuer })` checks a receipt file someone gives you, as `sess verify`
  does, from its bytes or text: a decision bundle, a kept file, a receipt PDF from Sess (by the
  signed record inside it, never its pages), a closing receipt, or a receipt record. It returns one
  result with `genuine_at_signing`, `eligible_now`, `content` and `rounds` reported apart, and an
  `outcome` of `verified`, `invalid`, `partially_checked`, `unsupported` or `unavailable`. Genuine
  when signed is judged under the issuer's receipt key history (a receipt signed by a key since
  retired is genuine, though no longer usable now; a history that cannot be read is `unavailable`,
  never a refusal), usable now under the keys it publishes today. It trusts only the issuer you pass
  and the key material that issuer publishes, never keys in the file; it sends no credential and
  fetches nothing the file names. A receipt shows what Sess accepted from someone holding the link,
  not who answered or that anything was done afterwards.

## 0.11.0 — 2026-12-18

- Answer a Sess link you were given: `answer(link, { surface_revision, action_id, data })` sends the
  answer, checks the signed file and returns once it is saved. Calling it again sends the same
  saved request with the same grant, never a second answer. That needs the grant file kept: the
  same data sent without it is a new submission, not a retry. `npx @sess.si/sdk answer <link>`
  with `--revision`, `--action` and `--data` does the same from a terminal. It needs no API key.
  `answer` uses `readLink`, `answerLink` and `keepLink`, and each works on its own. `linkStatus`
  reads where a link stands, and `waitLink` waits until the sender asks again or the exchange is
  completed.
- `answer`, `readLink` and `answerLink` take an Ask's link and an inbox's address too. There the
  answer starts your own exchange: its private link comes back as `link`, and the signed file is
  fetched there. The same answer sent again with its grant never starts a second exchange, and
  returns the same private link, even once the file is saved; when it cannot, the result keeps the
  answer accepted and says why in `linkNotRecovered`.
- `checkKeptAnswer` checks a signed file you fetched with `keepLink` the way `answer` does: that it
  verifies, and that it holds the answer you sent.
- `receiptIssuer` on `answer` names the origin whose keys check the file; a link on sess.si needs
  nothing.
- Advanced: a single-inbox call with `{ withMeta: true }` returns `{ data, meta }`, and
  `meta.inboxResolution` says how Sess holds that inbox's address, when Sess sent it. `readLink` of
  an inbox's address reports `heldAddressPath`, the address Sess read it by. Neither is followed, and
  neither is permission for anything.
- The documentation of `sess.inbox.retire` said a retired inbox's name can name a new inbox. It
  cannot: retiring closes the inbox for good and frees a place on your plan, and a new inbox needs
  another available name. To use its address again later, pause the inbox instead.
- The 0.10.0 notes said an inbox keeps what people send until you read it. Reading deletes nothing
  and keeps nothing longer: each answer is kept for your plan's retention period.
- Contract snapshot from Sess runtime commit `5e0d545` (see `contract/contract-lock.json`). Generated
  types now include `GET /s/{token}` (`readLink`) and its schemas, `accepted_through` on accepted
  answers, `can_start` and `missing` on an agent address's sharing settings, and
  `Sess-Inbox-Resolution` on responses that return a single inbox. The inbox answer type drops
  `revision_envelope`, which Sess never returned there.
- `checkClosingAuthenticity` no longer reports a genuine closing receipt as `receipt_malformed` when
  its keys are unavailable. If your `keyResolver` fails, it throws `KEY_RESOLUTION_FAILED` (kind
  `receipt_verification`), as `verifyClosingReceipt` does; if the set your resolver returns is not a
  key set, it throws that set's error (`INVALID_JSON`, `INVALID_KEY_SET`, `INVALID_PUBLIC_KEY` or
  `DUPLICATE_KEY_ID`); keys you pass that are not a key set throw a TypeError. Check again once the
  keys are available.
- The documentation of `answer()`'s errors said a `receipt_verification` error means "Not accepted".
  A verification failure does not establish whether an answer was accepted. When Sess's keys were
  unavailable (`KEY_RESOLUTION_FAILED`) the answer may have arrived and is only not verified yet:
  call `answer()` again on the same handle. The person does not answer again.
- `sess.sessions.exportDecisionBundle(sessionId, eventId)` exports one accepted answer's decision
  bundle with your API key, through the existing `GET /v1/sessions/{id}/events/{event_id}/bundle`.
  It returns the bundle exactly as Sess sent it, typed `ExportedDecisionBundle`, once its shape and
  version match the API this SDK supports (otherwise `INVALID_RESPONSE`); its signature, content
  and context are checked only by `verifyDecisionBundle`. Sess's refusals come back unchanged: 404
  when your workspace has no such Session, the Session has no such accepted answer with a receipt,
  or its content was deleted; 409 `EVIDENCE_RESTRICTED` while the receipt is restricted; and 410
  `EVIDENCE_DELETED` once it was deleted. Nothing else in the SDK calls it.

## 0.10.1 — 2026-12-16

- `verifyWebhook` now accepts the optional `accepted_through` field on `response.accepted`
  deliveries. Its values are `form` and `json`. Earlier versions reject signed deliveries
  containing this field with `WEBHOOK_INVALID_PAYLOAD`.
- Session, Ask and Event reads preserve the field and reject unsupported values with
  `INVALID_RESPONSE`. Event reads also reject the field on events other than `response.accepted`.
- Webhook signature, timestamp and unknown-field validation remain in force. Runtime dependencies
  are unchanged. The default `User-Agent` names the new version.

## 0.10.0 — 2026-12-14

- Messages and docs say "exchange" where they said "interaction". Tool names, inputs and results
  are unchanged. sess_complete is now titled "Finish the Sess exchange".
- An inbox: a permanent address that asks one question and keeps what people send until you read
  it. `sess.inbox({ name, question, fields })` creates one, in the shape of `sess.ask`, and
  returns it with its address; `shared: true` opens it at once. `sess.inbox.read(inbox)` reads a
  page of answers without consuming them (`view: 'all'` includes those marked read), and
  `sess.inbox.ack(inbox, eventIds)` marks exact answers read, safe to repeat. `list`, `retrieve`,
  `share`, `pause` and `retire` manage inboxes; `retire` is for good. `checkNames(names)` checks one
  to five address names and claims nothing. An inbox is named by its ID or its name.
- An inbox create carries an `Idempotency-Key`, one per call unless you pass `idempotencyKey`, and
  is retried with it, so a retry never makes a second inbox; an outcome the SDK could not confirm
  is `unknown_outcome` with that key. `read` does not check receipts: verify each answer with
  `sess.receipts.verifyResponse` before you use it.
- On the inbox operations and the name check, a refusal carries Sess's own message in `message`
  and `apiMessage` when it is plain text with no link or token; every other route keeps the fixed
  message. New types `Inbox`, `InboxList`, `InboxAnswers`, `InboxAnswer`, `InboxAckResponse`,
  `AddressNames`, `CreateInboxRequest`, `InboxInput`, `InboxResource` and the options. Needs a Sess
  runtime with the inbox routes (the contract is re-pinned for them).

## 0.9.0 — 2026-12-04

- The agent's result: when you complete a Session, you can send one short result, which the person
  sees on their finished page under "From the agent". `sessions.complete(id, { ifMatch, result })`
  sends it as `{ result }`: a `title`, and if you wish a `text`, up to 8 `rows`, or both. A
  value over its limit is refused with `400 INVALID_SCHEMA`, naming the field and the
  limit, and nothing is completed. Completing with no `result` sends no body, as before.
- `sess.ask()`: `answer({ result })` takes a function that receives the verified answer, does your
  work, and returns the result the completion sends. It runs once for the answer; a replay sends
  the same result. Without it, `answer()` completes as before.
- The completed Session and its `session.completed` Event carry the result back as `result`. New
  types `AgentResult`, `CompleteOptions` and `CompleteSessionRequest`. A `409 ACTION_NOT_ALLOWED`
  is now a definite refusal (`outcome: "rejected"`). Needs a Sess runtime with the agent's result
  (the contract is re-pinned for it).
- The package description says a receipt can also be checked without Sess, with
  `npx @sess.si/sdk verify`.

## 0.8.0 — 2026-12-03

- Receipts: `checkReceiptAuthenticity` (a decision bundle) and `checkClosingAuthenticity` (a
  closing receipt), in `@sess.si/sdk/receipts`, ask whether a record is genuine, before or after a
  receipt's expiry. Each judges the record at the time Sess says it signed it, and a receipt dated
  after your computer's time is refused. A record that fails comes back as a result, not an error: `valid` is
  false and `reason` says why. Invalid arguments throw a TypeError.
- With `keyHistory: 'fetch'`, or a key history you hold, each also checks the signing key against
  Sess's key history at the time the receipt was signed, and returns the key's status and dates as
  `signing_key` when the record passes or fails on its key. The reasons this adds are
  `key_window`, `key_compromised`, `key_withdrawn` and `key_trust_unavailable`
  (`KEY_STANDING_REJECTIONS`). New types `ReceiptSigningKey`, `ReceiptKeyHistory` and the
  options and results of both checks.
- `verifyResponse`, `verifyDecisionBundle`, `verifyClosingReceipt` and `sess verify` are
  unchanged. `verifyResponse` and `verifyDecisionBundle` answer whether an app may act on a
  receipt now, and refuse it after its expiry.
- Commerce: `purchaseOrder()` offers Request changes once a quantity is changed. It adds the
  Request changes button only when a row's quantity can be changed, as `invoice()` does; an order
  with nothing to change has two buttons, Decline and Approve (it had three).

## 0.7.0 — 2026-11-29

- Commerce: an items row takes `price`, the price of one, with its `quantity`. `items()` and the
  bill builders work out the row's amount as the quantity times the price, exactly, and refuse a
  stated amount that differs, a price without a quantity and a product beyond ±10^15. A new
  `editable: false` states the quantities (shown, never changed) instead of letting the person
  change them. Needs a Sess runtime with line items (the contract is re-pinned for it).

- `sess verify <file>` also checks a closing receipt and a kept file (keep-v1 to keep-v4), with
  `verifyDecisionBundle` for each answer and `verifyClosingReceipt` for the closing receipt and
  its set. Without `--keys` it fetches the issuer's published key set once (`--issuer` defaults to
  `https://api.sess.si`); `--keys` and `--issuer` are no longer required.
- Each answer is now judged at the time Sess says it signed it unless `--now` is given, so an
  answer past its `exp` still verifies. The signing time is still checked against this
  computer's clock: an answer or closing receipt dated more than 60 seconds after it is refused
  (`not_yet_valid`).
- The summary's words changed: `Verified: …` and `Unverified. …` with a `Reason` row replace
  `Valid decision bundle.` and `Invalid decision bundle: …`; a `Keys` row says where the keys came
  from. The `--json` result of a bundle keeps its shape; its `checked_at` is the time the answer
  was judged at.
- New exit codes: 4, the published keys could not be fetched or used; 5, not everything in the
  file could be checked. QR receipt codes and a lone round receipt are refused (exit 2).
- `sess verify` checks a Sess receipt PDF by the kept file it carries. It never reads the PDF's pages, and it refuses anything outside the Sess profile with exit 2.
- `verifyDecisionBundle`, `verifyClosingReceipt` and every library export are unchanged.
- The README says exactly what `sess verify` fetches: Sess's published receipt keys, unless you
  pass your own key file. It links the Limits page after its lengths table.

## 0.6.0 — 2026-11-22

- The closing receipt: when a Session ends with at least one accepted answer, Sess signs how it
  ended and every accepted answer's receipt, in order. `sessions.listEvents()` returns it as
  `closing`, beside `events`, never as an Event; it is absent otherwise. New type
  `SessionClosing`.
- `receipts.verifyClosing({ sessionId, closing })` verifies it against the Session's Event log and
  the published keys and returns `{ claims, closing }`. `verifyClosingReceipt` in
  `@sess.si/sdk/receipts` verifies one offline. A round receipt offered as a closing receipt is
  refused with `UNSUPPORTED_TYPE`; rounds that are not exactly the signed ones with
  `CLOSING_ROUNDS_MISMATCH`. New types `ClosingReceiptClaims`, `ClosingCause`,
  `VerifyClosingReceiptInput`, `VerifyClosingReceiptOptions`, `VerifyClosingInput` and
  `VerifiedClosing`.
- Unchanged: `verifyDecisionReceipt` still refuses a closing receipt as newer (`RECEIPT_NEWER`),
  and `verifyWebhook` still refuses every Session message but `response.accepted`.
- The closing-receipt-v1 specification and conformance corpus are copies from Sess commit
  `7be0bf3`. The runtime dependencies are unchanged.

## 0.5.0 — 2026-11-21

- Sess's tighter text limits: title 60, description 200, heading 40, field label 40, field help
  120, option label 30, record key 24, button 16, items row name 30; every other limit is unchanged.

## 0.4.0 — 2026-11-18

- Receipt v2 reads the frozen revision envelope, `sess_revision: 2`, and only it: ten common
  members (`sess_revision`, `revision`, `session_id`, `surface_hash`, `renderer_version`,
  `published_at`, `key_id`, `grant_id`, `agent_target`, `ask_id`), then exactly one of `titles`
  (`nonce`, `grant_title`, `target_title`, `owner_name`) or `titles_digest`. `revision_hash` is
  the digest of the compact form, so both forms of one round verify the same. Each title is one
  line of plain text, 1 to 60 code points, under the shared title rule (no bidirectional,
  zero-width or invisible characters). There is no `key_label`. Both forms, neither, any other
  member, and the nine-member `sess_revision: 1` envelope that 0.3.0 read (never issued) are
  refused with `REVISION_ENVELOPE_MISMATCH`. A receipt v2 `action.label` over 24 code points is
  `INVALID_CLAIMS`. 0.3.x cannot read an issued receipt v2; update to this version.
- A receipt newer than this release, a later Sess receipt type or an envelope of a later
  `sess_revision`, is reported as newer, never as a verification failure, and nothing is
  returned: `verifyDecisionReceipt`, `receipts.verifyResponse()`, and `sess.ask()`'s `answer()`
  and `read()`, throw a `SessError` of the new kind `receipt_newer` with code `RECEIPT_NEWER`;
  `verifyDecisionBundle` returns `unsupported_version`; `sess verify` says the bundle is newer and
  exits with the new status 3.
- `verifyDecisionBundle` refuses a bundle-v2 whose envelope is the compact form (a QR code's, never
  a file's) with `revision`. A valid result's `revision_envelope` is the full form.
- New types `RevisionEnvelopeFull`, `RevisionEnvelopeCompact`, `EnvelopeTitles` and
  `EnvelopeAgentTarget`; `RevisionEnvelope` is now the union of the two forms. The receipt-v2 and
  bundle-v2 specifications and the bundle-v2 conformance corpus are copies from Sess commit
  `33cfc41`.
- Fix: `verifyWebhook` refused the webhook messages Sess sends for a Sess Ask, with
  `WEBHOOK_INVALID_PAYLOAD`. It now accepts them:
  - `response.accepted` for one respondent to an Ask carries `ask_id` (`ask_…`) beside
    `session_id`. The member is checked as an Ask ID and returned as `WebhookEvent.ask_id`. Any
    other Session's message is unchanged and has no `ask_id`.
  - `ask.closed` is its own message: exactly `type`, `event_id`, `ask_id`, `closed_by` (`max` or
    `owner`), `started` and `closed_at`, each checked, its `event_id` equal to the `webhook-id`
    header. It is returned as the new exported type `AskClosed`; `VerifiedWebhook` is now the
    union of `WebhookEvent`, `AskClosed` and `WebhookChallenge`. Code that narrows on `type` and
    treats every message that is not a challenge as `response.accepted` should check for
    `ask.closed` too.
- The runtime dependencies are unchanged. The default `User-Agent` names the new version.

## 0.3.0 — 2026-11-08

- Receipt v2: `verifyDecisionReceipt` and `receipts.verifyResponse()` verify receipts of type
  `sess-receipt-2+jwt`, which commit by hash (`surface.revision_hash`) to the round's
  `revision_envelope`: when the round was published and, when one of your API keys published it,
  that key's ID and its label at the time. A receipt v2 is verified only with its envelope:
  `verifyResponse()` passes the response's own `revision_envelope`, and `verifyDecisionReceipt`
  takes it as `revisionEnvelope`. A missing, malformed or different envelope is refused with
  code `REVISION_ENVELOPE_MISMATCH`, after the issuer, audience, expiry and signature checks.
  Receipt v1 (`sess-receipt+jwt`) is verified exactly as before.
- `AcceptedResponse.revision_envelope`, `SessionEvent.revision_envelope` (`GET
/v1/sessions/{id}/events`) and the `response.accepted` webhook message's `revision_envelope`:
  present beside a receipt v2, absent beside a receipt v1. `verifyWebhook` accepts the member.
  New types `RevisionEnvelope`, `ReceiptClaimsV1` and `ReceiptClaimsV2`; `ReceiptClaims` is now
  their union.
- `verifyDecisionBundle` and `sess verify` read bundle-v2 (a receipt v2 with its envelope) as well
  as bundle-v1, with the new reason `revision`. A valid bundle-v2 result carries
  `surface.revision_hash` and the verified `revision_envelope`. A bundle `version` above 2 is
  `unsupported_version`. The receipt-v2 and bundle-v2 specifications and the bundle-v2
  conformance corpus are copies from Sess commit `c67c792`.
- The runtime dependencies are unchanged. The default `User-Agent` names the new version.

## 0.2.0 — 2026-11-06

- A rating in `sess.ask`: a field `{ type: 'rating' }` asks for a whole number from 1 to `max`.
  `max` is 2 to 10, default 5; the person sees stars up to 5 and numbered choices above. `low`
  and `high` are optional words at the two ends, at most 24 characters each. The answer is the
  number chosen. In the types for `sessions.create()` and `publish()`, a field takes
  `rating: { low?, high? }` with the schema exactly `{ type: 'integer', minimum: 1, maximum: N }`,
  N from 2 to 10.
- Respondents in `sess.ask`: add `respondents: { max }` and the same question goes to many people
  through one link, a Sess Ask. Each person who starts gets their own page. The handle is
  `{ askId, link, max, expiresAt, read(), close() }`. `read()` returns the Ask's status and
  counts, and one page of respondents, each with their answer verified by its signed receipt and
  typed by the fields. `close()` ends the Ask; those who answered keep their pages and receipts.
  Advanced: `name`, `expires_in`, `respondent_expires_in` and `auto_complete` in `respondents`,
  and `sess.asks.retrieve()` and `sess.asks.close()` to read or close an Ask by its ID (raw
  records, not yet verified). Creation is attempted once and never retried. Without
  `respondents`, `sess.ask` is unchanged.
- The runtime dependencies are unchanged. The default `User-Agent` names the new version.

## 0.1.1 — 2026-11-04

- The npm package page only: `keywords`, and `homepage` now points at the docs quickstart. The API
  is that of 0.1.0, unchanged, and so are the runtime dependencies. The default `User-Agent` names
  the new version.

## 0.1.0 — 2026-10-31

- The first stable release, published to the `latest` dist-tag. The API is that of
  0.1.0-rc.10, unchanged.
- Development dependency only: the contract generator's `@redocly/openapi-core` now resolves
  `minimatch` 11.0.1 (advisory GHSA-g3hv-75wg-m249), through a scoped `overrides` entry. No
  runtime dependency changes; the generated types are byte-identical.

## 0.1.0-rc.10 — 2026-10-28

- Short human links: a request identifier holding a run of 22 or more base64url characters (a
  short-link token is 22, as in `/n/<token>`; a `/s/` token 43; either may be glued to more) is
  withheld from `SessError.requestId` and request events. Sess's own `req_<uuid>` ids are kept.
- A key Sess does not accept (HTTP 401 `UNAUTHORIZED`) now says so: the `SessError` message is
  "Sess did not accept your API key. Check SESS_API_KEY and the portal you made it on." instead of
  the generic "The Sess API returned an error. See the status and code fields." Other messages
  are unchanged. `code`, `status` and `requestId` are still on the error.
- A `SessError` has an own property only for a field with a value. Printing one (an uncaught
  error, `console.log`, `util.inspect`, `JSON.stringify`) no longer lists absent fields as
  `undefined`; reading an absent field still gives `undefined`. The Node quickstart and the
  README print the message first, then a `Details:` line with the code and request ID.

## 0.1.0-rc.9 — 2026-10-28

- Commerce: bills as ordinary Surfaces, for Sess's `items` component. Sess takes no payment.
  `money(amount, currency)` checks a whole number of minor units (cents for USD, yen for JPY, fils
  for BHD) and an ISO 4217 code Sess accepts; it never rounds or converts. `items()` builds the
  component with its subtotal, total and amount due computed exactly from the rows, lines and
  payments, so Sess's arithmetic check passes. `invoice()`, `receipt()`, `quote()`, `refund()` and
  `purchaseOrder()` return an `interaction` for `sessions.create()`: the card, the document's
  reference in a record under a plain name, and the buttons Sess requires (Request changes
  whenever a quantity is editable). `refund()` states positive amounts under "Refund total" and
  never a negative total. `lintText()` finds Markdown pipe tables in text and says whether to send
  an items component or a record. Limits match Sess's and reject, never truncate: row name 80,
  detail 160, totals label 40, caption 200, rows 100, totals lines 8 (`ITEMS_LIMITS`); a refusal is
  a `SessError` with code `INVALID_SCHEMA`, outcome `not_sent`, and the value's JSON pointer in
  `field`. A `record` key `__proto__`, `constructor` or `prototype` is refused. New types
  `ItemsComponent` and `ItemTotalRole` (`SurfaceComponent` includes items) and the Advanced
  `locale` on an interactive interaction. Session reads now accept an items component, and a 400
  for too many rows or totals lines carries Sess's sentence.
- Every request names the SDK in its `User-Agent` header: `sess-sdk/<version> node/<version>`.
  The new client option `userAgent` puts a wrapping client's product tokens first, for example
  `userAgent: 'my-app/1.2.0'` sends `my-app/1.2.0 sess-sdk/0.1.0-rc.9 node/24.21.0`. A value that is
  not product tokens separated by single spaces (at most 256 characters) is a `configuration`
  error before anything is sent.
- A plan limit is a refusal, not an uncertain outcome. Sess answers a create over the workspace's
  plan with HTTP 429 `PLAN_LIMIT_REACHED`, and nothing is created. The SDK now reports it as
  `kind: 'api'`, `outcome: 'rejected'`, with `code`, `reason` (`monthly_allowance` or
  `active_sessions`), `status: 429` and, for `monthly_allowance`, `retryAfterMs` from
  `Retry-After` (time until the period resets); it is never retried. Before, it was
  `unknown_outcome` ("may have succeeded"). Any other 429 (no code, or `RATE_LIMITED`) is unchanged:
  transient, retried where retries are allowed, and uncertain for a write.
- The package ships compiled output only: no source maps (`*.js.map`, `*.d.ts.map`) or
  `sourceMappingURL` comments, and no `src/` TypeScript sources (every export and types path is in
  `dist/`). The generated wire types' JSDoc names Sess specifications instead of runtime-repository
  document paths. Every published package's packed bytes now pass a hygiene check (no maps,
  fixtures, non-public hosts, credential-shaped strings or internal references).

## 0.1.0-rc.8 — 2026-10-22

- Link timing. On an interactive Sess link of 20 hours or less the
  person may ask for more time, up to ten times, never past a fixed horizon. Session reads carry
  `link_state` (`live`, `lapsed` or `expired`), `action_expires_horizon`, `extensions_used` and the
  `extensions` history; the Session log (`listEvents()`) lists the same records as
  `link_extensions`, beside the Events, whose shape is unchanged. New types `LinkState` and
  `LinkExtension`. These fields are checked when present; a runtime without link timing omits them
  and is read as before.
- `waitForResponse()` and `answer()` treat a lapsed link as still open: they keep waiting until the
  horizon and end with `wait_ended` `LINK_EXPIRED` only once a read shows the link expired (two
  seconds past its end on the runtime clock, or, when the end cannot be placed, such as a
  revocation, a later read at least the grace after the first expired read; a short `intervalMs`
  reads again sooner but never ends the wait inside the grace). A live read never ends the wait. Without `link_state` the
  deadline stays final, as in rc.7.
- Contract snapshot from Sess runtime commit `2f8500e` (see `contract/contract-lock.json`). Besides link timing it carries what Sess master already
  describes: the interactive text limits with `field`, `limit` and `length` on a length error,
  `progress`, the receipt `format` and the renderer identities list. The generated wire types gain
  them; the SDK's public types and behavior in this change are link timing only.
- Renderer identities. A receipt's `surface.renderer_version` now
  verifies when it is an identity this release bundles (`sess-html-form-1`, `sess-html-form-2`;
  `BUNDLED_RENDERER_IDENTITIES`) or one on the issuer's renderer list whose signature verifies
  under the same trusted keys and issuer, so a later Sess page change needs no SDK update. Every
  receipt that verified before still verifies, offline, with no list.
- `verifyResponse()` (and so `sess.ask()`'s `answer()`) fetch the list from the API origin
  (`/.well-known/sess-renderer-identities.json`) only for an identity this release does not
  bundle. `verifyDecisionReceipt` takes it as `rendererIdentities`; `verifyRendererIdentities`
  verifies a list on its own. A forged, unsigned, re-typed, foreign or malformed list fails with
  `INVALID_RENDERER_LIST`; an identity on no verified list fails with `UNSUPPORTED_RENDERER`, as
  before. New types `RendererIdentitiesDocument`, `RendererIdentity` and `RendererList`.
  `ReceiptClaims`' `surface.renderer_version` is now `string`.
- Renderer list editions. A list carries a signed `seq` (its edition, higher in every later
  published edition) and `iat` (when that copy was signed); `verifyRendererIdentities` returns
  `{ seq, iat, identities }`. `newerRendererList` orders two authentic lists by `seq`, with
  containment as the cross-check, and refuses lists that disagree (`INVALID_RENDERER_LIST`);
  `BUNDLED_RENDERER_LIST` is the bundled edition 1, and a verified list must agree with it. An
  older list proves the identities it holds, never their absence: an identity it does not hold is
  `UNSUPPORTED_RENDERER`, never accepted by fallback. Each online verification fetches the list
  afresh (the endpoint is served `no-store`); nothing is cached.
- `sess verify --renderers <file>`: with the issuer's signed list (verified under `--keys` and
  `--issuer`; a list that does not verify exits 2), the bundle's renderer identity must be known
  or listed (otherwise invalid, exit 1). Without it, bundle verification is unchanged.
- The receipt-v1 specification copy is from Sess commit `a60ca69` (§10, renderer identities with
  `seq` and `iat`).
- Sess's length limits, in Unicode code points and never truncated: title 80, description 280,
  heading 60, field and option labels 60, field description 160, action label 24, record caption
  200, record key 40 and string value 200, text 4,000; at most 5 actions. The types' JSDoc gives each field its
  purpose, style and limit.
- `sess.ask()` checks them before anything is sent: `question` 80, `submit_label` 24, field
  labels and options 60 (were 200).
- A length error carries `field` (a JSON pointer), `limit` and `length` on `SessError`, from
  `sess.ask()` (`INVALID_QUESTION`) and from Sess (400 `INVALID_SCHEMA`), and its message is
  Sess's own fix. The README and the quickstart show catching it, shortening the value and asking again.
  Surfaces stored before these limits still read as before.

## 0.1.0-rc.7 — 2026-10-18

Includes everything in the unpublished 0.1.0-rc.6 below, which is not published on its own.

- Advanced: a link lifetime. `sessions.create()` and `sess.ask()` take an optional `expires_in`, in
  whole seconds from creation: from 30 up to your plan's link lifetime (Sess checks the ceiling).
  Values below 30 or not whole are refused before anything is sent. Absent: the plan's lifetime,
  as before.
- The create response carries the link's expiry as `action_expires_at`; `sess.ask()` handles expose
  it as `expiresAt`. Nothing moves it later: not reading, not completing.
- `waitForResponse()` (and `answer()`) observe the expiry. Once the runtime clock (the response's
  HTTP `Date`, else this machine's) is two seconds past `action_expires_at`, one final read decides:
  an answer accepted before the expiry is returned as the result; otherwise the wait ends with
  `wait_ended`, code `LINK_EXPIRED`. The SDK never completes a Session on its own.
- `ResponseMeta.serverDate`: the response's HTTP `Date`, when the runtime sends one.
- Contract snapshot from Sess runtime commit `b48e8e7` (see `contract/contract-lock.json`), with
  `expires_in`, `action_expires_at` on create and the target's `default_expires_in`.
- `@sess.si/sdk/qr`: `qr(url, { format: 'svg' | 'png' | 'terminal' })` draws a Sess link as a
  QR code locally (error correction level M, 4-module quiet zone, deterministic, no network call), and
  `printQr(url)` prints "Scan to answer on your phone" and the code on an interactive terminal only:
  never without a TTY, in CI or with `NODE_ENV=production`; `--no-qr` or `{ qr: false }` turn it off
  and `NO_COLOR` draws it without colour. The SVG is one exact tree with the accessible title "QR code
  for this Sess link". The encoder is the Sess renderer's, after Project Nayuki's QR Code generator
  (MIT; see NOTICE). No new dependency; every existing export is unchanged.

## 0.1.0-rc.6 — 2026-10-15

- `sess.ask({ question, fields })`: one question with simple typed fields (the MCP `sess_ask`
  shape). It validates locally, creates the Session once and returns its private link before
  waiting. `answer()` verifies the receipt and exact Surface, checks that the answer is still
  current, completes the Session and returns values typed from the field definitions and checked at
  runtime. New types `AskInput`, `AskField`, `AskAnswer`, `AskHandle`, `AskOptions` and
  `AskAnswerOptions`. Every existing export, `verifyDecisionReceipt` and the advanced API are
  unchanged.
- The README opens with `sess.ask()`; the full Surface API is under "Advanced", unchanged.
- Wording only: the README's guide list and closing note, and the `0.1.0-rc.3` entry below, no
  longer refer to internal processes or unreleased work.
- Wording only: the README, the package description and four error messages say "Sess" in plain
  sentences. The README drops the stale manual-refresh caveat (the hosted page now advances between
  rounds by itself) and notes that Sess supplies the trusted workspace for verification. Error
  `kind`, `code` and every other field are unchanged.

## 0.1.0-rc.5 — 2026-10-15

- `verifyDecisionBundle` in `@sess.si/sdk/receipts`: offline verification of a bundle-v1 decision
  bundle against the issuer and keys the caller trusts, with the Sess core's checks, order, bounds,
  reasons and result object, proven against the shared conformance corpus. `BUNDLE_LIMITS` exports
  its size bounds. `verifyDecisionReceipt` is unchanged.
- The `sess` executable: `sess verify <file> --issuer <url> --keys <jwks.json>` prints a short
  summary (or `--json`), exits 0 valid, 1 invalid, 2 usage error, and makes no network calls.
- Verbatim receipt-v1 and bundle-v1 specifications in the source repository's `docs/spec/`, checked
  against the Sess copies.
- The README's first screen installs from npm (`@sess.si/sdk@next`), runs the quickstart and says what
  you'll see; it no longer describes installing a candidate tarball. Release status follows it.

## 0.1.0-rc.4 — 2026-10-14

Documentation and packaging only; the library source is unchanged from `0.1.0-rc.3`. The README's
first screen links the runnable plain-Node quickstart (only `SESS_API_KEY` needed; the human link is
printed before waiting) and points to this changelog and the registry's dist-tags for release status.

## 0.1.0-rc.3 — 2026-10-13

Unpublished corrective candidate, the first named `@sess.si/sdk`. Earlier candidates and their recorded hashes keep their historical `@sess/sdk` name; no alias is created. Inherit and validate polling operation budgets, dispose cancelled polling/backoff listeners, and match the runtime replay-key alphabet in transport and durable examples. Extend tracked-source and retained-history scanning with pinned tooling and synthetic controls.

## 0.1.0-rc.2 — 2026-10-13

Unpublished corrective candidate. Return actual verified-endpoint/redelivery bodies, restore display/interactive immutable Surface retrieval, count Unicode code points, reject nonprimitive replay options, and validate versioned durable-example checkpoints with credential-scope binding. Narrow array-item schema annotations to the runtime-supported subset.

## 0.1.0-rc.1 — Unreleased

- Compiled ESM JavaScript and declarations for the supported owner HTTP API.
- Exact-revision polling with explicit concurrency, retry and uncertain-write semantics.
- Offline and client-assisted full decision-receipt verification and raw-byte webhook verification.
- Form-authoring, durable continuation, webhook-inbox and CommonJS import examples.
- Reviewed public-contract snapshot, packed-consumer tests and protected OIDC release preparation.

This is a release candidate under review. No registry publication is implied.
