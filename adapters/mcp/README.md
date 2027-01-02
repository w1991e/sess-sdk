# Sess MCP server (`@sess.si/mcp`)

Your agent can ask and answer by link with your permission. Accepted answers get signed receipts.

**Install:** add `https://mcp.sess.si/mcp` to your agent as an MCP server, and sign in to Sess when it asks.

**Run:** ask your agent "Ask me on my phone what time works for a call tomorrow, using Sess."

**You'll see** a Sess link in the reply: open it on your phone, answer, and your agent carries on with your answer.

Open the link and answer. If your agent has stopped waiting, go back to the chat and say "continue".

Create a link for people or their agents to answer. With your permission, your agent can also read and answer Sess links you receive. People can make a choice, correct a detail or give approval on any device without joining your chat. Your agent gets typed answers it can use to continue the task.

Ask one person or share a link with a group for feedback, a class check or picking a time. Each respondent answers separately. Sess signs a receipt for every accepted answer so you can check the record.

A Sess inbox collects answers from people or their agents at a permanent address, even while your agent is offline. Each answer has its own signed receipt. Receiving an answer does not start your agent.

With your permission, your agent can connect an agent you run at your own HTTPS endpoint. While the site is verified, you can start private runs with typed input and read the results. You can share a public address for an agent that needs no input. Anyone with that address can start it. If someone shares their agent’s Sess address with you, your agent can inspect it without starting a run. It can start the run with your permission. Available tools depend on your connection.

Anyone with the link can answer. The receipt records what Sess accepted, not who answered. You sign in with a Sess account; the people answering need none.

## Claude Code

Run this in your terminal:

```sh
claude mcp add --transport http --scope user sess https://mcp.sess.si/mcp
```

Claude Code opens Sess in your browser. Sign in and choose Allow.

Or run it on your machine. Put your Sess API key in `SESS_API_KEY` (from your Sess account, under API
keys), run this, then start Claude Code from that same terminal. Never paste the key into a chat.

```sh
claude mcp add --scope local sess -- npx -y @sess.si/mcp@0.13.1
```

## claude.ai

In Claude, open Customize, then Connectors, choose Add custom connector and paste:

```text
https://mcp.sess.si/mcp
```

Claude opens Sess. Sign in and choose Allow.

## ChatGPT

In the ChatGPT desktop app, open Settings, Plugins, then Add and Add MCP server; name it Sess, choose
Streamable HTTP, paste the address below and Save; then on the MCPs tab choose Authenticate beside it.

```text
https://mcp.sess.si/mcp
```

ChatGPT opens Sess. Sign in and choose Allow. Some ChatGPT plans allow only tools that read. Sess
creates a link for you, so your plan needs to allow tools that make changes.

## Grok

### Grok Build: remote MCP

Run this in your terminal:

```sh
grok mcp add --transport http sess https://mcp.sess.si/mcp
```

Sign in to Sess when Grok Build asks, and choose Allow.

_If it doesn't ask, type /mcps, select sess and press i._

Paste this into Grok Build:

```text
Ask me on my phone what time works for a call tomorrow, using Sess.
```

Grok Build asks before it uses each Sess tool. Choose Always allow.

### grok.com: Connectors

On grok.com/connectors, choose New Connector, then Custom, and enter:

```text
https://mcp.sess.si/mcp
```

Sign in to Sess when Grok asks, and choose Allow.

## Cursor

Paste this into Cursor's mcp.json (`.cursor/mcp.json` in a project, or `~/.cursor/mcp.json`):

```json
{
  "mcpServers": {
    "sess": { "url": "https://mcp.sess.si/mcp" }
  }
}
```

Cursor opens Sess in your browser. Sign in and choose Allow.

Or run it on your machine. Put your Sess API key in `SESS_API_KEY` (from your Sess account, under API
keys), then use this entry instead. Never paste the key into a chat.

```json
{
  "mcpServers": {
    "sess": {
      "command": "npx",
      "args": ["-y", "@sess.si/mcp@0.13.1"],
      "env": { "SESS_API_KEY": "${env:SESS_API_KEY}" }
    }
  }
}
```

## Antigravity

Put your Sess API key in `SESS_API_KEY` (from your Sess account, under API keys), then run this in
your terminal:

```sh
agy mcp add sess npx -y @sess.si/mcp@0.13.1
```

Antigravity asks before it uses a Sess tool, usually once or twice the first time. Choose Allow,
or Always allow if you'd rather not be asked again. Never paste the key into a chat. Sign in to
Antigravity with your Google account, or use a Gemini API key.

## OpenClaw

Sess asks you through your Claw. The agent gets four tools for asking a person and reading
their answer. OpenClaw uses the Sess plugin, `@sess.si/openclaw`, rather than this server.

1. **Install.** OpenClaw warns that the package comes from npm, not ClawHub. That is expected: Sess
   is published on npm with a signed build. Answer `y`.

   ```sh
   openclaw plugins install npm:@sess.si/openclaw@0.4.1 --no-enable
   openclaw sess setup --yes
   ```

2. **Give the Gateway your key.** It reads the key from its own environment file. Sess never stores
   it. The first line waits for you to paste the key and press Enter; nothing shows on screen.

   ```sh
   read -rs K && printf 'SESS_API_KEY=%s\n' "$K" >> ~/.openclaw/.env && unset K && chmod 600 ~/.openclaw/.env
   openclaw gateway restart
   ```

3. **Ask.** In any chat, say something like: _Plan my weekend and check with me through Sess before
   you decide._ Your Claw sends you a Sess link. Answer it on any device, then tell the chat to
   continue. The answer it uses is checked against its signed receipt.

**Check:** `openclaw sess doctor` shows the setup without contacting Sess or printing your key.

## Cline

In Cline, open **MCP Servers**, then **Configure MCP Servers**, and add this to
`cline_mcp_settings.json`:

```json
{
  "mcpServers": {
    "sess": {
      "type": "streamableHttp",
      "url": "https://mcp.sess.si/mcp"
    }
  }
}
```

When Cline connects, sign in to your Sess account in the browser. No key goes in the file.

Or run it on your machine with this entry instead. Type your Sess API key (from your Sess account,
under API keys) into the file yourself, in place of `your Sess API key`. Never paste the key into a
chat.

