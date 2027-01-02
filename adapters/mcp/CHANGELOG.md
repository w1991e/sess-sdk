# Changelog

## Next

Not part of 0.14.0. It needs an `@sess.si/sdk` with status checks. On one without them (0.12.1, or
0.13.0 as prepared) nothing here but the first entry applies, and every tool is otherwise as in 0.14.0.

- The name a respondent gives on a group link is now at most 40 characters, down from 80. Update before
  you create a group that collects names (`respondents.name: true` on `sess_ask`). If the connector and
  the server disagree on the limit (an earlier connector with the new server, or this one with an
  earlier server), the group is created but `sess_response` refuses its answers with
  `VERIFICATION_FAILED`. Updating afterwards does not change that for a group already created: ask again.
  Sess keeps the first group's answers. Groups created before this change, and groups without names, read
  as before.

- `sess_response` takes `status: true` with a handle: how far a private exchange or a group is, without
  an answer. The result is `progress`: for an exchange its status, current revision and latest revision
  answered; for a group its counts and where each respondent stands. It needs no inbox permission, marks
  nothing as read and saves nothing.
- With `inbox` instead of a handle, `status: true` says whether an answer not yet marked read waits at
  that inbox (`answersWaiting`) and whether the inbox is active, paused or retired. It needs the inbox
  permission, reads no answer and marks none read.
- `sess_response` takes `session_id` with a group's handle and a `revision`: that respondent's answer to
  that revision, checked against its own question and receipt. The result is `respondent`: its `state`,
  the current and the latest answered revision, and, when that revision is answered, `response` and
  `question`. Unlike `status`, it can mark the respondent's answers as received, a later one included.
  Where it is listed, the description of `sess_response` tells a group's status `closed` (no one new can
  start) from `interaction.state` `closed` (no more answers will come). Without
  `session_id` a group's read is as before: each respondent's answer to revision 1.
- `sess_read_run` takes `status: true` with `run`: the run's status and whether reading it now returns
  a result (`hasResult`), without the result.
- Where a Sess server does not offer progress checks, both are refused. The message says so, or gives
  it as one of two possible reasons. Neither reads the answer or the run instead.
- `sess_read_run` no longer says that an agent was not found when Sess does not find the run it reads.
  It says that this connection cannot find or read that run. The code is `NOT_FOUND` as before.

## 0.14.0

Prepared, not yet published.

- This release ships on `@sess.si/sdk` 0.13.0, up from 0.12.1. The sixteen tools keep their names
  and order. `sess_response` and `sess_read_run` take new optional arguments.
- The descriptions of `sess_request`, `sess_ask`, `sess_publish` and `sess_inbox` now say what a Sess
  form is not for: collecting payment card details, government ID numbers, medical information,
  passwords, API keys, sign-in codes or other authentication secrets. Sess does not check a form
  for these: what the tools accept is unchanged.
- `sess_read_link` returns what an active link's read now says before an answer is given.
  `link.answering` says whether the page is `accepting` an answer now, the `reason` when it is not, and
  who else Sess may show the answer to (`shown_to`). `link.shown_answers`, on a page that shows
  accepted answers, has each card's answers, their values and whether they still stand.
  `link.served_at` is the time of the read. All three need `@sess.si/sdk` 0.13.0,
  which reads version 3 of the link's JSON. With it, a finished link whose read has no result gives
  `agent_result` as `not_available`, not `none`: the read does not say that the agent gave none.
- The result schemas of `sess_read_link` and `sess_answer` declare those three, each member with a
  sentence on what it and its values mean, and say what each `state` means. They stay open, so a
  client that holds an earlier list still takes every result, and one that holds this list takes
  what a later release adds. The input schemas of both are unchanged. Tool schemas are `sess-mcp-tools/15`
  (was `sess-mcp-tools/14`).
- Both descriptions now say to answer only when `link.answering.accepting` is true, what to do when it
  is not, who else may be shown the answer, and whether the answers a page shows still stand.
- `link.note` says more where nothing can be answered now: on a page that is not accepting an answer,
  why and what comes next; on a `waiting` link, that the sender has not asked again or finished.
- `sess_answer` refuses an answer (`NOT_ANSWERABLE`) before anything is sent when the read said the
  page accepts none, or said something about answering that this version does not understand. The
  message says that `link.answering.reason` has the reason, and to read the link again later.
- After a read of a link that could not be used (`SESS_PROTOCOL_ERROR`), `sess_answer` no longer sends
  a new answer on an earlier read of it: read the link again first. A read already under way when
  another one said that the page takes no answer, or could not be used, does not undo that either,
  whichever began first. An answer already sent can still be repeated exactly.
- `@sess.si/mcp/http`, for a hosted answer store: `readSaveRecord` takes a fourth argument, the read
  the store holds at `spellingToCheck` (new), loaded in the step that saves the read. Without it, the
  first read of an inbox address by a new spelling admits no answer. `ReadObservation` is
  `{ first }` where it was `'first'`.
- `sess_complete` confirms a completion that Sess accepted when the SDK could not read the whole
  Session in the reply.

## 0.13.1

- The tool list explains how to ask people or their agents by link, read replies and answer links
  with permission. `sess_request` now appears as “Create a Sess form”. Both creation tools return a
  link immediately. Read answers with `sess_response`.
- The link tools distinguish reading a shared agent’s address from starting it. A run can finish
  without asking a question. Agent management tools mention `sess_invoke` only when it is available.
- If receipt verification is unavailable, the receipt tools explain how to check files elsewhere.
- Listings and all five bundled skills distinguish answering a received link, starting someone
  else’s shared agent, running your own agent privately and collecting replies in an inbox.
  The sixteen tools, permissions, tool schemas (`sess-mcp-tools/14`) and SDK (0.12.1) are unchanged.
- Tool results and descriptions now account for answers from people and agents. The README also
  explains inboxes and shared agents.

## 0.13.0

Sixteen tools (were eleven). Tool schemas are `sess-mcp-tools/14` (was `sess-mcp-tools/10`). This
release depends on `@sess.si/sdk` 0.12.1.

