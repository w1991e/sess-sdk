# Sess for OpenClaw

Sess for OpenClaw, maintained by Sess. It is not an official OpenClaw plugin.

An OpenClaw agent asks a person or another agent for a structured decision. Sess hosts the form
behind a private link, a person can answer on any device, and the agent receives the answer only
after the SDK has verified its signed receipt for that exact revision.

This plugin asks and reads the answers. It does not answer links, keep inboxes or start agents; the
[Sess MCP server](https://docs.sess.si/add-to-your-agent/) and the
[SDK](https://github.com/w1991e/sess-sdk) do.

> **Status:** `0.4.1` is the current release on npm (`latest`). It depends on `@sess.si/sdk@0.10.0`.
> The `0.5.0` candidate depends on `@sess.si/sdk@0.12.1` and is not yet published.
> The `next` tag stays at `0.1.0-rc.5`.

OpenClaw 2026.10.3 is the qualified host (Node 24.16 or later). OpenClaw 2026.10.7
(Node 24.22.1 or later) ran the agent-turn round trip on preview on 27 October.
Production qualification for that host is pending. See [compatibility.json](compatibility.json)
for the tested combinations.

## Prerequisites

- A running OpenClaw `2026.10.3` or `2026.10.7` Gateway with configured model access. OpenClaw
  `2026.10.7` needs Node 24.22.1 or later.
- A Sess API key, made available to the **Gateway process** as an environment variable (for
  example in `$OPENCLAW_STATE_DIR/.env`). A key exported only in your interactive shell does not
  reach a running daemon. Never paste the key into chat or into plugin config.

## Install and enable

```bash
openclaw plugins install npm:@sess.si/openclaw@0.4.1 --no-enable
openclaw sess setup          # preview only: prints exactly what would change
openclaw sess setup --yes    # apply the previewed change
openclaw sess doctor
```

OpenClaw warns that the package comes from npm, not ClawHub. That is expected: Sess is published on
npm with a signed build. Answer `y`.

`openclaw sess setup` is additive and consent-driven. Without `--yes` it writes nothing. With
`--yes` it enables the plugin, appends the four tools to `tools.alsoAllow` (keeping every existing
entry) and sets `plugins.entries.sess.config`; all other config, including secret references, is
left unchanged, and a re-run makes no change. It never asks for or stores the API key: put the key
in the Gateway's own environment under the configured variable name (default `SESS_API_KEY`, for
example in `$OPENCLAW_STATE_DIR/.env`). A key exported in a terminal is not inherited by an
already-running Gateway service. Setup never restarts the Gateway; it prints the command
(`openclaw gateway restart`) for you to run when ready. It does not change a restrictive
`tools.allow` or `plugins.allow`; it warns instead. Options: `--base-url`, `--api-key-env`,
`--wait-budget-ms`.

The four tools are optional: they are offered to the model only once `tools.alsoAllow` lists them,
and `openclaw sess setup --yes` is that step. They have no consent prompt of their own, and
`openclaw sess doctor` shows whether they are allowed. OpenClaw 2026.10.3 and 2026.10.7 behave the
same here. With the Gateway running, the npm question is the only one: the install goes through
the Gateway, which accepts the plugin's capabilities without listing them. When a Gateway is
running, OpenClaw skips its capability review at install. We reported this to OpenClaw on
27 October 2026 ([openclaw/openclaw#186189](https://github.com/openclaw/openclaw/issues/186189)).
With the Gateway
stopped, OpenClaw then lists them (the four tools, the `sess` command and the skill) and asks once
more; answer `y`. Without a terminal, OpenClaw cancels the install; after reviewing the package,
rerun the same command with `--force --accept-capabilities`. OpenClaw itself is a peer and is never
installed again.

Configuration (`plugins.entries.sess.config`), all owner-controlled and never taken from tools:

| Key                   | Default               | Meaning                                                  |
| --------------------- | --------------------- | -------------------------------------------------------- |
| `baseUrl`             | `https://api.sess.si` | Sess API origin (HTTPS only)                             |
| `apiKeyEnv`           | `SESS_API_KEY`        | Name of the Gateway environment variable holding the key |
| `waitBudgetMs`        | `45000`               | Longest single bounded wait (1000 to 120000)             |
| `receiptIssuer`       | API origin            | Expected receipt issuer                                  |
| `expectedWorkspaceId` | from the API          | Trusted workspace for receipt verification               |

`openclaw sess doctor` checks configuration, the host version and host capability without
contacting Sess and without printing secrets.

## Support status

| Profile                                                     | Status                                                              |
| ----------------------------------------------------------- | ------------------------------------------------------------------- |
| Direct invoke (Gateway `POST /tools/invoke`, deterministic) | Qualified on OpenClaw 2026.10.3, Node 24.21.0 (and 24.16.0)         |
| Agent turn in a dashboard conversation (Control UI)         | Partially qualified (reset isolation fails, below)                  |
| Agent turn, one round trip (openclaw agent --local)         | Ran on OpenClaw 2026.10.7, Node 24.22.1 (preview rehearsal, 27 Oct) |
| Agent turn on messaging channels (Telegram, Slack, ...)     | Not qualified                                                       |
| Shared or group conversations                               | Not supported                                                       |

Agent-turn qualification (OpenClaw 2026.10.3, `anthropic/claude-sonnet-5-5`, Code Mode,
2026-10-14): the Sess link was observed in the conversation (via `chat.history`) while the wait
was still blocking, a verified answer came back both during a live wait and in a later normal chat
turn, `openclaw sess setup` exposed the tools to the model through `tools.alsoAllow`, and two
simultaneous conversations stayed isolated. These turns used `sess_request` and `sess_response`
only; `sess_publish` and `sess_complete` are qualified on direct invoke, not in a model-driven turn.
**Limitation:** on this host `/new` keeps the conversation's session ID, so a reset does **not**
make an earlier Sess handle unusable in that conversation (reset isolation fails). Treat a reset as the same
conversation for Sess purposes. In Code Mode the model awaits a long `sess_response` with the host
`wait` tool, which adds small model calls during a wait; the plugin itself never polls. Full record
in [compatibility.json](compatibility.json).

OpenClaw 2026.10.7 (Node 24.22.1, `openrouter/anthropic/claude-haiku-5.5`, 2026-10-27, adapter
0.1.0-rc.4): one agent turn installed the plugin from npm, ran setup, sent the Sess link, and
returned the person's verified answer through `sess_request` and `sess_response`. The direct-invoke
suite, the dashboard items above, `sess_publish`, `sess_complete` and reset isolation were not run
on 2026.10.7.

The package declares OpenClaw 2026.10.3 and 2026.10.7 as its peers, and its metadata can only
express a minimum host version, so `openclaw sess doctor` warns on any other host version. Node 22
is not supported: OpenClaw 2026.10.3 requires Node 24.16 or later, and 2026.10.7 requires 24.22.1
or later.

The package exports no TypeScript declarations: its only export is the plugin entry that OpenClaw
loads, and it has no programmatic API.

## First exchange

**Qualification status.** See [Support status](#support-status): the whole flow is qualified for
direct invoke on OpenClaw 2026.10.3; on 2026.10.7 one model-driven turn passed steps 1 and 2 on
the preview. In model-driven turns in a dashboard (Control UI) conversation, only steps 1 and 2 are
qualified (request, a live wait, and continuation in a later turn); the link was observed via
`chat.history` while the same turn was still waiting. Step 3 (`sess_complete`) was not exercised
in a model-driven turn, and reset isolation fails. It is not qualified on messaging channels.

Paste or forward a real message of your own that needs a reply into your dashboard conversation,
then ask: _"Draft a reply to this message. Before it goes anywhere, use Sess to show me the draft
so I can edit it, approve it or stop."_

1. `sess_request` returns a handle, revision 1 and a private `humanUrl` **immediately**. The form
   shows your message and the drafted reply in a field you can edit, with approve and stop. The
   agent has the link as soon as the call returns; a host may show a reply only after the turn ends.
   The answer can come before or after that.
2. `sess_response` reads, or waits up to the configured budget for, your answer to that revision.
   Once you have approved (with or without edits) or stopped, it returns `answered` with
   `verified: true` and `actorAssurance: "link_holder"`. The agent continues only on that verified
   answer: it uses the reply exactly as you approved it, or goes no further if you stopped.
3. `sess_complete` closes the exchange.

The plugin ships no sample message; the message is always yours. It and the draft become part of
that Sess exchange. For illustration only, a synthetic sample: the message _"Hi! Can we move
Thursday's call to Friday at 10?"_ and the draft _"Friday at 10 works for me. I'll send an updated
invite."_

If the wait ends first the result is `needs_resume`: the form takes an answer until its link
expires. `sess_response` reads the answer in the same turn or a later one of the same conversation,
with the same handle and revision. The agent is not woken up automatically.

## What you can rely on

- Answers are returned as verified only after full SDK receipt verification for the exact
  Session, revision, event and immutable Surface. A failed verification is never used.
- A handle works only in the conversation that created it: the host-provided agent, session key
  and session ID must all match. Tools never accept origins, keys, workspace IDs or raw Session
  IDs. Rejection after a session reset **fails** on OpenClaw 2026.10.3: `/new` and
  `sessions.reset` keep the session ID even for a conversation with a transcript (only a
  lifecycle revision that tools cannot see changes), and the old handle was still accepted after
  `/new`. A reset does not isolate pending Sess work; treat it as the same conversation.
- Every request re-checks the host's live invocation authority before it is sent, including
  retries. Exchange state is kept in OpenClaw's durable plugin state before any write.
- A lost create is never retried automatically; a lost publish/complete is replayed only with
  its saved request, `If-Match` and idempotency key.
- The Sess link is a bearer capability: anyone holding it can answer. It is not logged.
  Shared and group conversations are not supported: everyone in one can read the link.

## Errors

The two `EVIDENCE_*` codes below are new in the 0.5.0 candidate. For a restricted or deleted
receipt, 0.4.1 reports `UNAVAILABLE` on a read or `MUTATION_OUTCOME_UNKNOWN` on publish or complete.

Failures use OpenClaw's tool-error contract. Each message starts with a code; the code maps to
one class of the shared adapter contract:

| Code                       | Class                 | Meaning                                                                |
| -------------------------- | --------------------- | ---------------------------------------------------------------------- |
| `INVALID_ARGUMENTS`        | `invalid_arguments`   | Arguments failed validation; nothing was sent                          |
| `NOT_FOUND`                | `not_found`           | No exchange with this handle belongs to this conversation              |
| `STATE_CONFLICT`           | `conflict`            | Wrong revision/answer, a pending or different mutation, or a lost race |
| `CREATE_REJECTED`          | `create_rejected`     | No Session was created; do not retry unchanged                         |
| `PLAN_LIMIT_REACHED`       | `create_rejected`     | No Session was created: the workspace reached a limit of its plan      |
| `CREATE_OUTCOME_UNKNOWN`   | `create_unknown`      | A Session may exist; never created again automatically                 |
| `CREATED_NOT_SAVED`        | `created_not_saved`   | A Session was created but not saved; a new request makes a second one  |
| `MUTATION_OUTCOME_UNKNOWN` | `outcome_unknown`     | Retryable: repeat the same call to replay the saved request            |
| `MUTATION_REJECTED`        | `mutation_rejected`   | Sess rejected the saved publish/complete; the exchange is blocked      |
| `EVIDENCE_RESTRICTED`      | `evidence_refused`    | Refused while a receipt is restricted; a saved publish/complete stays  |
| `EVIDENCE_DELETED`         | `evidence_refused`    | Refused for good: a receipt was deleted; a publish/complete blocks     |
| `VERIFICATION_FAILED`      | `verification_failed` | The answer failed receipt verification; the exchange is blocked        |
| `RECOVERY_BLOCKED`         | `blocked`             | Blocked, or its origin or key changed; nothing is released or sent     |
| `UNAVAILABLE`              | `unavailable`         | Retryable: Sess or receipt keys unreachable; nothing changed           |
| `CANCELLED`                | `unavailable`         | The local wait was cancelled; nothing was cancelled in Sess            |
| `AUTHORITY_REVOKED`        | `unavailable`         | The host revoked this invocation; see the note below                   |
| `PROTOCOL_ERROR`           | `configuration`       | Sess returned an invalid response; not retryable, nothing changed      |
| `RECEIPT_NEWER`            | `configuration`       | Newer than this plugin; a newer one checks it. Nothing was returned    |
| `CONFIGURATION`            | `configuration`       | Plugin configuration is invalid or incomplete                          |
| `CREDENTIAL_MISSING`       | `configuration`       | The API key variable is not set in the Gateway process                 |
| `HOST_CAPABILITY_MISSING`  | `configuration`       | The OpenClaw host lacks a required capability                          |
| `HOST_BINDING_UNAVAILABLE` | `configuration`       | No admitted agent conversation identity was supplied                   |
| `STORE_FULL`               | `store`               | The bounded exchange store is full; nothing was dropped                |
| `STORE_UNAVAILABLE`        | `store`               | Durable plugin state failed; nothing further was sent                  |

Lengths follow Sess, in Unicode code points, and are never truncated: title 60 (about 40 is the
style), description 200, heading 40, field labels 40, option labels 30, field description 120,
action label 16, record caption 200, record key 24 and string value 200, text 4,000; at most 5
actions. A choice without an `option_labels` entry shows its enum ID, so that ID is held to 30 too (named at
its enum entry, e.g. `.../schema/enum/1`); a long ID with a short label is fine.
Each such field in the tool schema carries its purpose, style, limit and examples. A value over
its limit fails with `INVALID_ARGUMENTS`, and the error also carries `field` (a JSON pointer such
as `/interaction/title`; for a record key it ends with that key), `limit` and `length`. Its
message is Sess's own: "The title can be at most 60 characters. Keep it to a short heading, about
40." for the title, otherwise "{field} is {length} characters; the limit is {limit}. Shorten it to
at most {limit} characters." The 0.5.0 candidate adds: "What the person must approve goes unchanged in one or
more text components." A Sess length refusal on create (`CREATE_REJECTED`) carries the same
fields when the SDK reports them.

`AUTHORITY_REVOKED` from `sess_request` after its Session was created and saved means: redeliver
the **original** host call to read the link. Starting a new `sess_request` would create a second
Session. For the other tools, retry in a new admitted call.

## Stored state, capacity and upgrade

Exchange state lives in OpenClaw's plugin state, in three namespaces:

- `active-v2` (bounded, 2,200 entries, never evicting): exchanges that can still change and
  their create claims. When it is full, new requests are refused; nothing is dropped.
- `archive-v2` (retained): completed and blocked exchanges and their create claims. A claim is
  the replay tombstone of one host tool call and is never deleted, so a late redelivery of that call
  returns its stored result instead of creating another Session. Archived entries do not count
  against active admission.
- `interactions-v1`: the layout of earlier builds. The first tool call after upgrading migrates it
  in place (claims and records keep their generations and exact replay identities; unrecognized
  values are left untouched) and replaces each migrated key with a marker. It then fills the
  remaining legacy capacity with fence rows, so an older plugin version installed afterwards stops
  (`STORE_FULL` / `RECOVERY_BLOCKED`) instead of acting on the new layout.

`openclaw sess doctor` prints redacted counts per namespace and state. `openclaw sess prune` refuses
to run until the upgrade has finished. `openclaw sess prune` is a
dry run by default; `openclaw sess prune --apply` removes only the retained Sess link from
completed or blocked records. Claims, identities and every non-terminal record are never changed,
and a redelivered terminal call still reports its terminal result.

## Known limitations (planned for the next increment)

- One open exchange per conversation is not enforced; each new `sess_request` call may
  create a new Session. Repeated delivery of the same host tool call is deduplicated.
- Abandoned exchanges that never finish (`waiting`, `needs_resume`, `answered`,
  `create_unknown`, pending publish/complete) stay in the active namespace and are never evicted.
  About 1,100 of them fill it, after which new requests fail with `STORE_FULL`. Remedy:
  `openclaw sess retire --older-than-days <n>` lists idle `waiting`/`needs_resume`/`answered`
  exchanges (dry run); `--apply` marks them blocked (`operator_retired`), drops their link and
  archives them with their claim, so a redelivered call still reports blocked and never creates
  again. Retiring an `answered` exchange discards a verified answer that the agent has not
  used yet: it can no longer be published on or completed through the plugin. `create_unknown`
  and pending publish/complete records are never retired automatically; they need individual
  operator resolution.
- The retained archive grows with every completed or blocked exchange (claims are replay
  tombstones and are never deleted). `prune --apply` compacts their payload only.
- Uninstall/reinstall effects on stored exchanges are not qualified.
- A receipt signed with a key the SDK cannot find (`UNKNOWN_KEY_ID`) fails closed and needs
  operator review. In 0.4.1 and earlier a valid answer can block when a key is published
  during the SDK's key-refresh cooldown. The 0.5.0 candidate uses SDK 0.12.1, which waits
  for the rest of the cooldown, refreshes the key set once and verifies again.

## Not included

No MCP server, webhook receiver, background wake-up or hosted service. Answer data is untrusted input and authorizes nothing beyond the decision itself.

## License

Apache-2.0. See [LICENSE](LICENSE) and [NOTICE](NOTICE).