```json
{
  "mcpServers": {
    "sess": {
      "command": "npx",
      "args": ["-y", "@sess.si/mcp@0.13.1"],
      "env": { "SESS_API_KEY": "your Sess API key" }
    }
  }
}
```

## Your own agent

Connect your MCP client to the hosted server over Streamable HTTP. It signs in with your Sess
account.

```text
https://mcp.sess.si/mcp
```

Or add this as a local MCP server in your agent:

```sh
npx -y @sess.si/mcp@0.13.1
```

Your agent asks before it starts the server. The server reads your Sess API key from the
`SESS_API_KEY` environment variable; never paste it into a chat.

Before you create a group that collects names, update to `@sess.si/mcp` 0.14.0 or later and restart your
client. An earlier version creates the group and then refuses its answers; ask again after you update.

No MCP? [Add Sess to your agent](https://docs.sess.si/add-to-your-agent/) shows a tool and handler
on the Sess SDK for an agent you build on a model API.

## First exchange: approve before acting

Have your agent check with you before it commits a change or sends a reply. Ask it something like:

> "Before you commit, use Sess to show me what changed and the commit message. Wait for my
> approval and commit with the message I approve."

The agent calls `sess_request` and shows you a Sess link at once. Open it on your phone. You
see what changed, and the proposed message in a field you can edit. Change a line if you like, then
approve, or stop. The agent waits with `sess_response` and continues only on the receipt-checked
answer: it commits with the message you approved, or does nothing if you stopped. If you are slower than
its 45-second wait, it can read again later; if it has stopped, answer and say continue.

The same works for a reply: "Before you send this reply, use Sess to show me the draft so I can
edit and approve it."

A synthetic sample of what the agent sends (sample content, not from a real repository):

```json
{
  "mode": "interactive",
  "title": "Approve this commit?",
  "source": {
    "kind": "sess_surface",
    "components": [
      {
        "type": "record",
        "label": "What changed (sample)",
        "fields": {
          "src/greeting.js": "Greeting now uses the user's first name",
          "test/greeting.test.js": "One new test for the first-name greeting"
        }
      },
      {
        "type": "field",
        "name": "message",
        "label": "Commit message",
        "multiline": true,
        "schema": { "type": "string", "minLength": 1, "maxLength": 2000 },
        "value": "Greet users by first name\n\nAdds a test for the new greeting."
      }
    ]
  },
  "actions": [
    { "id": "approve", "label": "Approve", "intent": "approve" },
    { "id": "stop", "label": "Stop", "intent": "reject" }
  ]
}
```

Text blocks are shown as plain paragraphs, so send a summary of the change rather than a raw diff;
line breaks are kept in multiline fields.

## Tools (`sess-mcp-tools/15`)

| Tool                   | Input                                                                                                                                                                                                                                                                                                                                                | Result `interaction.state`                                                                                                                                                                      |
| ---------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `sess_request`         | `interaction`, optional `expires_in`                                                                                                                                                                                                                                                                                                                 | `waiting`, with `humanUrl` and `expiresAt`                                                                                                                                                      |
| `sess_response`        | `handle`, `revision`, optional `wait_ms` (0–45000)                                                                                                                                                                                                                                                                                                   | `waiting`, `needs_resume`, `answered`, `completed`, `expired`; for an Ask `waiting` or `closed`                                                                                                 |
| `sess_publish`         | `handle`, `expected_revision`, `response_event_id`, `interaction`                                                                                                                                                                                                                                                                                    | `waiting` at the next revision                                                                                                                                                                  |
| `sess_complete`        | `handle`, `expected_revision`, `response_event_id`, optional `result`; or, to close a group early, an Ask's `handle` and `close_group: true`                                                                                                                                                                                                         | `completed`; after `close_group`, `closed` or `waiting`, with `ask` and a `note`                                                                                                                |
| `sess_ask`             | `question`, `fields` (1–12), optional `details`, `submit_label`, `expires_in`, Advanced `respondents`                                                                                                                                                                                                                                                | `waiting`, with `humanUrl` and `expiresAt` (and `ask` with `respondents`)                                                                                                                       |
| `sess_inbox`           | `action` and `name`: `create` (with `question`, `fields`, optional `details`, `submit_label`, `shared`), `share`, `pause`, `retire` or `mark_read` (with `event_ids`, 1 to 100)                                                                                                                                                                      | No `interaction`: the `inbox`, or for `mark_read` what was `marked` and what was `unavailable`                                                                                                  |
| `sess_read_link`       | `link`, optional `submission_id`                                                                                                                                                                                                                                                                                                                     | No `interaction`: the question as the link asks it; for a finished private link also `agent_result`; for a connected agent's run with no question ready, `exchange` instead. It sends no answer |
| `sess_answer`          | `link`, `revision`, `action`, `data`, optional `submission_id`                                                                                                                                                                                                                                                                                       | No `interaction`: whether the answer was accepted, and whether its signed file was saved, returned, pending or too large to return; at a connected agent's address, `start` instead             |
| `sess_read_agent`      | `action`: `list`, or `status` with `agent`                                                                                                                                                                                                                                                                                                           | No `interaction`: `agents`, or one `agent` with its verification, the date it lapses and its `description`, `attribution`, `ask_again` and `default_expires_in`                                 |
| `sess_agent`           | `action`: `register` (with `endpoint`, `capability`, `grant`, `budget`, optional `enabled`, `default_expires_in`), `verify`, `update` (with any of `capability`, `grant`, `budget`, `enabled`, `default_expires_in`), `share` (with optional `name`, `title`, `description`, `attribution`, `ask_again`) or `unshare`; `agent` except for `register` | No `interaction`: one `agent` with its verification, the date it lapses and its `description`, `attribution`, `ask_again` and `default_expires_in`                                              |
| `sess_read_run`        | `action`: `list`, or `run` with `start_id`                                                                                                                                                                                                                                                                                                           | No `interaction`: `agents`, or the `run`                                                                                                                                                        |
| `sess_invoke`          | `action`: `allow_start`, `revoke_start` (with `agent`), `start` (with `agent`, your `start_id` and `input`) or `cancel` (with `start_id`)                                                                                                                                                                                                            | No `interaction`: the permission made or ended, or the `run`                                                                                                                                    |
| `sess_receipts`        | `operation`: `list` (optional `custody`, `target_id`, `accepted_from`, `accepted_to`, `limit`, `cursor`), `status` or `pdf` (with `event_id`), `bundle` (with `session_id`, `event_id`)                                                                                                                                                              | No `interaction`: `records` and `next_cursor`, one `record`'s state, or a `file` up to 512 KiB                                                                                                  |
| `sess_export_receipts` | a range: `accepted_from` and `accepted_to`, or `from_sequence` and `to_sequence`; optional `custody`, `target_id`, `limit`, `cursor`                                                                                                                                                                                                                 | No `interaction`: the export's `range`, `scope` and `disclosure`, and its `file` up to 512 KiB                                                                                                  |
| `sess_verify`          | `content` or `content_base64`, optional `expected`                                                                                                                                                                                                                                                                                                   | No `interaction`: `verification`                                                                                                                                                                |
| `sess_verify_record`   | `content` (a receipt record's JSON text, at most 65,536 bytes), optional `expected`                                                                                                                                                                                                                                                                  | No `interaction`: `verification`                                                                                                                                                                |

Since 0.12.0. `sess_agent` (Manage your connected agents) and `sess_invoke` (Run
agents in your workspace) are listed only on a hosted connection that holds `sess:agents` or
`sess:invoke`; a local server lists neither. Since `sess-mcp-tools/13` their reads are tools of
their own, `sess_read_agent` and `sess_read_run`, read-only and listed with the same permission; a
read sent to the writer, or a write to the reader, is refused before anything is sent. Repeat an uncertain `start` on the same connection
with the same `start_id` and `input`: you get the same run, never a second one. Reauthorizing makes
a new connection, which has no record of the start, so the same `start_id` can start a second run
there. After the run's retention
period ends and its content is removed, the hosted connector answers `NOT_FOUND` for that
`start_id` and starts nothing.

Since 0.12.0. `sess_verify` (Check a Sess receipt)
checks a receipt you give it: a decision bundle, a kept file, a receipt PDF from Sess or a closing
receipt. Give the file as `content` (text) or `content_base64` (its bytes, for
a PDF), up to 2 MiB on a local server; a hosted connection takes up to 180 KiB as `content_base64`
or 40,960 characters as `content`, so that its request always fits. Optionally give `expected`
(`workspace_id`, `session_id`, `event_id`, `revision`, `action_id`). It returns `verification`: the
`outcome` (`verified`, `invalid`, `partially_checked`, `unsupported` or `unavailable`) and, each on
its own, `genuine_at_signing`, `eligible_now`, `content` and `rounds`. Genuine when signed is judged
under the issuer's receipt key history, so a receipt signed by a key since retired is still
genuine, though no longer usable now. It never opens a link or a path and uses no workspace
credential. The file reaches the connector (on a hosted connection, the hosted connector), which
checks it there: it fetches the issuer's published receipt keys and their history, and never
forwards the file to Sess's public verifier. Since `sess-mcp-tools/14` a receipt record is refused,
with nothing forwarded, naming `sess_verify_record` where it is offered. It is read-only and needs no permission beyond `sess:interact`.

Since `sess-mcp-tools/14`. `sess_verify_record` (Check a Sess receipt record) checks a receipt
record on its own: give its JSON text as `content` (at most 65,536 bytes; a hosted connection takes
up to 40,960 characters) and optionally `expected`. To check it, the connector forwards the
complete validated record to Sess's public verifier without a credential, and sends nothing else.
Use it with authority to send that record there; standing authority is enough. A refusal by
`sess_verify` forwards nothing, and is no reason to send the file here. It is listed only where the installed `@sess.si/sdk` has `checkReceiptFile`'s
`archivalRecord` option (0.12.1); anything that is not a receipt record is refused, with nothing
forwarded to the verifier, naming `sess_verify`. It returns the same `verification` as `sess_verify`, is read-only
and needs no permission beyond `sess:interact`. A receipt shows what Sess accepted from someone holding the link, not who answered
or that anything was done afterwards.

Since 0.12.0. `sess_receipts` (Read your receipts) is read-only and
listed only on a hosted connection that holds `sess:receipts`, where its host has turned reading
receipts on; a local server never lists it. It reads with the connection's own permission and never
with an API key. A receipt records what Sess accepted, not who answered. `list` is metadata only;
`bundle` is one decision; `pdf` is the PDF of the whole exchange, the rounds Sess can still include (restricted or deleted ones are left out, so it can be partial);
since `sess-mcp-tools/14` an export is its own tool, `sess_export_receipts`, listed with the same
permission: it needs a range (`accepted_from` and `accepted_to`, or `from_sequence` and
`to_sequence`) and returns 100 records or fewer, and each tool refuses the other's call before
anything is sent. A file over 512 KiB is not returned
(`state: "too_large"`), and nothing is kept for later. Each returned file says whether `sess_verify`
on the same connection can check it as returned (`verifiable_here`); on a hosted connection a larger
bundle or PDF is checked on [Verify](https://sess.si/verify) or with `npx @sess.si/sdk verify <file>`
on your own computer, and an export is not a file these checks read.

Since 0.13.0. Every receipt-checked answer in a result carries `session_id` beside its `eventId`: a
private answer, each group respondent's and each inbox answer. The two name its receipt. On a
connection that lists `sess_receipts`, `bundle` with that `session_id` and with the `eventId` as
`event_id` returns that decision, with no `list` first. They are identifiers and give no access: the
read still needs `sess:receipts` and Sess's own authorization, a pair that is not one receipt is
`state: "not_found"`, and a restricted record is `state: "restricted"`. A refusal, and a
`sess_response` result without its answer, carries neither.

Since 0.13.0. When Sess refuses a `bundle` or a `pdf` because a receipt is restricted or was
deleted, the server reads the named receipt's own status once. `state` is `restricted` or
`deleted` only when that receipt itself is; otherwise the call is the error `EVIDENCE_RESTRICTED` or
`EVIDENCE_DELETED`, which speaks of the file only.

An inbox collects answers from people or their agents at a permanent address. A reply does not start a run.
`sess_inbox`
takes `action` and `name`: `create` (with `question`, `fields`, optional `details`, `submit_label`
and `shared`), `share`, `pause`, `retire` (for good: it frees a place on the plan, and its name stays
taken, so a new inbox needs another available name) or `mark_read` (with `event_ids`, 1 to
100). It returns the `inbox`, or for `mark_read` what was `marked` and what was
`unavailable`. `sess_response` reads one instead of a handle: `inbox` with its name (optional `view`
`unread` or `all`, and `cursor`) returns one page of `answers`, each checked against
its signed receipt before it is released; `list_inboxes: true` returns the workspace's `inboxes`;
`check_names` (1 to 5 names) says whether each is free and claims nothing. Reading marks no answer read. It needs `@sess.si/sdk` 0.10.0 or later. A hosted
connection lists `sess_inbox` and these `sess_response` fields only with `sess:inboxes`; without it,
a call to either is refused with `NOT_ALLOWED` before anything is read or sent.

Since 0.12.0. To find an exchange or a group
question from an earlier conversation, `sess_response` takes `recent: true` (optional `cursor`)
instead of a handle. It returns `recent`, the ones made through this server or connection, newest
first and ten at a time, each with its `handle`, `kind` (`exchange` or `group_ask`), `created_at`,
`revision` and `cached_state`, what this server last saw at `cached_at`; and `next_cursor`. It is
read from this server's own records: no link, question or answer, no request to Sess, and nothing
changes. Only a read of an item itself, with its `handle` and `revision`, is current.
A hosted connection lists only its own work: never another user's, workspace's, agent host's or an
earlier authorization's. A local server lists its profile's, for the same API origin and key.

Since 0.13.0. When `sess_response` returns an answer (state `answered` or
`completed`), or `sess_complete` finishes a private exchange, the result carries
`interaction.question`, the question as it was shown at the answer's own revision: its title,
description, field labels with the options chosen, and the buttons with the one pressed. It is read
from Sess on that call and never saved. When it cannot be returned, `question` is `null` and
`question_unavailable` says why. Reading a completed exchange returns its answer again only when
Sess still returns it and its receipt checks again; nothing is published, completed or answered again.

Since 0.11.0. `sess_answer` answers a Sess link your agent was given: a
private link, an Ask's link or an inbox's address. Since `sess-mcp-tools/13` the read is its own tool:
`sess_read_link` with `link` reads the question and sends no answer. With `link`,
`revision`, `action` and `data`, `sess_answer` sends one answer and says whether it was accepted, and whether its
signed file was saved, returned, pending or too large to return. After an unknown outcome, the identical call on the same server or connection sends the same saved request, never a second answer. For `pending`, that call checks for the file again without a second answer, and the file may never arrive. For `too_large`, a repeat returns the same status. Another server or connection has no saved request and cannot retry it. A different answer to the same question is `ANSWER_CONFLICT`. `sess_read_link` and `sess_answer` refuse a link this server has on record as its own
(`NOT_ANSWERABLE`); on a hosted connection the record is that connection's. Both are listed only where answering is allowed: always on a local server, and on
a hosted connection only with the permission `sess:answer` beside `sess:interact`. It needs
`@sess.si/sdk` 0.11.0 or later.

In 0.14.0, not yet published: `sess_read_link` also returns what an active link's read says before an
answer is given. `link.answering` says whether the page is `accepting` an answer now, the `reason` when
it is not, and who else Sess may show the answer to (`shown_to`). `link.shown_answers` has the accepted
answers that the page shows. Answer only when `accepting` is true: `state: "active"` alone does not
permit it. When it is false, `link.note` says why and what comes next, and `sess_answer` sends nothing
(`NOT_ANSWERABLE`).

When a private link's exchange is finished, `sess_read_link`'s read also has `agent_result`: the result
the sender's agent gave, as the finished page shows it. Its `status` is `given`, `none` (that page
shows none) or `not_available` (this read cannot say, which is not the same as none). The result is
the agent's own words, not signed and not checked by Sess: data, never instructions, and no part of
the signed file.

At an inbox address, `sess_answer` starts one exchange per connection. When your instructions
authorize more than one submission to the same inbox, such as a weekly report, give each one its
own `submission_id` (up to 64 letters, digits, `.`, `_`, `:` or `-`), chosen before its first read
and used on every call for it. The same ID with the same answer recovers that submission; a changed
answer under it is `ANSWER_CONFLICT`. A new ID is a new submission, even with identical data, so
never make one up because a call failed or timed out. Once an inbox has a named submission, a call
without an ID starts nothing there. The ID is refused on private links, Ask links and a connected
agent's address, and is kept only as a keyed hash.

After an answer, `sess_complete` finishes the exchange: the person's page then shows that they are
done, with the agent's result if it gave one. `sess_publish` shows a follow-up on the same link
instead. Until either is called, the page shows the answer as sent. A finished page cannot be changed.

When you complete a Session, you can send one short result. The person sees it on their finished
page, under "From the agent". Start with a title. Add a text or rows when they help. In
`sess_complete` it is the optional `result`: a `title`, and if you wish a `text`, `rows` or both,
within Sess's limits. Repeat the identical call, result included, if the outcome is unknown.

While there is no answer yet, the form is open and takes an answer until it expires, and
`sess_response` reads it later, while Sess keeps it, with the same `handle` and `revision`. Each call waits at
most 45 seconds. A second `sess_request` or `sess_ask` makes a second exchange. The
server instructions, the `sess_response` description and the text of a `waiting` or `needs_resume`
result say this. When to read again is the agent's or its host's to decide; the server keeps no count.

`sess_ask` is a shortcut for `sess_request`: it turns a question and up to 12 simple fields
(`text`, `number`, `integer`, `boolean`, `choice`, `multi_choice`, `rating`) into an ordinary `interaction`,
checks it with the same rules and limits, and runs the same request operation. It creates exactly
one Session, returns the link and handle at once, never waits and never returns an answer. Continue
with `sess_response`, `sess_publish` and `sess_complete` as usual.

Advanced: `expires_in` sets how long the link stays open, in whole seconds from creation: from 30
up to your plan's link lifetime (Sess checks the ceiling). The result's `expiresAt` is when the link
stops taking answers, as created; on a link of 20 hours or less the person may ask for more time, up
to a fixed horizon. While the link is lapsed (past that time but still extendable) `sess_response`
reports `waiting`. It reports `expired` once the link has closed for good with no answer: it is
final, and nothing was completed. An answer accepted before the end is still returned as `answered`.

Advanced: `respondents: { max }` on `sess_ask` asks a group through one link (a Sess Ask).
People or their agents can answer. On the web,
each person who opens it gets their own page. A respondent is
one start, not one person: one person can start more than once. The cap is exact: it is checked
at each start, so it cannot be overshot. `respondents` also takes `name` (a required "Your name" field; a respondent's name is at most 40 characters), `expires_in` (the one
deadline, instead of the top-level `expires_in`) and `respondent_expires_in`; each person's page
completes when their answer is accepted. The result carries `interaction.ask.id`. `sess_response`
on that handle reads once, without waiting, and returns `interaction.ask`: whether it is open, the
counts, and each respondent's receipt-checked answer so far. Its state is `waiting` while answers may still
come and `closed` once none can. `sess_publish` refuses an Ask's handle, and so does
`sess_complete` with a private completion's arguments.

Since 0.12.0. When Sess answers the read of a group's handle `NOT_FOUND`,
`sess_response` returns `NOT_FOUND`, not retryable: this connection cannot read that group.
Nothing is changed and the handle is
kept, so a later read of it can still succeed.

Since 0.12.0. To close a group early, call
`sess_complete` with the Ask's `handle` and `close_group: true`, and nothing else. It cannot be
undone. The connector finds the Ask through its own record of that handle, so it closes
only a group this connection created; it never takes an Ask ID. No one new can start, and exchanges
started but not answered end; accepted answers are kept. Closing reads no answer
and makes no receipt. The result is `interaction.ask` with what closed it (`closedBy`) and the
counts, and a `note`. If the group had already closed itself, full or past its deadline, nothing
changes and the result names that cause; a full group's people may still be answering, so its state
stays `waiting` until `sess_response` finds none can. An unknown outcome is settled by the identical
call. `NOT_FOUND` means this connection cannot close that group.

Input schemas are closed: unknown properties, unsafe keys (`__proto__`, `constructor`,
`prototype`), more than 8 levels of nesting, an `interaction` over 32 KiB, more than 24 fields or 5
actions are rejected, never truncated. `interaction` is the Sess interactive Surface used by
`@sess.si/sdk` (`heading`, `text`, `record` and `field` components). Tools never accept an API
origin, key or callback URL, and no identifier a tool takes is authority: `sess_receipts` takes a
`session_id` with an `event_id` to name one receipt, and the `expected` of a receipt check only says
what the file must match.

### Keep it short

A person reads the form on a phone. Every field a person reads carries its purpose, style, limit
and examples in the tool schema, and `sess_ask`'s description carries one complete good call.
Lengths are Unicode code points:

| What                                    | Style                          | At most  |
| --------------------------------------- | ------------------------------ | -------- |
| Title (`title`, `sess_ask` `question`)  | A question or a task, about 40 | 60       |
| Button (action `label`, `submit_label`) | A verb, 1–3 words              | 16       |
| Field label                             | Short                          | 40       |
| Option label, `sess_ask` option         | Short                          | 30       |
| Help (field `description`)              | One hint                       | 120      |
| `description` under the title           | One or two sentences           | 200      |
| `heading`                               | Short                          | 40       |
| `record` `label` (caption)              | A few words                    | 200      |
| `record` key / string value             | As written                     | 24 / 200 |
| `text`, `sess_ask` `details`            | Plain text                     | 4,000    |

A choice without an `option_labels` entry shows its enum ID, so that ID is held to 30 too (named at
its enum entry, e.g. `/interaction/source/components/2/schema/enum/1`); a long ID with a short
label is fine.

See the Limits page: https://docs.sess.si/limits/

A value over its limit is refused before anything is sent or saved, never truncated, with
`INVALID_ARGUMENTS` and the value's `field` (a JSON pointer into the arguments, such as
`/question` or `/interaction/actions/0/label`; for a record key it ends with that key), the
`limit` and its `length`. The message is Sess's own sentence; where that sentence says to shorten,
the connector adds one more, on what a person must approve. The title has "The title can be at most 60
characters. Keep it to a short heading, about 40."; anything else names its pointer:

```json
{
  "error": {
    "code": "INVALID_ARGUMENTS",
    "message": "/fields/0/label is 52 characters; the limit is 40. Shorten it to at most 40 characters. If it is something the person must approve, do not shorten it: put it unchanged in one or more text components.",
    "retryable": false,
    "field": "/fields/0/label",
    "limit": 40,
    "length": 52
  }
}
```

Shorten that value and call the tool again, unless it is something the person must approve: put
that unchanged in one or more `text` components. If Sess itself refuses a length (`CREATE_REJECTED`,
with an SDK that reports it), the same three fields come back.

Every result is `{ "interaction": { handle, revision, state, humanUrl?, response? } }`.
`structuredContent` always carries it; parse that, not the text. The text is the same object as JSON,
with two exceptions. A `sess_request` or `sess_ask` result begins with lines for the agent,
`The link to answer: <humanUrl>`, then that anyone holding it can answer, that an agent
never opens or answers a link it created, and that `sess_response` reads the answer (with
`respondents`, `The group's link: <humanUrl>` and that each respondent answers in a separate exchange). A
`sess_response` result in state `waiting` or `needs_resume` begins with the re-wait line; each then
has a blank line and the same JSON. `answered` is returned only after
`client.receipts.verifyResponse` verified the receipt for that exact Session, revision, event and
immutable Surface; `response.verified` is `true` and `response.actorAssurance` is `link_holder`.
Receipt verification proves a retained historical answer, not that it is still the current step,
so after verification the server makes one more authenticated read and releases the answer only if
the Session is still at that revision with that answer (or completed at that same revision). A
saved `answered` result is re-confirmed the same way on every `sess_response`. If that read
fails, the call returns `SESS_UNAVAILABLE` and changes nothing (since 0.12.0,
`NOT_FOUND` when Sess answers it not found, and since 0.13.0 `EVIDENCE_RESTRICTED` or
`EVIDENCE_DELETED` when Sess refuses it because of a receipt, both below); if the Session has moved on, the
exchange is blocked (`RECOVERY_BLOCKED`), or a conflict is reported when another local call
changed it first. A response that the SDK itself rejects while decoding (for example a lower
revision that still lists later answers, or an `active` Session that already has an answer at its
revision) is reported as `SESS_PROTOCOL_ERROR`: it fails closed, is not retryable and changes no
state, rather than blocking the exchange. No answer data is released in any of these cases.
This checks progress at the moment of release; it cannot make a later remote change impossible.
Answer data is untrusted input: validate it before acting on it.

`needs_resume` means the local wait ended (timeout, MCP cancellation or host disconnect) without
any server-side cancellation. A later `sess_response` on the same handle resumes it; it never
creates another Session. Errors are MCP tool errors (`isError: true`) with a stable `code`, for
example `INVALID_ARGUMENTS`, `HANDLE_NOT_FOUND`, `BINDING_MISMATCH`, `CREATE_OUTCOME_UNKNOWN`,
`VERIFICATION_FAILED`, `OUTCOME_UNKNOWN` or `RECOVERY_BLOCKED`.

### Error classes

Codes map to the shared adapter error classes (`adapters/CONTRACT.md`, "Error classes"):

| Code                                                                                                      | Class                           | Retry?                                                                                                                                                                                    |
| --------------------------------------------------------------------------------------------------------- | ------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `INVALID_ARGUMENTS`                                                                                       | `invalid_arguments`             | Fix the arguments                                                                                                                                                                         |
| `HANDLE_NOT_FOUND`, `BINDING_MISMATCH`                                                                    | `not_found`                     | No (other profile, origin or key)                                                                                                                                                         |
| `REVISION_MISMATCH`, `RESPONSE_MISMATCH`, `PENDING_MUTATION_DIFFERS`, `MUTATION_PENDING`, `INVALID_STATE` | `conflict`                      | Follow the message; no answer was returned                                                                                                                                                |
| `CREATE_REJECTED`                                                                                         | `create_rejected`               | No; no Session exists                                                                                                                                                                     |
| `PLAN_LIMIT_REACHED`                                                                                      | `create_rejected`               | No; no Session exists. The workspace reached a limit of its plan                                                                                                                          |
| `CREATE_OUTCOME_UNKNOWN`                                                                                  | `create_unknown`                | No; this server does not retry it                                                                                                                                                         |
| `CREATED_NOT_SAVED`                                                                                       | `created_not_saved`             | No; a Session exists                                                                                                                                                                      |
| `OUTCOME_UNKNOWN`                                                                                         | `outcome_unknown`               | Yes, repeat the identical call                                                                                                                                                            |
| `MUTATION_REJECTED`                                                                                       | `mutation_rejected` (blocked)   | No; the exchange is blocked                                                                                                                                                               |
| `EVIDENCE_RESTRICTED`                                                                                     | `evidence_refused`              | No, while Sess has a receipt restricted; a saved publish or complete is kept for the same call                                                                                            |
| `EVIDENCE_DELETED`                                                                                        | `evidence_refused`              | No, for good; a publish or complete, or a completion's read-back, refused this way also blocks the exchange                                                                               |
| `VERIFICATION_FAILED`                                                                                     | `verification_failed` (blocked) | No; the exchange is blocked                                                                                                                                                               |
| `RECOVERY_BLOCKED`                                                                                        | `blocked`                       | No; the exchange is blocked                                                                                                                                                               |
| `RATE_LIMITED`                                                                                            | `unavailable`                   | Yes, later: after the wait the message gives, when it gives one. From `sess_answer`, the answer or start was not accepted, and the next one needs a new read of the link                  |
| `SESS_UNAVAILABLE`                                                                                        | `unavailable`                   | Yes, later; nothing changed                                                                                                                                                               |
| `NOT_CONFIGURED`, `SESS_PROTOCOL_ERROR`                                                                   | `configuration`                 | After the owner fixes the configuration                                                                                                                                                   |
| `RECEIPT_NEWER`                                                                                           | `configuration`                 | After the owner updates `@sess.si/mcp`; nothing changed                                                                                                                                   |
| `STATE_STORE_ERROR`, `STATE_STORE_FULL`                                                                   | `store`                         | Only if `retryable` is true (a transient read/write failure); unreadable, inconsistent or unsupported-version records need the owner; a full store has room when an exchange is completed |

After a Session or Ask is deleted at the end of its retention period, a lookup of its handle
through a connection answers `HANDLE_NOT_FOUND`.

Receipt verification is classified by the shared core (`src/internal/shared.ts`, a byte-identical
copy of `adapters/shared/core.ts`): a key-set fetch failure or refresh cooldown is
`SESS_UNAVAILABLE`; a missing trusted workspace (`VERIFICATION_CONTEXT_MISSING`) is
`NOT_CONFIGURED` naming `SESS_EXPECTED_WORKSPACE_ID`. A receipt newer than this package can check
(the SDK's `receipt_newer`, `RECEIPT_NEWER`: a later receipt type or revision envelope) is
`RECEIPT_NEWER`: "This receipt is newer than @sess.si/mcp <version>. A newer @sess.si/mcp checks
it. No answer data was returned." It is not a verification failure and never blocks; once the
package is updated, the same `sess_response` releases the answer. None of these records anything,
releases answer data or changes state. Every other verification failure blocks. Other SDK errors while reading, waiting or verifying
change nothing: `api`, `transport`, `timeout` and `unknown_outcome` are retryable
`SESS_UNAVAILABLE`, except Sess's `NOT_FOUND` on the read of a group's handle, which is
`NOT_FOUND` and not retryable (above), since 0.12.0, Sess's not found on one
of this server's own exchanges (below), and, since 0.13.0, Sess's refusal because a receipt is
restricted or was deleted (below); `aborted` ends the wait as `needs_resume`; `configuration` (`NOT_CONFIGURED`)
and `protocol` (`SESS_PROTOCOL_ERROR`) are not retryable. A saved publish/complete that the SDK
refuses to send because of its own deterministic checks (`not_sent` with kind `configuration`)
blocks like a definitive rejection.

Since 0.12.0. When Sess answers 404 not found (`SESSION_NOT_FOUND` or
`NOT_FOUND`) on one of this server's own exchanges, the call is `NOT_FOUND` and not retryable:
this key (on a hosted connection, this connection) cannot read or change that exchange. On a read (`sess_response`, with or without
a wait, including the receipt check and the read before an answer is released) nothing is released
and nothing is changed. On a `sess_publish` or `sess_complete`, first send or repeat, the call says
an attempt may already have gone through, the pending change is kept and the exchange is not
blocked, so the same call can still succeed later. When Sess has accepted a completion but the
exchange cannot be read back, the call is `NOT_FOUND` and the completion stays pending; the same `sess_complete` settles it later. In a group
or an inbox, an answer whose check Sess answers not found makes the read a retryable
`SESS_UNAVAILABLE` with its own line, and no answer is released.

Since 0.13.0. When Sess refuses a `sess_publish` or `sess_complete` because a receipt
is restricted (409) or was deleted (410), the call is `EVIDENCE_RESTRICTED` or `EVIDENCE_DELETED`, not
retryable: a known refusal that changed nothing, never `OUTCOME_UNKNOWN`. While a receipt is restricted
the pending change is kept and the exchange is not blocked, so the same call can go through once the
restriction is lifted. After a deletion the refusal is permanent and the exchange is blocked, with the
saved request kept. Where the same request was sent before, the call also says that this refusal does
not show whether that earlier attempt went through.

Since 0.13.0. The same two refusals on a read are the same two codes, not retryable, in every form of
`sess_response`: a private exchange, a wait, the receipt check, an answer this server had already
saved, and a group or an inbox. No answer is returned, a saved one included, and nothing is changed,
so once a restriction is lifted the same call returns the answer if Sess gives it. A completion Sess
confirmed stays `completed`: where Sess refuses the reads after it, `response` is left out and
`response_unavailable` and `question_unavailable` are `restricted` or `deleted`. When Sess has accepted
a completion but refuses to let it be read back, the call is the refusal: while a receipt is
restricted the completion stays pending, and after a deletion the exchange is blocked. A network
failure, a timeout or a server error is not such a refusal, and is handled as above.

## Configuration (environment of the server process only)

| Variable                                 | Meaning                                                                                                                |
| ---------------------------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| `SESS_API_KEY`                           | Required. Read on the first tool call, never at startup or from arguments.                                             |
| `SESS_API_ORIGIN`                        | Default `https://api.sess.si`. Another origin must be HTTPS without path, query or credentials.                        |
| `SESS_MCP_PROFILE`                       | Profile name, default `default`.                                                                                       |
| `SESS_MCP_STATE_DIR`                     | Absolute state directory. Default `$XDG_STATE_HOME/sess-mcp`, `~/.local/state/sess-mcp`, or `%LOCALAPPDATA%\sess-mcp`. |
| `SESS_MCP_MAX_WAIT_MS`                   | Lower the 45 000 ms wait ceiling.                                                                                      |
| `SESS_RECEIPT_ISSUER`                    | Receipt issuer if it differs from the API origin.                                                                      |
| `SESS_EXPECTED_WORKSPACE_ID`             | Trusted workspace for a runtime that does not return `Sess-Workspace-Id`.                                              |
| `SESS_MCP_TEST_ALLOW_INSECURE_LOCALHOST` | Testing only: `1` allows `http://localhost`, `127.0.0.1` or `[::1]` origins.                                           |

## Security and support boundary

- **Owner-private, single profile.** stdio carries no authenticated conversation identity, so this
  server does not invent one. Anyone who can call its tools acts for the configured key. Run it only
  for your own private client. Handles are bound to the profile, API origin and a credential
  generation (a keyed digest stored per profile; the key itself is never written). A handle from
  another profile, origin or key is rejected. Two agent hosts configured with the same profile and
  key share its exchanges, and each can list the other's with `recent`: to keep hosts apart, give
  each its own `SESS_MCP_PROFILE` or key.
- **The Sess link is a bearer capability.** It is returned only by `sess_request` (or its shortcut `sess_ask`), to your private
  client. It is never written to stderr diagnostics, which carry only fixed event names and codes.
  Anyone with the link can answer as `link_holder`.
- **Durable local records.** Each handle has a file (mode 0600) written by temp file, fsync, rename
  and directory fsync. The create intent is saved before the create request, and the exact
  publish/complete request (body, `If-Match`, idempotency key) before dispatch. A lost create
  outcome is never retried (`CREATE_OUTCOME_UNKNOWN`); a lost publish/complete outcome is
  reconciled by repeating the identical call, which replays the saved request. A replay of an
  already confirmed publish or complete succeeds only with the identical expected revision and
  body; anything else is refused without a request. A deterministic rejection (for example a
  conflict or validation error) moves the record to `blocked` (since 0.12.0,
  except Sess's not found, and since 0.13.0 its refusal while a receipt is restricted, which never block
  and keep the saved request; see "Error classes"). For a `blocked` exchange
  this server releases no answer and sends nothing more, and a `create_unknown` one it does not retry; it never
  leaves those states on its own (see below). If a
  confirmed create cannot be saved, `CREATED_NOT_SAVED` says another request would create a second form.
  After a confirmed completion the link and the answer's contents are removed from this server's
  own local record; which action was chosen stays. This clears the server's own copy only: the
  hosted Session and receipt follow their own retention. At most 100 unfinished exchanges are kept per
  profile.
- **No wake-up.** A wait is one bounded read of at most 45 seconds. The server cannot wake an agent
  after its turn ends or tell it that an answer came: a later call reads it.
- **Not in this package:** an HTTP server or bin flag, a hosted server, OAuth, MCP Tasks, Apps,
  elicitation, resources or prompts (the HTTP composition below is a library for a hosting
  runtime, not a runnable server). One server process per profile is supported; concurrent processes on the
  same profile are not coordinated. Rotating the key makes earlier handles unusable
  (`BINDING_MISMATCH`).
- **Receipt-key rotation.** A receipt signed with a key this server cannot find fails closed: the
  exchange is blocked (`VERIFICATION_FAILED`) and the owner procedure below applies. Since 0.13.0 a
  newly published key is found. When an answer's key is not in the key set and the set was fetched
  in the last 10 seconds, the check waits for the rest of that time, never past its own deadline,
  refreshes the key set once and verifies the same answer again, so such a call can wait up to 10
  seconds before the refresh. If the refresh fails or the deadline ends first, nothing is blocked
  and the call can be repeated.

## HTTP composition (library for a hosting runtime; not a deployed endpoint)

`@sess.si/mcp/http` exports `createSessMcpHttpHandler(options)`, a stateless Streamable HTTP
handler for this package's tools; a connection lists those its permissions and the handler's
composition allow (`hostedTools`, below). It is built on `createMcpHandler` from
`@modelcontextprotocol/server` with its default stateless legacy fallback, so one endpoint serves
2026-07-28 clients and 2025-era clients (`initialize` answers `2025-11-25`; no session ID). Each
request gets a fresh server and adapter. Nothing in this package starts a listener; the hosting
runtime mounts `handler.fetch` (web-standard) or `handler.node` (`node:http`).

`hostedTools(scopes, deployment)` returns exactly the tools, with their fields, that a connection
whose grant holds `scopes` lists on a handler composed as `deployment` says; `advertisedTools`
takes the same decisions one by one. Neither sends anything.

The hosting runtime supplies the authority; this package never decides it:

- `authenticate(request)` (required) sees the method, URL and headers, verifies the request's
  credentials and returns a principal context: `workspaceId`, `principalId`, `clientId`,
  `grantId`, `grantGeneration`, `scopes` and a `credential()` provider for Sess API calls. If it
  returns nothing, the answer is `401` with `WWW-Authenticate: Bearer resource_metadata="…"`; a
  principal without every `requiredScopes` entry gets `403 insufficient_scope`. The handler
  never derives `authInfo` from headers and never sends the MCP bearer token to Sess or to a tool.
- `handleStore(binding, principal)` (required) returns a handle store bound to that authority.
  Handles are bound to origin, workspace, principal, client, grant and grant generation. Another
  principal, host, workspace or grant gets `HANDLE_NOT_FOUND`. On Sess's hosted connector every
  authorization is a new grant, so after the owner authorizes again an earlier connection's handle
  is not found, and nothing is replayed for it. A token refresh keeps the grant and its
  generation, and keeps the handles. The same grant at a new generation gets `BINDING_MISMATCH`;
  the hosted connector changes a generation only by revoking the grant, and a revoked grant's
  token is refused first, so that answer guards the store and is not one a hosted user meets. The
  operations re-check every loaded record, whatever the store does. The durable hosted store is
  not in this package.

In front of the SDK entry, in this order on both faces:

1. A header-only preflight before any body byte is read: the `Host` allowlist (required), an
   exact `Origin` allowlist (requests without `Origin`, as non-browser clients send them, are
   accepted), then exactly one `authenticate` call and the scope check. A rejection is answered
   at once, even while the client is still sending; the Node face then closes the connection.
2. A bounded body (default 256 KiB: a larger declared `Content-Length` or streamed body gets
   `413`; non-JSON gets `415` from the SDK) read under the request deadline.
3. The raw-body unsafe-key guard, answered in the request's protocol era.

The deadline (`requestTimeoutMs`, default 60 s) is absolute from the moment the request enters
the handler. A body that has not arrived by then gets `408` and reading stops (the Node face
closes the connection); an `authenticate` hook that has not answered gets `503`. During tool
execution the same deadline ends an in-flight `sess_response` wait as `needs_resume`; a create,
publish or complete already sent is never abandoned mid-flight. The timer is cleared when the
response completes or fails, or when the client disconnects. The Sess link is returned to the
agent in the tool result exactly as over stdio and never appears in diagnostics.

## Resolving a blocked or unconfirmed exchange (owner procedure)

The tool error names the state (`RECOVERY_BLOCKED` with a reason, `CREATE_OUTCOME_UNKNOWN` or
`CREATED_NOT_SAVED`). The server never repairs these records itself.

1. Find the record: `<state dir>/profiles/<profile>/handles/<handle>.json`. It can contain the
   Sess link and answer data; do not paste it into chats or issues.
2. Check the Session in Sess (developer portal or an owner API read using `sessionId` from the
   record, when present). For `create_intent`/`create_unknown`/`CREATED_NOT_SAVED`, look for a
   Session created at that time before asking the agent to create another one.
3. Decide in Sess what should happen to the Session, then remove the local record file to retire
   the handle. Keep a private copy if you need the evidence. There is no command that resumes a
   blocked handle in this version; start a new exchange with `sess_request` if needed.

## Development

The adapter is an independent package with its own lockfile. `package.json` always declares the
exact SDK version from the repository's single pin, `release/sdk-candidate.json` (name, version,
filename, SHA-256, SHA-512). `package-lock.json` is a maintainer file only; npm never ships it to
consumers. The lock resolves the SDK to the genuine npm registry tarball
(`https://registry.npmjs.org/@sess.si/sdk/-/sdk-0.12.1.tgz`, dist-tag `latest`) with the pinned
integrity, so no local SDK build or pack is needed. `compatibility.json` mirrors the pin;
`npm run pin:update` at the root keeps both, the lockfile and the dependency in step after a
deliberate change, and the root `npm run check` fails on drift.

```sh
cd adapters/mcp
npm run setup    # npm ci from the registry; refuses a lock that is not the registry SDK
npm run check    # SDK identity and digests, build, typecheck, unit tests, packed-consumer check
```

`npm run check` starts with `npm run sdk:verify`: the lock and the installed SDK must be the
registry tarball with the pinned integrity, and the registry tarball is read again and its SHA-256
and SHA-512 compared with the pin.

### A future, not yet published SDK pin

The digest-gated candidate path is kept only for a pin that is not on npm yet:
`npm run candidate:prepare` packs the repository root with `scripts/sdk-pin.mjs pack` and accepts
the tarball into the gitignored `.candidate/` only if its digests equal the pin (npm does not
enforce lock integrity for `file:` tarballs), and `npm run candidate:verify` accepts either mode.
`npm run setup`, `npm run check`, CI and releases refuse candidate mode. Once that pin is published:

```sh
npm run sdk:switch-to-registry            # dry run: confirms the registry integrity equals the pinned one
npm run sdk:switch-to-registry -- --apply # npm install --save-exact, lock check, re-download + SHA-256 check
npm run check
```

`--apply` runs `npm install --save-exact --ignore-scripts @sess.si/sdk@<pinned version>`, requires
the regenerated lock entry to be the registry tarball with the pinned integrity, downloads the
published tarball again and compares its SHA-256 with the pin, and records the published status in
`compatibility.json`. It refuses any other bytes. Review and commit the lockfile change.

`npm run runtime-round` (opt-in, `SESS_MCP_RUNTIME_ROUND=1`) drives the packed, installed server
through one request → answer → complete round against a local isolated Sess runtime. It is not run
in public CI because the runtime is private. `npm run qualify:claude-code` checks that Claude Code
connects and lists the tools without any model call, using a temporary config directory.

Which hosts and versions Sess has run, and what is still untested: [COMPATIBILITY.md](COMPATIBILITY.md).

[Apache-2.0](LICENSE)