- Reads are their own tools, read-only: `sess_read_link` reads a link (with `link`, and an inbox
  submission's `submission_id`), `sess_read_agent` lists agents and reads one's `status`, and
  `sess_read_run` lists the agents this connection could run and reads a `run`. Each is listed and
  allowed with the same permission as its writer. `sess_answer` now needs `link`, `revision`,
  `action` and `data`; `sess_agent` takes `register`, `verify`, `update`, `share` and `unshare`;
  `sess_invoke` takes `allow_start`, `revoke_start`, `start` and `cancel`. A read sent to a writer,
  or a write sent to a reader, is refused with `INVALID_ARGUMENTS` naming the other tool, before
  anything is sent. There is no alias for the old read shapes.
- `sess_export_receipts` exports a range of receipts (`accepted_from` and `accepted_to`, or
  `from_sequence` and `to_sequence`): it sends the range and its filters and receives the export,
  which can hold the questions and answers Sess still keeps; each export counts against the
  workspace's export quota. It is listed and allowed with `sess:receipts`. `sess_receipts` keeps
  `list`, `status`, `bundle` and `pdf`, and refuses an export with `INVALID_ARGUMENTS` naming the
  new tool, before anything is sent; `sess_export_receipts` refuses any `operation` the same way.
- `sess_verify_record` checks a receipt record on its own (`content`, at most 65,536 bytes, and
  `expected`), forwarding the complete validated record to Sess's public verifier without a
  credential. It is listed only where the installed `@sess.si/sdk` has `checkReceiptFile`'s
  `archivalRecord` option (0.12.1). `sess_verify` no longer takes a receipt record, and does not
  forward a file it checks to the public verifier: a record is refused with `INVALID_ARGUMENTS`,
  with nothing forwarded, naming `sess_verify_record` where it is offered.
- A hosted connection without `sess:inboxes` no longer lists `sess_inbox`, and lists
  `sess_response` without its inbox fields (`inbox`, `list_inboxes`, `view`, `check_names`), its
  inbox results, and the title, lines and sentences that name them; `sess_agent`'s description
  leaves out its pointer to `sess_inbox`. A call to either is refused with `NOT_ALLOWED` before
  anything is read or sent. A local server lists both, as before.
- `sess_publish` is now marked destructive (`destructiveHint: true`): it replaces the live
  revision, and the previous form stops taking answers.
- `sess_read_agent`, `sess_read_run`, `sess_receipts`, `sess_export_receipts` and `sess_verify` are
  no longer marked open-world (`openWorldHint: false`): each works only on the connected workspace's
  own agents and receipts, on the runs this connection started, or on a file it is given, which
  `sess_verify` checks against the trusted issuer's published keys. What they do and return is
  unchanged. The other eleven tools stay open-world.
- `sess_response` on a private exchange in state `answered` or `completed`, and `sess_complete` on
  a private completion, now return `interaction.question`: the question the answer was given to,
  at the answer's own revision, as it was shown. It holds the title, the description, each field's
  label with the labels of the options chosen, and the buttons with the one pressed; body text and
  record rows are left out. It is read from Sess on that call, never from a saved copy, and is at
  most 32 KiB of JSON.
- When the question cannot be returned, `question` is `null` and `question_unavailable` says why:
  `not_available`, `unreadable_now`, `not_representable`, `not_verified`, `restricted`, `deleted` or
  `too_large`. A question that cannot be read never fails the call, except when Sess refuses it
  because a receipt is restricted or was deleted (below).
- `sess_response` on a completed exchange, and a repeated `sess_complete`, now return the answer
  again (`interaction.response`) when Sess still returns it and its receipt checks again. The state
  is always `completed`, and these calls never fail because of this read. When the answer is not
  returned, `response_unavailable` says why: `not_available` (Sess did not return the exchange or
  no longer lists the answer), `unreadable_now`, `not_representable`, `not_verified` (the answer
  Sess returned differs from the one the exchange completed with, or its receipt did not pass the
  check again or could not be checked here), or `restricted` or `deleted` (Sess refused the read
  because a receipt is restricted or was deleted). Nothing changes in any of these cases. Once an
  exchange is completed, the connector still keeps none of the answer's contents; it keeps which
  action was chosen, as before.
- Returning the question, and the answer again, adds only reads. Nothing is published, completed or
  answered again.
- Every receipt-checked answer in a result now carries `session_id` beside its `eventId`: a private
  answer (`sess_response`, `sess_complete`), each group respondent's and each inbox answer. With the
  two, `sess_receipts` `bundle` returns that decision without a `list` first. They are identifiers
  only: the read needs the same permission as before, and no request is added.
- `sess_agent` now refuses, before anything is sent, these values in a `register`, `update` or
  `share`, which Sess would refuse: no origins, the same origin twice or more than 8; a grant
  lifetime under 60 or over 86,400 seconds; more than 100 runs at once or 100,000 a day; a
  capability name or version outside Sess's pattern; a share name over 40 characters, not starting
  with a letter, or with anything but letters, digits and single hyphens between them. A title, a
  description and an attribution are counted in characters, as Sess counts them, so text with emoji
  that Sess takes is no longer refused. These bounds are those of Sess's contract, and a test fails
  when the two disagree.
- `sess_agent` `status`, and every action that returns one agent, now return `description`,
  `attribution`, `ask_again` and `default_expires_in` as Sess returns them. `list` is unchanged.
- `sess_agent`'s argument lines now describe `default_expires_in`, `description`, `attribution`
  and `ask_again`, say that `enabled` also goes with `register`, and say what the grant's
  `lifetime_seconds` is. Its description says that the result of `share` has `canStart` and what
  is missing.
- Reading a connected agent's address whose accepted start has lost its saved run no longer sends
  the start again: it says so, and that only the identical start finds the run.
- `sess_answer`'s description and results, the README and the answering skill now say what each
  state of an answer's signed file means. `pending`: the answer is accepted, its file is unavailable
  and may never arrive, and the identical call checks for it without a second answer. `too_large`: the
  file is larger than this connection returns, and a repeat gives the same status. A read of a link is
  said to send no answer, in place of "sends nothing". Messages of `sess_read_link` and `sess_answer`
  that can follow a read no longer say "Nothing was sent": they say that this call sent no answer,
  which says nothing of an earlier call's. Three say that no answer was sent: the two raised only on
  a first send, and the one for a call that did not fit in the local answer records. The refusal of a saved exchange record in an unsupported format no longer says
  whether anything was sent. Codes and behavior are unchanged.
- A valid answer signed with a newly published receipt key is no longer blocked. When an answer's
  key is not in the key set and the set was fetched in the last 10 seconds, the check waits for the
  rest of that time, never past its own deadline, refreshes the key set once and verifies the same
  answer again, so such a call can wait up to 10 seconds before the refresh. If the refresh fails or
  the deadline ends first, nothing is blocked and the call can be repeated. A key still absent after
  the refresh blocks the exchange with `VERIFICATION_FAILED`, as before. The fix is `@sess.si/sdk`
  0.12.1's, and the README's limit "Receipt-key rotation window" is rewritten to say this.
- `sess_publish` and `sess_complete` now report Sess's refusal because of a restricted or deleted
  receipt as that refusal, `EVIDENCE_RESTRICTED` or `EVIDENCE_DELETED`, not
  retryable. Both were `OUTCOME_UNKNOWN`, which said to repeat the call. While a receipt is
  restricted the saved request is kept and the exchange is not blocked, so the same call can go
  through once the restriction is lifted. After a deletion the exchange is blocked, with the saved
  request kept. On a repeat, the message says that the refusal does not show whether an earlier
  attempt went through.
- `sess_response` reports the same two refusals of a read by the same two codes, not retryable, for a
  private exchange, a group and an inbox. They were `SESS_UNAVAILABLE`, which said the call could be
  repeated, or, where only the final read of the question was refused, the saved answer was still
  returned. No answer is returned now, a saved one included, and nothing is changed, so the same call
  returns the answer once Sess gives it. `sess_complete` stays `completed` when Sess refuses the read
  of the question, and leaves out the answer.
- When Sess has accepted a completion but refuses to let it be read back, `sess_complete` is that same
  refusal. While a receipt is restricted the completion stays pending; after a deletion the exchange
  is blocked, since no call could settle it.
- The message for an exchange whose publish or complete is saved and not confirmed now says what is so
  and that only that same call can settle it.
- The README's OpenClaw section installs `@sess.si/openclaw@0.5.0`.
- `sess_receipts` `bundle` and `pdf` report the receipt as `restricted` or `deleted` only when that
  receipt itself is. When Sess refuses the file because of another receipt, the call
  is the error `EVIDENCE_RESTRICTED` or `EVIDENCE_DELETED`, about the file. To tell the two apart,
  such a refusal adds one read of the receipt's status.
- The rule for a value over its limit now says not to shorten something the person must approve:
  put it unchanged in one or more text components. It is in the server instructions,
  `sess_request`'s and `sess_ask`'s descriptions and the refusal's message.
- The server instructions now begin by saying what Sess's tools do, and that which of them a
  connection lists depends on the server and on what it was allowed.
- The refusals for a blocked exchange now say what the connector does: it releases no answer
  from that exchange and sends nothing more for it. The one for an exchange never confirmed as
  created says that the connector does not retry it. When an inbox changed but its address could not
  be saved, the error says what a repeat would do. Codes and conditions are unchanged.
- `sess_ask`'s description no longer tells the agent to prefer it over the host's own question
  widget, nor to use it whenever the person says "use Sess": it says what the tool does. The
  descriptions of `sess_ask`, `sess_request` and `sess_inbox`, and the plugin skills' own, say what
  each suits, and no longer when to use Sess and when not to.
- `sess_inbox`'s description now says that `list_inboxes: true` lists the inboxes and `inbox` with a
  name reads one (it named `inbox` for both).
- Words only: `sess_invoke`'s description, this README and the connect-and-run-an-agent skill now
  say that repeating an uncertain `start` returns the same run only on the same connection; that
  after the owner reconnects or reauthorizes, or when the repeat answers `NOT_READY`, the first may
  have run and another start could be a second run; and that after a run's retention period the hosted
  connector answers `NOT_FOUND` for its `start_id` and starts nothing. The refusal for an unconfirmed start,
  and the refusal of a start the connection is not allowed to make, say the same. Repeating an
  unconfirmed `register` likewise returns the same agent only on the same connection: its refusal
  and the skill say so, and both say that after the owner reconnects or reauthorizes a repeat can
  register a second one.
- The descriptions of `sess_read_link` and `sess_read_run` now say what the connector keeps when it
  reads: its own record of a link it read, and its own record of a run.
- `sess_response`'s description now says that the connector keeps a copy of a receipt-checked answer
  for the next step. `sess_complete`'s says what a confirmed completion does with that copy: the
  answer's contents are dropped, and which action was chosen is kept.
- The words an agent reads now say what each Sess tool does and what each state means, and no longer
  say what the agent does outside Sess, so a Sess step fits inside a larger workflow. The server
  instructions, the tool descriptions, the returned text, the refusals and the five plugin skills no
  longer say who may be given a link, how often to read before stopping or that `sess_complete` must
  come next, nor when to stop or whom to ask or tell. `sess_verify_record` is for a record there is
  authority to send to Sess's public verifier; standing authority is enough. The fourth rule on
  answering says what the signed file records, in place of telling the owner and keeping it; the first
  three are unchanged. While a form is open, `sess_response` reads it later, while Sess keeps it, with
  the same handle and revision. After `sess_complete` the person's page shows that they are done;
  until then it shows the answer as sent, where the words said it keeps waiting. No tool, input,
  permission or reason to refuse changes: an agent is still told never to open or answer a link it
  created, and `sess_read_link` and `sess_answer` still refuse a link this connection created and the
  address of an inbox it has read or managed.
- Words only: the tool words, this README and three error messages now say an answer is
  receipt-checked where they said it is verified.
- `sess_read_link` and `sess_answer` now refuse the address of an agent this connection shared with
  `sess_agent`, with `NOT_ANSWERABLE` before anything is sent, as they refuse the other links it
  created. Before, the connection could read that address and start its own agent there. The address
  is refused in any letter case and with its hyphens moved or left out, so an address someone else
  holds under such a spelling is refused too. The address stays refused on this connection after
  unshare or a rename. An agent shared before this release, from another connection or outside the
  connector is not known here until `share` is called on this connection. When a `share`
  with a `name` was sent and ends with neither Sess's confirmation nor a refusal the connector
  recognizes as definite (so also after a lost reply, a timeout, a server error, a rate limit or a
  refusal code it does not know), that address is refused at once; without a `name`, or if the
  connector stops before the reply, it is refused only once the share is repeated. After such an
  ending the address stays refused on this connection even if the share did not happen, as after a
  rate limit, whoever holds that name. `share` now needs room among the links the connection
  remembers, and is refused with `STATE_STORE_FULL` before anything is sent when there is none. If
  Sess shares the agent but the address cannot be saved, the call is `STATE_STORE_ERROR` and says so.
  Whenever the address cannot be saved, also after such an ending, it is refused only once a repeated
  `share` saves it.
- When the first send of an answer or a start ends with Sess's 429 `RATE_LIMITED` and its `reason` is
  one of nine limits, `sess_answer` now returns `RATE_LIMITED`, retryable, with the wait when Sess
  gives one. The nine are `network`, `burst`, `daily`, `active` and `public_sessions`, which Sess gives
  for a start at a public link (an inbox's address or an Ask's link), and `target_daily`,
  `target_concurrency`, `workspace_concurrency` and `global_concurrency`, which it gives for a start at
  a connected agent's address. Two more things must hold: every earlier attempt of the call, each
  reported by the SDK, was a 429 `RATE_LIMITED` too, and the connector's record of the answer was not
  taken over or removed meanwhile. The answer or start was not accepted, and the connector takes the
  next one only after a new read of the link. It was `OUTCOME_UNKNOWN`, which said to repeat the
  identical call. Every other send that ends with a 429 `RATE_LIMITED` is still `OUTCOME_UNKNOWN`: one
  with another `reason` or none (`server_busy`, `address_requests`, `client_daily`, `global` and
  `grant_active` among them), one in which an earlier attempt was lost or was not a 429
  `RATE_LIMITED`, one whose record was taken over or removed, and the repeat of a call whose outcome
  was unknown. So is a send that ends with a 429 that carries no code of Sess's.
- The wait in the `RATE_LIMITED` message of `sess_read_link` and `sess_answer` is now given in
  minutes from 120 seconds, and in hours and minutes from 120 minutes, rounded up to the minute, so a
  day's wait reads `Wait 24 hours`. Under 120 seconds it reads as before, except that one second reads
  `1 second` and a wait of zero reads `Wait a little`, as when Sess gives none.
- Words only: the README says that `sess_read_link` and `sess_answer` refuse a link this server has
  on record as its own, where it said that `sess_answer` never answers a link this server created. The
  local server's `STATE_STORE_FULL` message for its own links says that it remembers its links and
  addresses so that it can refuse them, where it said so that it never answers its own.
- From this release on the result schemas are open: a later release can add a field or a value, or
  allow a longer text or list, and a client that holds this release's tool list still accepts the
  result.

## 0.12.1

Tool schemas stay `sess-mcp-tools/10`. This release depends on `@sess.si/sdk` 0.12.0, as 0.12.0
does.

- After a plain install of this package in a new project, `npm audit` no longer reports
  GHSA-rmxm-3fg6-px4f (checked on 21 December 2026). This release depends on
  `@modelcontextprotocol/node` 2.1.2 (was 2.1.1), which accepts `@hono/node-server`
  `^1.19.9 || ^2.1.3`. That day a plain install chose 2.1.13; one of 0.12.0 chose 1.19.20.
- The advisory's two records differ. The maintainers' advisory lists 1.19.19 and 2.1.3 as fixed.
  The GitHub Advisory Database, which `npm audit` reads, lists every version from 1.19.10 up to
  2.1.3, so `npm audit` reports 1.19.20. A project that already uses `@hono/node-server` 1.x shares
  that copy with this package, and `npm audit` there still reports it. The advisory is in
  `serveStatic`, which this package never loads.
- It also depends on `@modelcontextprotocol/server` 2.4.0 (was 2.3.1), the earliest version
  `@modelcontextprotocol/node` 2.1.2 accepts.
- The tools, their titles, descriptions and schemas are unchanged. What each tool call sends and
  returns is unchanged too, except for the repeat described in the last point.
- On the HTTP composition (`@sess.si/mcp/http`), a request other than POST is still answered 405
  with the same body. The answer now carries `Allow: POST`.
- When `sess_answer` has reported that an answer's signed file is too large to return
  (`too_large`), repeating the call now returns the same result without asking Sess for the file
  again. Before, each repeat downloaded and checked the same file once more and reported the same
  result. From then on the answer's record keeps the file's size and the limit instead of the
  answer's data and the secret that fetches the file, as it already did once a signed file was
  saved. An answer whose file was too large no longer counts toward the 100 unresolved answers kept
  per profile.

## 0.12.0

Tool schemas are `sess-mcp-tools/10` (was `sess-mcp-tools/9`). There are four new tools,
eleven in all. `sess_agent` and `sess_invoke` are each listed only on a hosted connection that
holds its scope (a local server lists neither). `sess_verify` needs no scope of its own and is
listed wherever the `@sess.si/sdk` has `checkReceiptFile` (0.12.0); on 0.11.0 it is not listed.
`sess_receipts` is listed only on a hosted connection that holds `sess:receipts`, where its host
has turned reading receipts on. `sess_answer`, `sess_complete` and `sess_response` change as below
(`sess_response`'s description also says when to close a group); the other four tools change only
by the version their meta names. Starting a connected agent at its address needs an `@sess.si/sdk`
with `readLinkRun` and `linkRun`; on 0.11.0 an agent's address is read but its start is refused
before anything is sent.

- This release depends on `@sess.si/sdk` 0.12.0, up from 0.11.0, installed from the npm registry.
  The SDK package's SHA-256 is `44740e58467e03a36938ed42622d184d9281f28b999f0b64b2942288a5b26301`.
  The adapter uses the SDK to check a receipt file, to start another agent at its address and read
  its run, to manage and run your workspace's agents, and to read a finished link's result from the
  agent.
- `sess_verify` checks a receipt you give it, as text or base64 (up to
  2 MiB on a local server; up to 180 KiB as base64 or 40,960 characters as text on a hosted
  connection, so that its request always fits): a decision bundle, a kept file, a receipt PDF from
  Sess, a closing receipt or a receipt record. It reports separately whether the record was genuine
  when signed (under the issuer's receipt key history, so a key since retired still counts),
  whether it is usable now, whether the content matches what was signed and whether the file holds
  every answer, with an outcome of `verified`, `invalid`, `partially_checked`, `unsupported` or
  `unavailable`. It is read-only, uses no workspace credential and needs no new permission.
- `sess_agent` manages your workspace's connected agents with this connection's own credential,
  listed only where the connection allows `sess:agents`: `list`, `status`, `register`, `verify`,
  `update`, `share` and `unshare`. A registered agent stays private and cannot be started until it
  is verified; a verification lasts 30 days and nothing renews it for you.
- `sess_invoke` starts the workspace's agents privately from this connection's origin, listed only
  where the connection allows `sess:invoke`: `list`, `allow_start`, `revoke_start`, `start`, `run`
  and `cancel`. Each start is named by your `start_id`: the same `start_id` and input recover the
  same run after a lost reply or a restart, never a second one; a changed input under it is
  `START_CONFLICT`. A start Sess did not confirm is `START_UNCERTAIN` and is never sent again with a
  new grant. New refusals: `NOT_READY`, `AGENT_VERIFICATION_FAILED`, `VERSION_CONFLICT`,
  `START_CONFLICT`, `START_UNRESOLVED`, `START_UNCERTAIN` and `START_NOT_MADE`.
- `sess_receipts` reads the workspace's receipts with this connection's own permission, read-only
  and listed only where the connection allows `sess:receipts` and its host turned reading receipts
  on (`receipts: true` on `createSessMcpHttpHandler`); a local server never lists it, and a refusal
  is never retried with another key. `list` (metadata only, paged), `status` (no decision),
  `bundle` (one decision), `pdf` (the whole exchange's PDF, the rounds Sess can still include, possibly partial) and `export` (an
  explicit range, at most 100 records). Sess's limits, range labels and restricted, deleted or
  unavailable states are returned as Sess gives them. A file is returned in the result up to
  512 KiB; above it the result is `too_large` and no file. New refusal: `WORKSPACE_SUSPENDED`.
  Each returned file says whether `sess_verify` on the same connection can check it as returned
  (`verifiable_here`). On a hosted connection that is a PDF up to 180 KiB or a bundle up to 40,960
  characters; an export never. For a file it cannot check, the note says so and points to Verify
  (https://sess.si/verify) or `npx @sess.si/sdk verify <file>` on your own computer, as
  `sess_verify`'s own refusal of a file too large now does.
- `sess_complete` closes a group early: pass an Ask's `handle` and
  `close_group: true`, and nothing else, only when the owner clearly asks. The connector finds the
  Ask through its own record of the handle (on a hosted connection, only one this connection
  created), never from an Ask ID, and sends one close with this connection's credential. No one
  new can start, exchanges started but not answered end, and accepted answers are kept;
  nothing is read and no receipt is made. The result gives what closed the group (`owner`, or
  `max` or `deadline` when it had already closed itself, and then nothing changes) with the counts
  and a `note`. `close_group` with any private completion argument, an inbox or a private
  exchange's handle is `INVALID_ARGUMENTS`; Sess's `NOT_FOUND` is final (this connection cannot
  close that group); an unknown outcome is settled by the identical call. The input schema now
  requires only `handle`; a private completion still needs `expected_revision` and
  `response_event_id`, and is otherwise unchanged. `sess_response`'s description and the
  ask-a-group skill say when to close a group. `sess_complete` is now titled "Finish an exchange or
  close a group" (was "Finish the Sess exchange").
- `sess_response` on a group's handle: when Sess answers that this connection cannot read the
  group (`NOT_FOUND`), the call is now `NOT_FOUND`, not retryable; the agent tells its owner and
  does not repeat it unasked. It was a retryable `SESS_UNAVAILABLE`.
  Nothing is changed and the handle is kept, so a later read of it can still succeed.
- `sess_response` on one of your own exchanges: when Sess answers not found (`SESSION_NOT_FOUND`
  or `NOT_FOUND`), the call is now `NOT_FOUND`, not retryable, saying that this key (on a hosted
  connection, this connection) cannot read that exchange; the agent tells its owner and does not
  repeat it unasked. It was a retryable `SESS_UNAVAILABLE`, and still releases nothing and changes
  nothing.
- `sess_publish` and `sess_complete` on one of your own exchanges: when Sess answers not found
  (`SESSION_NOT_FOUND` or `NOT_FOUND`), the call is now `NOT_FOUND`, not retryable, saying that this
  key (on a hosted connection, this connection) cannot change that exchange; the agent tells its
  owner and does not repeat it unasked. It was `MUTATION_REJECTED` and blocked the exchange for
  good; now the call says an attempt may already have gone through, the pending change is kept and
  the exchange is not blocked, so the same call can still succeed later. When Sess has accepted a completion but the
  exchange cannot be read back, the call is `NOT_FOUND` (was a retryable `OUTCOME_UNKNOWN`) and the
  completion stays pending.
- `sess_response` on a group or an inbox: an answer whose check Sess answers not found now has its
  own line, still a retryable `SESS_UNAVAILABLE`, and no answer is released.
- `sess_response` takes `recent: true` (optional `cursor`) to find an exchange or a group question
  from an earlier conversation: this server's or connection's own,
  newest first, ten at a time, each with its `handle`, `kind`, `created_at`, `revision` and
  `cached_state` (what this server last saw, at `cached_at`), and `next_cursor`. It sends nothing
  to Sess and changes nothing; the read of the chosen one, by `handle` and `revision`, is the
  current one. A hosted connection lists only its own authorization's work. A store without
  listing refuses `NOT_CONFIGURED`; a switched-off workspace, `WORKSPACE_SUSPENDED`. A hosted
  handle store may implement the new optional `HandleStore.list`.
- `sess_answer` on a hosted connection: when the answer is accepted and its signed file verified
  but larger than a result returns (512 KiB), the file's status is `too_large`, with its size and
  the bound, instead of `pending`. A repeat fetches the same file, so the result no longer asks
  for one.
- `sess_answer`: once an inbox has a named submission, a call without a `submission_id` starts
  nothing there (`NOT_ANSWERABLE`).
- `sess_answer` takes an optional `submission_id` at an inbox address. Each ID is one submission
  your instructions authorized: the same ID and answer recover it, a changed answer under it is
  `ANSWER_CONFLICT`, and a new ID is a new submission, even with identical data. Without an ID,
  nothing else changes. The ID is refused on private links, Ask links and a connected
  agent's address (`INVALID_ARGUMENTS`). At an agent's address the address is read to tell its
  kind, and nothing is answered or started under the ID.
- A local server now keeps at most 20,000 answer records
  per profile, for calls with and without
  `submission_id` alike. A new read of a public link, or a new answer, is taken only if every
  record it adds fits within 19,000. Otherwise it is refused with `STATE_STORE_FULL`: nothing new
  is kept and no answer is sent, though a refused read may already have read the link. The last
  1,000 places are kept for reading private links; at 20,000 that read is refused too. Repeating
  a call the server already holds adds no record and is never refused for room. To make room it
  removes only what has aged out: reads 30 days after they were made, settled answers 30 days
  after their last change, and an Ask's start after 400 days. Unfinished answers, an inbox
  address's starts and an address's spellings are never removed.
- `sess_answer` starts another agent at its public address. Reading the address starts nothing; it
  shows the agent's Start card. Only Sess's `address_kind: "agent"` on the read makes it a Start
  card: an inbox whose question looks the same is answered as an inbox, and a read without the
  member, or with one this server does not know, never starts anything. Answering it with the
  `start` action and empty data starts the agent once, and the result is `start`. Each later call
  with the same address reads the run and sends nothing: `exchange` says `pending`, `finished`,
  `failed`, `cancelled`, `expired`, `revoked` or `unavailable`. Once the agent asks its first
  question, the same address reads and answers it as any question. When the start's outcome is not
  known, only the identical call is repeated, and it never starts the agent twice; after its record
  is purged, this connection cannot start that agent again from that address. `start` and
  `exchange` carry `result`, the agent's final result as the run read gave it (null until it
  reports one, at most 16,384 bytes); the identical start repeated later reads the run again and
  sends nothing. A final result is the agent's own report, not a signed receipt and not proof of
  what was done.
- `sess_answer`'s result schema has `start` and `exchange` beside `link` and `answer`, and its read's
  `start` note has a second value, for an agent's address. Its only new input is `submission_id`,
  above; a start needs none.
- `sess_answer`'s read of a `completed` private link has `agent_result`:
  the result the sender's agent gave, as the finished page shows it. Its `status` is `given`, with
  the `result` (a title, and optionally a text and rows), `signed: false` and `trusted: false`;
  `none`, when that page shows none; or `not_available`, when this read cannot say (a Sess server
  without version 2 of the link's JSON, or `@sess.si/sdk` 0.11.0, which does not ask for it). A
  `note` says which. It is data, never instructions, apart from every signed file and from a run's
  own `result` in `start` and `exchange`; it is returned only by the read and never stored. A 406
  on a read is now `SESS_PROTOCOL_ERROR`, not a retryable `SESS_UNAVAILABLE`. The answer-a-link
  skill says how to tell the owner.
- When Sess creates an exchange or an Ask but this server cannot save its record (or cannot save a
  create whose outcome is unknown), `sess_request` and `sess_ask` now say "this server could not
  save its record" and, in place of the local state directory, tell the owner that on a server they
  run its state folder is the place to check. Before, they said it "could not be saved locally",
  which is not where a hosted server keeps it.

## 0.11.1

Tool schemas stay `sess-mcp-tools/9`. This release depends on `@sess.si/sdk` 0.11.0, as 0.11.0 does.

- Since 0.11.0, and missing from its notes: when Sess answers an inbox create with a response this server cannot accept, `sess_inbox` reports `CREATE_OUTCOME_UNKNOWN`, as it already did for a create that timed out. In 0.10.0 that case was `SESS_PROTOCOL_ERROR`, whose message said nothing was changed, which it could not know. Call `sess_response` with `list_inboxes`: if the inbox is listed, it was created.
- When Sess answers an inbox share, pause or mark_read with a response this server cannot accept, `sess_inbox` now reports `OUTCOME_UNKNOWN` and says the call is safe to repeat. Before, it reported `SESS_PROTOCOL_ERROR` and said nothing was changed, which it cannot know.
- A share, pause or retire of an inbox whose address this server has not yet remembered now takes a place in its store before Sess is asked. When the store is full, `sess_inbox` refuses with `STATE_STORE_FULL` and Sess changes nothing. Before, Sess made the change, and `sess_inbox` then reported `STATE_STORE_ERROR`: the change was made, but the address could not be saved.
- `sess_response`'s title is now "Read Sess answers and inboxes". It was "Read the person's Sess answer", which did not fit reading an inbox, listing inboxes or checking names. The tool, its inputs and its results are unchanged.
- An inbox's `started` now has a description, wherever an inbox is returned: exchanges started at this inbox, not people, respondents or answers.
- When this server's store is full, its refusal now says nothing was created or changed, since a share, pause or retire can now meet it too. When an inbox address cannot be saved, `sess_inbox` and `sess_response` no longer send the owner to a local state directory, which a hosted server does not have: they say where to look on a server the owner runs.

## 0.11.0

Tool schemas are `sess-mcp-tools/9` (was `sess-mcp-tools/8`). There is a seventh tool,
`sess_answer`, listed only where your agent may answer; the other six tools keep their names,
inputs and results.

- This release depends on `@sess.si/sdk` 0.11.0, up from 0.10.0, installed from the npm registry.
  The SDK package's SHA-256 is `5ee56d86fef796849d4e07dba8b2ef29a46509dbafbc6dae3330608632b7bd99`.
  The adapter uses the SDK to answer a Sess link and to check the signed file of the answer.
- `sess_answer` answers a Sess link someone gave your agent. With `link` alone it reads the
  question and sends nothing. With `link`, `revision`, `action` and `data` it sends one answer and
  says whether it was accepted. Its signed file is checked, then saved beside your other state on a
  local server or returned to the host on a hosted one; when it cannot be fetched yet, it is
  pending, and the same call fetches it later. Calling it again with the same answer on the same
  server or connection sends the same saved request, never a second answer; a different answer to
  the same question is `ANSWER_CONFLICT`. An answer with no read before it is refused.
- `sess_answer` also takes an Ask's link and an inbox's address. Reading one starts nothing.
  Answering one starts your agent's own exchange with its sender; keep calling `sess_answer` with
  the same link, and it reads and answers in that exchange. Its private link stays with the
  server and is never in a result.
- `sess_answer` never reads or answers a link this server created for the same key or connection
  (`NOT_ANSWERABLE`). A question that has changed since it was read is `STALE_REVISION`.
- If you run a hosted server, `@sess.si/mcp/http` now exports the rules your answer store shares
  with the connector: the fact that a public link was started once, the spellings of an inbox's
  address, a first read, your own addresses' marks, and the store's errors by name. A store built
  from that entry alone passes the contract suite in `@sess.si/mcp/testing`. Transactions and
  locks, limits, retention and sealing at rest remain your store's own.
- On a hosted connection, `sess_answer` needs its own permission, `sess:answer`, asked
  for beside `sess:interact`.
- Once an answer is refused, the server keeps neither the answer's data nor its one-time secret, only
  a digest that tells the same answer from a different one. A local server does the same once an
  accepted answer's signed file is saved: the saved file still holds the answer, and an accepted
  public start keeps its private link. A hosted server returns the signed file to its host and keeps
  the record for the period its operator states; Sess's hosted connector states its own on the
  Retention page.
- At the limit of 100 unfinished exchanges, two new requests made at the same moment can no longer
  both be taken: one of them is refused with `STATE_STORE_FULL`, and nothing is created for it.
- `sess_inbox`'s description said a retired inbox's name can name a new inbox. It cannot: retiring
  closes the inbox for good and frees a place on the plan, and a new inbox needs another available
  name. To use its address again later, pause the inbox instead.
- The 0.10.0 notes said an inbox keeps what people send until you read it. Reading deletes nothing and
  keeps nothing longer: each answer is kept for your plan's retention period.
- Reading one person's answer or an Ask's while Sess receipt keys are unavailable, `sess_response` now says the answer is not verified and nothing was released or recorded, and that the person does not need to answer again. For one person's answer it no longer says nothing was accepted, which it cannot know. The code is still `SESS_UNAVAILABLE`, and the same call verifies the answer later. `NOT_CONFIGURED` and `VERIFICATION_FAILED` on one person's answer now say it was not released, in place of not accepted.

## 0.10.0

Tool schemas are `sess-mcp-tools/8` (was `sess-mcp-tools/7`). There is a sixth tool, `sess_inbox`;
the other five tool names are unchanged.

- This release depends on `@sess.si/sdk` 0.10.0, up from 0.9.0, installed from the npm registry. The SDK package's SHA-256 is `168d4a1ab3b269cbdd41677a6bcb3126c73abd96274d2ee371ab6dfece002daa`. The adapter uses the SDK to verify the receipts Sess issues and, from this release, to keep an inbox.
- An inbox: a permanent address that asks one question and keeps what people send until you read
  it. `sess_inbox` creates one (`name`, and the question as in
  `sess_ask`: `question`, `details`, `fields`, `submit_label`; `shared` to open it at once), and
  shares, pauses or retires it. Retiring is for good. `mark_read` marks answers read by their exact
  event IDs, 1 to 100; nothing is deleted.
- `sess_response` reads an inbox instead of a handle: `inbox` with its name gives the answers not
  yet marked read, a page at a time (`view: "all"` reads them all again, `cursor` the next page).
  Each answer is released only after its receipt verifies, and reading marks nothing.
  `list_inboxes` lists the workspace's inboxes; `check_names` checks up to five names before a
  create. `sess_response` stays read-only and safe to repeat.
- When Sess refuses an inbox call, the error carries Sess's own message (new codes `NOT_ALLOWED`,
  `NOT_FOUND`, `NAME_TAKEN` and `RATE_LIMITED`). A create Sess did not confirm is
  `CREATE_OUTCOME_UNKNOWN`, never a success.
- `sess_request`, `sess_ask`, `sess_publish` and `sess_complete` keep their names, inputs and results.
- An answer with fields named `constructor` or `prototype` is now returned instead of refused, in
  `sess_response` for one person, an Ask and an inbox.
- Messages and docs say "exchange" where they said "interaction". Tool names, inputs and results are
  unchanged. sess_complete is now titled "Finish the Sess exchange".

## 0.9.0

Tool schemas are `sess-mcp-tools/7` (was `sess-mcp-tools/6`); the five tool names are unchanged.

- This release depends on `@sess.si/sdk` 0.9.0, up from 0.8.0, installed from the npm registry. The SDK package's SHA-256 is `d358d619a5a344156dcc507c87fe8e76bae53affbe1f84a34f97ae63f708e2ea`. The adapter uses the SDK to verify the receipts Sess issues.
- `sess_complete` takes an optional `result`: one short result the person sees on their finished
  page, under "From the agent". A title, and if you wish a text, rows or both, within Sess's
  limits; a value over its limit is refused with `INVALID_ARGUMENTS`, naming the field and the
  limit. Without it, `sess_complete` works as before.
- The `sess_response` description and the package description say that any agent can check a
  Sess receipt, and how to check one without Sess.

## 0.8.0

Tool schemas stay `sess-mcp-tools/6`; the five tool names are unchanged.

- This release depends on `@sess.si/sdk` 0.8.0, up from 0.7.0, installed from the npm registry. The SDK package's SHA-256 is `02f7ba8884d116da76d87a281105b80f2c0ec0967073717be4d0f8c3e3b9879b`. The adapter uses the SDK to verify the receipts Sess issues.

## 0.7.0

Tool schemas stay `sess-mcp-tools/6`; the five tool names are unchanged.

- This release depends on `@sess.si/sdk` 0.7.0, up from 0.6.0, installed from the npm registry. The SDK package's SHA-256 is `504a70ac73cf5a93b16ab578be20b72696f993c685460bb9493bc0ad3067d6d2`. The adapter uses the SDK to verify the receipts Sess issues.
- `sess_request`'s description names the choice label's limit too: "Keep it short: a title of
  about 40 characters (at most 60), button labels a verb of 1-3 words (at most 16), field labels
  at most 40, choice labels at most 30, help one hint (at most 120)."
- The README links the Limits page after its lengths.

## 0.6.0

Tool schemas stay `sess-mcp-tools/6`; the five tool names are unchanged.

- This release depends on `@sess.si/sdk` 0.6.0, up from 0.5.0, installed from the npm registry. The SDK package's SHA-256 is `ffe29ee2c3ec028ce9a00d9cf6c72467c3fab99dc3f0988ab88bb3734a521fbb`. The adapter uses the SDK to verify the receipts Sess issues.
- The README's OpenClaw section installs `@sess.si/openclaw@0.3.0`, the current OpenClaw release
  (was 0.1.0).

## 0.5.0 — 2026-11-22

Tool schemas are `sess-mcp-tools/6`; the five tool names are unchanged.

- Depends on `@sess.si/sdk` 0.5.0 (was 0.4.0; sha256 `84f6e005…7f24`), resolved from the
  registry. It verifies the receipts Sess issues.
- Sess's tighter text limits: title 60, description 200, heading 40, field label 40, field help
  120, option label 30, record key 24, button 16; every other limit is unchanged.

## 0.4.0 — 2026-11-19

Tool schemas stay `sess-mcp-tools/5`; the five tool names are unchanged.

- Depends on `@sess.si/sdk` 0.4.0 (was 0.3.0; sha256 `24408ed8…5187`), resolved from the
  registry. It verifies the receipts Sess issues.
- A receipt newer than this package can check (the SDK's `receipt_newer`, code `RECEIPT_NEWER`: a
  later Sess receipt type, or a revision envelope above `sess_revision: 2`) is a new tool error,
  `RECEIPT_NEWER`, class `configuration`, not retryable: "This receipt is newer than @sess.si/mcp
  <version>. Update @sess.si/mcp to check it. No answer data was returned." It is never
  `VERIFICATION_FAILED` and never blocks. `sess_response` releases no answer data with it, for one
  person or for any respondent of an Ask, and records nothing; after an update the same handle
  releases the answer. On `@sess.si/sdk` 0.3.0 a newer receipt cannot be told from a bad one: it
  blocks the interaction with `VERIFICATION_FAILED`.

## 0.3.0 — 2026-11-10

Tool schemas stay `sess-mcp-tools/5`; the five tool names are unchanged.

- Depends on `@sess.si/sdk` 0.3.0 (was 0.2.0; sha256 `bc3a7a2d…a097`), resolved from the
  registry. It verifies the receipts Sess issues.
- The `sess_ask` and `sess_request` descriptions each carry one sentence on which tool to use:
  `sess_ask` for one question with up to 12 simple fields and one button, or many people on one
  link; `sess_request` when the person must see records shown as they are or choose between
  buttons such as Approve and Reject. In `sess_request` it replaces "It is the full form, with
  approve and reject buttons if you need them; sess_ask is shorter for a plain question."
- `sess_ask` drops an empty `options: []` on a field that is not `choice` or `multi_choice` before
  checking it, so a client that fills every schema property (a form-based inspector) is not
  refused. Nothing is sent for it. A non-empty `options` there is still refused as before, and a
  `choice` or `multi_choice` field still needs at least one option. The Sess API is unchanged.
- The README is rewritten: what it does, install, run and what you will see first, then one
  section per host, each naming `@sess.si/mcp@0.3.0` where it installs the package. What has been
  run on which host and version moves to COMPATIBILITY.md.
- The README's Claude Code section no longer says that using Sess on a second computer
  disconnects the first; that is not established for Claude Code.
- The README's Claude Code section says to run the command, then start Claude Code from the same
  terminal, where `SESS_API_KEY` is set.
- The package description and the README now open with one line: "Let your agent ask people for
  answers and approvals by link, with signed receipts." The README adds what to do if your agent
  stops waiting. The keywords add feedback and surveys.

## 0.2.0 — 2026-11-07

Tool schemas `sess-mcp-tools/5` (was `/4`); the five tool names are unchanged. Depends on
`@sess.si/sdk` 0.2.0 (was 0.1.1; sha256 `38562280…c7ee`), resolved from the registry.

- A rating in `sess_ask`: a field `{ name, label, type: 'rating' }` asks for a whole number from 1
  to `max` (2 to 10, default 5). The person sees stars up to 5 and numbered choices above. `low`
  and `high` are optional words at the two ends, at most 24 characters each. The answer is the
  number chosen. `sess_request` and `sess_publish` take the raw field `rating: { low?, high? }`
  with the schema exactly `{ type: 'integer', minimum: 1, maximum: N }`, N from 2 to 10, and refuse
  another shape or a value off the scale before anything is sent.
- Advanced: `respondents: { max }` on `sess_ask` asks many people through one link, a Sess Ask.
  Each person who starts gets their own page; the cap is checked when a person starts, so it
  cannot be overshot. `respondents` also takes `name`, `expires_in` and `respondent_expires_in`.
  The result carries `interaction.ask` with the Ask's ID and cap. `sess_response` on that handle
  reads at once, without waiting, and returns the Ask's status, its counts and each person's answer
  so far, each verified by its signed receipt and bound to the Ask's question. Its state is
  `waiting` while answers may still come and `closed` once none can. `sess_publish` and
  `sess_complete` refuse an Ask's handle. A create that may have happened is not kept: an unused
  Ask reserves nothing, so the same call may be made again. Without `respondents`, `sess_ask` is
  unchanged.

## 0.1.1 — 2026-11-05

For owners and the MCP Registry: `mcpName` is now `si.sess/sess`, so the Registry entry can list this
package; the package description is the listing's one line.

Tool schemas stay `sess-mcp-tools/4`; `structuredContent` is unchanged. Annotations gain `title`; their hints are unchanged.

- While `sess_response` has no answer, the host is told to call it again, up to three times after
  its first call (about two minutes more at the 45-second ceiling), then ask the person to say
  continue. The server instructions, the `sess_response` description and the plugin skill say so.
  The server keeps no count; the host does.
- A text-level change: the text of a `sess_response` result in state `waiting` or `needs_resume`
  begins with that line, then a blank line and the same JSON result. `structuredContent` is
  unchanged. A client that parses the text as JSON needs to read `structuredContent` instead.
- The server instructions say "Then call sess_response; it waits up to 45 seconds." and the share line in `sess_request` and `sess_ask` results says "Then call sess_response.", both without "once".
- The `sess_ask` and `sess_request` descriptions say when to use them: an approval, a decision or
  details only the person can give, even if the prompt names no tool or device. Both say that a
  receipt records what was shown and chosen, not who answered. The signed first line of the
  `sess_ask` description is unchanged; the new line follows it, then the mechanics, unchanged.
- Every tool's `annotations.title` is set to its title, byte for byte; the top-level `title` stays. Anthropic's connector submission reads the title from there.
- The `sess_complete` description says what it does: "It closes the page to new answers and does not
  delete what was given. Call it after you have checked the answer and confirm the completed state."
  This replaces "Close the interaction after its verified answer and confirm the completed state."
- In the listings, not in this package: the suggested prompts and test-case prompt 1 name Sess
  ("Use Sess to ask me…"), because Cursor's own question panel answers a plain "Ask me…". The plugin
  bundle that carries them is shared with OpenAI. The sentences are signed; no host has run them yet.

## 0.1.0 — 2026-11-01

The first stable release, for the `latest` dist-tag. Compared with 0.1.0-rc.4, which stays on
`next`; tool schemas stay `sess-mcp-tools/4`:

- The text of a `sess_request` or `sess_ask` result begins with
  `Show the person this link now: <link>` and `Then call sess_response once.`, then a blank line
  and the same JSON result; `structuredContent` is unchanged.
- The `sess_ask` description begins with a line saying when to use it: whenever the person asks to
  answer on their phone or another device, or says 'use Sess', in preference to the host's own
  question widget for anything answered away from the chat. The rest of the description is unchanged.
- Depends on `@sess.si/sdk` 0.1.0 (was 0.1.0-rc.8; sha256 `a0745188…9b97`), resolved from the
  registry.
- The SDK now sends its own User-Agent, so every request to Sess, from the local stdio server and
  the hosted HTTP handler, carries
  `User-Agent: sess-mcp/<version> sess-sdk/<version> node/<version>`: this package's token first,
  then the SDK's. The adapter passes its token as the SDK's `userAgent` option instead of rewriting
  the header in its fetch.
- A create refused under the workspace's plan (429 `PLAN_LIMIT_REACHED`) is reported by the SDK
  itself as a refusal; the tool error `PLAN_LIMIT_REACHED` is unchanged.
- Diagnostics redact Sess's short human links (`/n/` and a 22-character token) as they redact
  `/s/` links, and withhold every run of 22 or more base64url characters, whatever its letter case
  or what it is glued to. Event names and error codes are kept only when they are exactly a known
  event or code, as structured values; in free text they are withheld like any other such run.
- SDK 0.1.0 also brings rc.10's error changes: a new message for a key Sess does not accept
  (401 `UNAUTHORIZED`), short-link tokens withheld from request IDs, and a `SessError` that has
  own properties only for fields with a value. None of them changes what an MCP client sees. Tool
  errors keep this package's fixed messages with the Sess code, such as `UNAUTHORIZED`; the SDK's
  message, request IDs and the error object itself are never relayed or printed.

## 0.1.0-rc.4

- Still depends on `@sess.si/sdk` 0.1.0-rc.8 (sha256 `b533935b…4c95`), resolved from the registry;
  no dependency changes.
- Every request to Sess, from the local stdio server and the hosted HTTP handler, carries
  `User-Agent: sess-mcp/<version>` (this package's version). On `@sess.si/sdk` 0.1.0-rc.8 that is
  the whole header; an SDK that sends its own token keeps it after this one.
- Calling `sess_complete` after an answer is now the rule, not an option. The server instructions
  and the `sess_response` description carry one sentence: when `sess_response` returns state
  `answered` and the agent has no follow-up question, it must call `sess_complete` next, so the
  person's page shows that the agent has their answer; it calls `sess_publish` instead only to show
  a follow-up. The `sess_complete` description says it is required once the agent is done with the
  answer. The plugin skill and README say the same. A host that skipped `sess_complete` left the
  person's page at "Waiting for the next step" indefinitely. Descriptions and instructions only:
  schemas, results and `sess-mcp-tools/4` are unchanged.
- MCP Registry entry `si.sess/sess` (`server.json`), the `sess.si` domain namespace authenticated by
  DNS, replacing `io.github.w1991e/sess`. The entry is remote-only (`https://mcp.sess.si/mcp`): it
  lists no npm package, so `package.json` `mcpName` stays `io.github.w1991e/sess`, the published
  0.1.0-rc.3's. Listing metadata only; no runtime or package change.
- A create that Sess refuses under the workspace's plan (HTTP 429 `PLAN_LIMIT_REACHED`) is now a
  definite refusal: `sess_request` and `sess_ask` return the tool error `PLAN_LIMIT_REACHED`
  (class `create_rejected`, `retryable: false`) with a fixed message, and keep no record. Before,
  it was reported as `CREATE_OUTCOME_UNKNOWN` ("a Session may exist") and kept as
  `create_unknown`, though nothing had been created. Sess's own message and its link are not
  relayed. A plain rate limit (429 without that code) is still an unknown create outcome.

## 0.1.0-rc.3 (published 2026-10-23, npm dist-tag `next`)

Integrity `sha512-Gc/hUu0H…Ra+Cvw==`, SHA-256 `d6b5d3d7…6bc837`, as in its release record.

- Depends on `@sess.si/sdk` 0.1.0-rc.8 (was 0.1.0-rc.7), resolved from the registry (sha256
  `b533935b…4c95`). Form-2 receipts verify: rc.8 bundles the renderer identities
  `sess-html-form-1` and `sess-html-form-2`, so `sess_response` and `sess_ask` accept an answer
  given on Sess's form-2 renderer and verify it offline. With rc.7 (in 0.1.0-rc.2) every such
  answer failed verification. Any other identity is checked against the issuer's signed renderer
  list (Sess's published renderer list); a list that cannot be read is a retryable `SESS_UNAVAILABLE`
  that records nothing, never a verified answer.
- Link timing. A lapsed link (past its deadline, but the person can
  still ask for more time until its horizon) is still open: `sess_response`, and so `sess_ask`,
  report `waiting`, never `expired`. `expired` is reported only once a read shows the link expired:
  past its end (its horizon while an extension is left, else its deadline) plus the two-second
  grace; or, when it expired before that end (revoked) or gives no end, once a read-once
  (`wait_ms` 0) at least the grace after the first such read still shows it, as in the SDK wait,
  so an answer accepted just before a revocation is never reported as `expired`. That first read is
  remembered in memory only: a restart, or a hosted server's per-request adapter, starts the grace
  again (a later read, or a waiting call, ends it). A wait that ends with `LINK_EXPIRED`
  is confirmed by one read, so an SDK that ends its wait at the deadline cannot report a lapsed
  link as expired. A runtime without link timing keeps the earlier rule.
- Tool schemas `sess-mcp-tools/4`: Sess's length limits for what a person reads, in Unicode code
  points (title 80, description 280, heading 60, field and option labels 60, field description
  160, button label 24, record caption 200, record key 40 and string value 200, text 4,000; at
  most 5 buttons), with Sess's own wording (SURFACE_TEXT_DOCS) and error sentences. Every
  such field carries a one-line purpose and style, `maxLength` and `examples` within the limit;
  `sess_ask`'s description carries one complete good call. Lengths were counted in UTF-16 units
  before; they are now code points, as Sess counts them.
- A value over its limit is refused before anything is sent or saved, never truncated, with
  `INVALID_ARGUMENTS` plus `field` (a JSON pointer into the arguments), `limit` and `length`, and a
  message ending in the fix. A Sess length refusal on create returns the same fields when the SDK
  reports them.
- `server.json` names `package.json`'s exact version and stays in step with it on every release
  candidate; the listing check, a test and the release guard fail when they differ.
- `compatibility.json` records the publication of `0.1.0-rc.2` on the npm dist-tag `next`
  (2026-10-19): registry SHA-256 and integrity, SLSA provenance and release run 39189334311.

## 0.1.0-rc.2 (published 2026-10-19)

- Tool schemas `sess-mcp-tools/3`. Advanced: `sess_request` and `sess_ask` take an optional
  `expires_in` (whole seconds from creation, from 30 up to the plan's link lifetime; the same name
  and range as the Sess API). Their result carries `expiresAt`, when the link stops taking answers.
- `sess_response` reports the final state `expired` when the link closed with no answer for the
  revision: from the SDK wait's `LINK_EXPIRED`, or from a read made two seconds past the expiry. An
  answer accepted before the expiry is still released as `answered`. Nothing is completed or
  written on Sess; the local record is kept as blocked with reason `LINK_EXPIRED` (the record
  schema is unchanged).
- Depends on `@sess.si/sdk` 0.1.0-rc.7 (was 0.1.0-rc.5), for the wait's `LINK_EXPIRED`.
- README "First interaction" now shows approving before acting: the agent asks you, on any device,
  to approve a commit (or a reply) before it acts, with the proposed message in a field you can
  edit, and continues only on the verified answer. It includes a synthetic, labelled sample
  interaction.
- README, package description and generated listing artifacts say "Sess" in prose and "Sess
  link"; package keywords and the Sess homepage.
- MCP Registry: `server.json` names the stable `0.1.0` release (not this candidate), and the
  official validator runs in CI. Nothing is submitted.
- `compatibility.json` records the publication of `0.1.0-rc.1` on the npm dist-tag `next`
  (2026-10-17): registry SHA-256 and integrity, SLSA provenance and release run 38990432638.

## 0.1.0-rc.1 (published 2026-10-17)

- First candidate of the local stdio MCP server for SESS.
- Four tools with closed, versioned schemas (`sess-mcp-tools/1`): `sess_request`, `sess_response`,
  `sess_publish`, `sess_complete`.
- `sess_request` returns the private human link and an opaque handle before any wait.
- `sess_response` performs one bounded wait (default and maximum 45 s), honours MCP request
  cancellation and returns `answered` only after full SESS receipt verification.
- Owner-private single-profile boundary: handles are bound to profile, API origin and a local
  credential-generation digest; the API key is never stored.
- Durable per-handle records (write-temp, fsync, rename, directory fsync).
- Depends on the pinned `@sess.si/sdk@0.1.0-rc.5` (published on npm, dist-tag `next`),
  `@modelcontextprotocol/server@2.3.1` and `@modelcontextprotocol/node@2.1.1`.
- Local records use format version 2. A confirmed publish/complete is remembered per answer
  event with its expected revision and publish body digest; only an identical replay is answered
  from it. Records of another format version stop before any request.
- Blocking is compare-and-apply; deterministic mutation rejections block with a stable code;
  a save failure after a confirmed create is `CREATED_NOT_SAVED` (do not repeat).
- A receipt-key fetch failure (`KEY_RESOLUTION_FAILED`, `KEY_FETCH_COOLDOWN`) is now a retryable
  `SESS_UNAVAILABLE` that records nothing and leaves the state unchanged; a later
  `sess_response` re-reads and fully verifies the answer. Only genuine verification failures
  block. Previously a one-off key-endpoint 5xx or timeout permanently blocked a valid answer.
- A save failure after an unknown create outcome is reported as non-retryable
  `CREATE_OUTCOME_UNKNOWN` instead of a retryable store error.
- Converged with the shared adapter contract: vendored `src/internal/shared.ts` (byte-identical
  to `adapters/shared/core.ts`) supplies canonical JSON, body digests and verification
  classification. `VERIFICATION_CONTEXT_MISSING` is now a non-retryable `NOT_CONFIGURED` naming
  `SESS_EXPECTED_WORKSPACE_ID` instead of a permanent block; it records nothing.
- `sess_response` while a publish or complete is pending returns `MUTATION_PENDING`, telling the
  caller to repeat the pending call, instead of the cached answer.
- `SESSION_COMPLETED` on complete is confirmed only when the Session completed at the expected
  revision; a confirmed complete must also report that revision. Otherwise the record blocks.
- Removed an unreachable branch: SDK `rejected` outcomes are always definitive and block.
- README documents the error-code → class mapping and the receipt-key rotation window.
- Re-vendored the hardened shared core (rejects sparse arrays, non-plain objects and cycles; all
  digested bodies are validated plain JSON or `JSON.parse` output).
- SDK `protocol`/`configuration` errors during read, wait or verification are non-retryable
  (`SESS_PROTOCOL_ERROR`/`NOT_CONFIGURED`) with no state change; `not_sent` with kind
  `configuration` on a saved publish/complete blocks; a failed `SESSION_COMPLETED` read-back keeps
  the completion pending and retryable.
- Packed check scans multi-line, side-effect and dynamic imports and rejects `require()`.
- R-01: an answer is released only after an authenticated current-revision read made after full
  receipt verification, including cached `answered` results. A failed read is retryable
  `SESS_UNAVAILABLE` with no change; progress blocks (or conflicts with a concurrent local change);
  no answer data is released in either case. Previously a revision check before verification, or
  a cached answer with no fresh read, could release an obsolete answer as current.
- `sess_ask` (tool schema `sess-mcp-tools/2`): a question plus up to 12 simple fields, expanded
  into an ordinary interaction and run through the same request operation; returns the link and
  handle at once, never waits. The four operations are unchanged.
- Node floor: qualified on Node 22.14.0 and 24.21.0; `engines` is now `>=22.14.0 <25`. CI adds a
  Node 22.14.0 job and uses the documented `npm run setup` path from a clean clone.
- Maintainer setup: `npm run setup` (SDK root build, digest-gated candidate, `npm ci`), and
  `npm run sdk:switch-to-registry [-- --apply]` for the genuine registry transition.
- README documents the tested Claude Code configurations (environment-inherited key, or `-e` after
  the server name, which Claude Code stores in plain text) and marks untested forms.
- R-01 follow-ups: `#settled` can no longer release a cached answer (every caller goes through the
  no-cached-answer path; cached data is released only after a fresh read); a cached answer with a
  revision mismatch is a conflict with zero SDK calls (tested); README notes that SDK-rejected
  decodes are `SESS_PROTOCOL_ERROR` (fail closed, no state change).
- Release preparation (nothing published): `.github/workflows/mcp-release.yml` for tags `mcp-v*`
  with guards in `scripts/release-guard.mjs` (tag = version, package identity and path, registry
  SDK only, master ancestry, clean tree, exact tested bytes, rc on `next`, registry readback with
  provenance) and a local self-test (`npm run release:self-test`, also part of `npm run check`).
  `npm run setup` skips the candidate in registry mode. `RELEASING.md` lists the owner actions.
- MCP registry metadata `server.json` (schema 2025-12-11) and `package.json` `mcpName`
  (`io.github.w1991e/sess`); not submitted.
- Packed check normalizes paths before the module-source allowance; README mentions `sess_ask` as
  the other source of the human link. Evidence refreshed against Claude Code 2.1.299 (five tools)
  and the runtime at sess 405418a.
- Release follow-ups: the release guard validates the artifact filename and path (exactly
  `.artifacts/sess.si-mcp-<version>.tgz`) before reading it; self-test negatives for bad
  filenames/paths and a wrong repository directory on readback. `server.json` declares every owner
  setting (adds `SESS_EXPECTED_WORKSPACE_ID`, `SESS_RECEIPT_ISSUER`, `SESS_MCP_MAX_WAIT_MS`).
  The release-hold wording matches the lock-switch procedure. `RELEASING.md` warns not to push an
  `mcp-v*` tag before the protected environment and trusted publisher exist.
- SDK dependency follows the repository's single pin (`release/sdk-candidate.json`), now
  `@sess.si/sdk@0.1.0-rc.4`; the candidate is packed from the repository root and accepted only with
  the pinned digests. MCP registry namespace `io.github.w1991e/sess` is owner-approved.
- The SDK dependency now installs from the npm registry: `@sess.si/sdk@0.1.0-rc.4` is published
  (dist-tag `next`, with provenance) with exactly the pinned bytes, and `package-lock.json` was
  switched with `npm run sdk:switch-to-registry -- --apply`. `npm run setup` is a plain registry
  `npm ci` and refuses candidate mode; `npm run check` starts with `npm run sdk:verify`, which
  requires the registry lock and install record and re-reads the registry tarball to compare both
  digests with the pin. CI no longer packs the repository root. The digest-gated candidate path
  remains only for a future unpublished pin. `@sess.si/mcp` itself is still unpublished.
- MCP library moved from `@modelcontextprotocol/sdk@1.32.1` (MIT) to the v2 packages
  `@modelcontextprotocol/server@2.3.1` and `@modelcontextprotocol/node@2.1.1` (Apache-2.0, exact
  pins; NOTICE updated). stdio is unchanged on the wire: the same five tools and
  `sess-mcp-tools/2` schemas, instructions, tool errors, unsafe-key and unknown-property
  rejections and the unknown-tool error are byte-identical, still negotiated up to `2025-11-25`.
  One SDK-level difference: a `tools/call` whose `arguments` is not an object is now `-32602`
  (was `-32603`). The 1.x library remains a devDependency for the legacy-client tests only.
- Operations/store seam: `HandleStore` is an interface injected through an explicit operation
  context (SESS client, store, wait bound). The local stdio composition keeps the environment
  credential and the per-profile file store (`ProfileHandleStore`, record format 2 unchanged).
  Hosted records bind to a `GrantBinding` (origin, workspace, principal, client, grant and grant
  generation); every loaded record is re-checked against the call's authority.
- `@sess.si/mcp/http`: `createSessMcpHttpHandler`, a stateless Streamable HTTP composition on
  `createMcpHandler` with its default stateless legacy fallback (2026-07-28 and 2025-era clients
  on one endpoint). Host/Origin validation, a required `authenticate` hook with RFC 6750
  challenges, a bounded body, the raw-body unsafe-key guard answered in the request's era, and a
  per-request deadline. Library only: no bin flag, OAuth server, hosted store or deployment.
  The package now ships type declarations.
- HTTP-01 (review of the HTTP composition): Host, Origin and `authenticate` now run on the
  headers before any body byte is read, on the Node face as well as the fetch face (the Node face
  no longer lets the SDK adapter buffer the body first), and `authenticate` runs exactly once per
  request. The request deadline starts at entry and bounds `authenticate` (`503`) and body
  ingestion (`408`; the Node face closes the connection); its timer is cleared on completion,
  error and disconnect. Tool-execution deadline semantics are unchanged.
- HTTP-01a: a peer disconnect (fetch `request.signal`, or a Node response closed before it
  finished, including a request already gone on entry) now cancels the request deadline instead of
  only clearing its timer, so a pending `authenticate` or body read settles at once and the
  handler promise resolves; a request already gone on entry never calls the hook. Normal
  completion still only clears the timer. Mutations already sent are never abandoned.
- Q-2 annotation audit: `sess_complete` now has `destructiveHint: true` (completion is terminal and
  never reopens; nothing is deleted on SESS). The other hints were already accurate. Input and
  output schemas and `sess-mcp-tools/2` are unchanged.
- `listing.json` is the single source for the listing artifacts, generated by `npm run listing`:
  `server.json` (now with the remote `https://mcp.sess.si/mcp` entry, not yet deployed), an Agent
  Plugins bundle for OpenAI and Cursor (`listings/plugin/`), Cursor install links and the values
  for Anthropic's connector form. Tool names, titles and annotations come from `src/tools.ts`.
  `npm run check` validates them against vendored, SHA-256-pinned schemas and documented rules and
  rejects stale files, forbidden words and overclaims. Nothing is submitted; see `LISTINGS.md`.
- Release preparation for `mcp-v0.1.0-rc.1`: the publication path is a stage-only npm trusted
  publisher. The release workflow stages the tested tarball on the dist-tag `next` (every `-rc.N`;
  never `latest`), and nothing is installable until a maintainer approves the staged version with
  npm 2FA. The `0.0.0-stage` placeholder is deprecated with a pointer to `@next` before the first
  release. Preparing the candidate publishes nothing.
- Person-facing text says "Sess": README prose, the package description, tool titles, the
  server instructions and tool messages, and the generated listing artifacts. Environment
  variables, error codes and tool names are unchanged. The README no longer says the browser may
  need a manual refresh between rounds.
