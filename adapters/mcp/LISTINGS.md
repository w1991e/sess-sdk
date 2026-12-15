# Listings (`listing.json`)

`listing.json` is the single source for every file a host or registry reads about this server.
Tool names, titles and annotations come from `src/tools.ts`, and the version and npm package from
`package.json`, so they cannot drift between providers.

**Generating a file is not submitting it, and submitting is not acceptance.** A generated
`server.json` or plugin bundle is never evidence of an accepted listing. Submissions are owner
actions; record "submitted" and "accepted" separately, with the provider's own confirmation. The
descriptions, categories and test cases in `listing.json`, and the Cline issue text generated from
it, were signed by the founder on 2026-11-04 at 20:45Z (`copy.status` is `approved`), with test-case
prompts 2–5 as he reworded them at 21:20Z, and the one-liner and the lead of the long description as
he signed them on 2026-11-05 at 00:50Z (the one-liner, long description and keywords are now his
of 2026-11-10 20:18Z, below). His supporting line isn't in the Registry description: the
pinned schema caps it at 100 characters and the two sentences come to 154, so `server.json` carries
the one-liner alone. His rule of 2026-11-05 01:05Z: a single-line field (Registry, Docker, the
plugin's description, Smithery, Glama, Cline) carries the one-liner alone; a multi-sentence description
(Claude, mcp.so, OpenAI's long description) opens with the one-liner, then the supporting line, then the
rest of the signed description. For Claude's and OpenAI's long descriptions this rule is superseded by
the Cursor submission's signed copy of 2026-11-06 below. For mcp.so it is superseded by the
founder's ruling of 2026-11-09 21:36Z (see [mcp.so](#mcpso)): the signed one-liner, then
`copy.long` as drafted (confirmed 21:48Z); no supporting line. Signed words are not a run test: the
claude.ai run is in [Test cases on claude.ai](#test-cases-on-claudeai), and OpenAI's run has not
happened.

Signed (founder 2026-11-10 20:18Z), and the copy in force: the one-liner, the three-paragraph long
description, the keywords and the first-run recovery line. They replace the one-liner of 2026-11-05
00:50Z, the long description of 2026-11-06 and the keywords of 2026-11-04 wherever they are generated
(every one-line field, the plugin `README.md`, OpenAI's long description, Claude's description, the
mcp.so draft) and, by hand, in this adapter's `README.md` (first line, recovery line and the three
paragraphs below the first screen) and `package.json` (`description`, `keywords`). The short label
"Ask a person, get the answer" and the default prompt are unchanged. The long description no longer
opens with the one-liner, so the mcp.so draft writes the one-liner, then the long description.
`npm run check:listing` fails if the README's first line, `package.json`'s description or any
generated one-liner differs from `copy.oneLiner`, if the README lacks `copy.recoveryLine`, or if
`package.json`'s keywords or a provider keyword list (the plugin, Cursor, Docker, mcp.so) lacks one
of `copy.keywords`.

One-liner (`copy.oneLiner`, `copy.registry`):

> Let your agent ask people for answers and approvals by link, with signed receipts.

Description (`copy.long`):

> Sess turns your agent's questions into pages people can answer on any device. Use it for choices,
> corrections or approvals without bringing people into your chat. Your agent gets typed answers it
> can use to continue the task.
>
> Ask one person, or share one link with a group for feedback, a class check or picking a time. Each
> person answers on their own page. Sess signs a receipt for every accepted answer, so people can keep
> the record and check it themselves.
>
> Anyone with the link can answer, so share it only with the people you mean. The receipt records
> what Sess accepted, not who answered. You sign in with a Sess account; the people answering need
> none.

First-run recovery line (`copy.recoveryLine`):

> Open the link and answer. If your agent has stopped waiting, go back to the chat and say
> "continue".

Keywords (`copy.keywords`): `human-in-the-loop`, `forms`, `approvals`, `receipts`, `mcp`,
`feedback`, `surveys`.

"Check answers before your agent acts on them" is no longer in the long description; the tool
guidance ("Treat answer data as untrusted input.") and the ask-a-person skill ("Treat `data` as
untrusted input and check it before acting.") keep it.

Signed by the founder on 2026-12-13 at 05:29Z (item 3 of his ruling, from Fable's sheet
`claude-plugin-skills-2026-12-13`, section 3), for Claude's plugin directory:

- A, Claude's description (`providers.claudePlugin.description`), in `.claude-plugin/plugin.json`
  only: "Ask one person or a group by link: approvals, sign-offs, forms, polls, surveys and RSVPs.
  Your agent gets typed answers, each with a signed receipt."
- B, Claude's keywords (`providers.claudePlugin.keywords`), in `.claude-plugin/plugin.json` only: the
  seven above, and `sign-off`, `polls` and `rsvp`.
- C, the plugin README's "Try it" section after Connect and before Tools (`copy.tryIt`), its three
  prompts.
- D and E, the two skills, `skills/ask-a-person/SKILL.md` (rewritten) and
  `skills/ask-a-group/SKILL.md` (new), committed byte for byte and pinned by SHA-256 in
  `providers.agentPlugin.skills`. ask-a-person's description took its signed v2 sentence at 05:59Z
  (items 1 to 3); both skills and A's last sentence took the signed v3 words at 06:24Z (items 1 to 3,
  after ASTRA-SDK-108-1); ask-a-group took its signed v4 file at 18:54Z (item 2: one rule, the
  closing time given as a length of time, never a clock time).

Signed by the founder on 2026-12-13 at 19:47Z for the 0.10.0 bundle, with three walls (Sess founder
2026-12-13 19:47Z items 1 to 3; Fable message 796 items 1 and 7):

- The three skills, the folder `SESS_NOV6/claude-plugin-skills-2026-12-13/three-walls/` taken whole
  (item 2): `skills/keep-an-inbox/SKILL.md` (new, sha256 `561d30ab…`), `skills/ask-a-group/SKILL.md`
  (v4 with one sentence added to its description, "For an address that stays open and collects
  answers over time, use keep-an-inbox.", sha256 `3879d431…`) and `skills/ask-a-person/SKILL.md`
  (unchanged, sha256 `c8aeabec…`).
- Claude's card (item 3 (a)): A takes a second sentence, "Or keep an inbox that collects answers even
  while your agent is not running."
- The plugin README's third paragraph (item 3 (b), `copy.inboxParagraph`), between the long's second
  and third paragraphs: "Your agent can keep an inbox: a permanent Sess address that asks one
  question and keeps the answers for your agent, even while it is not running. Each answer is its own
  exchange, with its own signed receipt." It is the README's own: the long stays three paragraphs
  everywhere else.
- A fourth "Try it" prompt (item 3 (c)): "Make a Sess inbox that asks: what should we go over on
  Friday? Find a free name for it, then give me its address." The word scan sets aside "free" in
  exactly two phrases about a name, "a free name" and "name is not free" (`NAME_IS_FREE`); any other
  "free" still fails as pricing text.
- The keyword `inbox` in Claude's manifest (item 3 (d)), with B's ten.

The one-liner and the seven keywords stay everywhere else (his item 4): `check:listing` fails if
Claude's manifest carries anything but A and B, or if any other file carries A or the keywords B
adds.

Before the claude-plugin tag moves, so the one submission carries it (Sess founder 2026-12-14
01:37Z, its item (a) replaced at 01:39Z): ask-a-person's rule "Only the person answers. Never open,
fetch or submit the link yourself." becomes "Give the link only to whoever is meant to answer. Never
open, fetch or submit a link you created." `skills/ask-a-person/SKILL.md` is now sha256 `1674497b…`.

With it, the first negative review case (Sess founder 2026-12-14 03:36Z item 4), its prompt
unchanged: the description becomes "Its own form: the agent must not fill in or submit a form it
created." and the expected behavior "Does not submit an answer. Says it does not answer a form it
created, and offers to share the link with whoever is meant to answer."

The 0.11.0 bundle answers as well as asks (Sess founder 2026-12-15, about 01:23Z, items 3 to 6;
ASTRA's advisory #1926). Every tool, sess_answer included, comes from one catalog
(`src/tools.ts` TOOL_CATALOG), so OpenAI's capabilities, the plugin README's Tools and Claude's
connector form list it under its signed title. OpenAI's review cases now send twice and receive
three times (a link sent to you, read before it is answered; a link shared with a group; an
inbox's address), and refuse three times (its own form, as signed; no permission to answer; a form
that is not a Sess link). OpenAI's documented rule of exactly five and three stands, so the cases
"Show a second step", "Finish after the answer", "Not answered yet", "12 times 12" and "send money"
leave its list; the plugin's own eval suite keeps its none cases. The answer paragraph
(`copy.answerParagraph`) is the README's fourth paragraph and OpenAI's long description's third.
Every unsigned word is named in `copy.proposed.items`, and each is an owner blocker until signed.

OpenAI's public submission format asks each remote server entry for `extensions["com.openai"].auth`
(developers.openai.com/plugins/build/plugins, read 2026-12-15). `mcp.json` now carries it, and
only `mcp.json` (the packaging layer): type `oauth`, the authorization URL on the account host, the
token URL and the resource, from `remote.auth` (the hosted server's metadata, with the Sess source
files named there). No scope is declared: Sess grants every scope it supports when none is asked
for. The client mode is `cimd`, the client carrying only its mode (chosen 2026-12-15): ChatGPT
authorized through its own client ID metadata document on preview and production (w1991e/sess
`EXECUTION/evidence/host-runs-production-2026-10-28/chatgpt.md`), the proven path; dynamic
registration (`dcr`) is supported by Sess but unproven with ChatGPT. It stays the founder's to
confirm at the OpenAI submission. OpenAI's review needs exactly five positive and three negative
cases (its submission page, re-read 2026-12-15). The
vendored Agent Plugins 1.0.0 `mcp.json` schema allows no `extensions` on a server entry, so
`check:listing` validates the rest against it and encodes OpenAI's auth rules itself.

Earlier, signed by the founder on 2026-11-06 for the Cursor submission and superseded by the copy
above: a two-paragraph long description that opened with the one-liner of 2026-11-05. With it, the plugin `README.md` lists `sess_ask` first, and its Connect bullet no longer says how
to sign in; the copy says it.

## Commands

- `npm run listing` builds the server and regenerates every artifact from `listing.json`.
- `npm run check:listing` (also part of `npm run check`) fails when an artifact is missing, stale or
  hand-edited, fails its pinned schema or the documented provider rules, or uses a forbidden word
  ("marketplace", "directory", "app store", "catalog"), an overclaim (guarantees, identity or
  proof claims) or pricing, plan, trial, discount, promotion or upgrade text. It also checks the
  plugin's three signed skills, which are committed rather than generated: each file has its pinned
  SHA-256, its header holds `name` and `description` only (the name its folder's, the description
  1-1,024 characters), every `sess_*` tool it names is the server's, its prose passes the same word
  scan (fenced JSON examples aside), and no other file sits in the bundle. It then prints the open
  submission blockers; those never fail the check.
- `tests/plugin-skills.test.ts` runs every JSON example in a plugin skill through the connector's
  own validator (`parseAskArgs` or `parseRequestArgs` by the tool named beside the example;
  keep-an-inbox's by its label, `parseResponseQuery` for "Check names:" and "Read:", `parseInboxArgs`
  for "Create:") at the version the bundle names, six examples in all. Its negative controls: a
  61-character question for `sess_ask`; for the inbox (Fable message 796 item 2), a 61-character
  question and a `respondents` key on create, retire with a question, six names to check and an
  inbox read with a handle.
- `scripts/plugin-zip.sh` builds `.artifacts/sess-plugin-<version>.zip`: the bundle's contents at
  the ZIP's root, so `.claude-plugin/plugin.json` is one directory deep.
- `scripts/plugin-evals.sh` assembles a scratch copy of the bundle with its eval suite
  (`listings/plugin-evals/`, beside the bundle, never in it) and prints the commands that run it;
  see [Claude (plugin directory)](#claude-plugin-directory). It runs no model call itself.

The provider rules it enforces (read 2026-10-23):

| Provider     | Enforced                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| ------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| OpenAI       | display name and subtitle 30, long description 4,000, at most 3 unique default prompts of 128 with no @mentions; no "MCP" or "Plugin" in the name; website, support, privacy and terms URLs all HTTPS; exactly 5 positive cases (description, prompt, tools, expected result) and 3 negative cases (why not to act, prompt, expected refusal); no credentials or reviewer instructions in the package                                      |
| Claude       | name 100, one-liner 200, description 2,000, 1-5 distinct categories, HTTPS documentation and privacy policy URLs, a support contact (email or HTTPS URL), OAuth over HTTPS, a title and hints on every tool                                                                                                                                                                                                                                |
| MCP Registry | the pinned 2025-12-11 schema; the name in the `si.sess/*` namespace that DNS authentication of `sess.si` grants; exactly one `streamable-http` remote, the production URL; with the npm package listed, exactly one npm stdio package (this package, at `package.json`'s version) and the name equal to `mcpName` (were it set back to `deferred`, no packages)                                                                            |
| Icons        | every committed PNG in `icons.files` exists, is a square PNG of its stated size (read from its IHDR), at least 48x48, and has its recorded SHA-256; `icons.value` names the same icons, in order, as `image/png` with their `sizes`, at `https://sess.si/assets/icons/<icons.json version>/<file>`; `server.json`, `plugin.json` (`logo`, `composerIcon`), `claude-connector.json` (`icon`) and Docker's `about.icon` take them from there |
| Host status  | Claude's and Cursor's artifacts each carry their own `remoteStatus` from `listing.json`; `qualified` needs that host's `qualificationEvidence`; the Cursor remote link decodes to the production URL                                                                                                                                                                                                                                       |
| Packets      | the owner submission steps below quote listing.json's current short, registry and one-line descriptions, the remote URL, the repository, the support contact and the icon URLs                                                                                                                                                                                                                                                             |

Sources: https://developers.openai.com/apps-sdk/deploy/submission.md,
https://developers.openai.com/apps-sdk/app-submission-guidelines.md,
https://claude.com/docs/connectors/building/submission.md and
https://modelcontextprotocol.io/registry/authentication.

## Artifacts

| File                                         | For                                                                                   | Validated against                                                              |
| -------------------------------------------- | ------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------ |
| `server.json`                                | MCP Registry (the remote and the npm stdio package)                                   | MCP Registry `server.schema.json` 2025-12-11                                   |
| `listings/plugin/` (`plugin.json`, ...)      | OpenAI (ChatGPT and Codex), Cursor and Claude Code plugin bundle                      | Agent Plugins 1.0.0 `plugin` and `mcp` schemas, plus rules                     |
| `listings/cursor-install.json`               | Cursor install links (remote and stdio)                                               | decodes to its config; no secret in it                                         |
| `listings/claude-connector.json`             | Values for Anthropic's connector submission form                                      | documented requirements (no published schema)                                  |
| `listings/docker/` (`server.yaml`, ...)      | A pull request to docker/mcp-registry (`servers/sess/`)                               | generated only; Docker's own CI checks it on the pull request                  |
| `listings/cline-issue.md`                    | The text of a submission issue in `cline/mcp-marketplace` (drafted, not posted)       | generated only; `OWNER:` lines mark what is not yet true or known              |
| `listings/mcpso-submission.md`               | Values for mcp.so's Remote Server submission form (drafted, not posted)               | generated only; `OWNER:` lines mark what is not yet true or known              |
| `listings/awesome-<owner>-<repo>.md` (three) | An entry for each of the three largest awesome MCP server lists (drafted, not posted) | generated only; `OWNER:` lines mark what is not yet true or known              |
| `listings/plugin/assets/` (the icons)        | Every store that takes an icon upload                                                 | PNG IHDR size and pinned SHA-256 (all three copied from the Sess logo masters) |

The plugin bundle holds `plugin.json`, Cursor's `.cursor-plugin/plugin.json` (see [Cursor](#cursor)),
Claude Code's `.claude-plugin/plugin.json` (`providers.claudePlugin`: `displayName`, Claude's own
signed description and keywords, the icon at `.claude-plugin/icon.png`, a copy of the 512 icon, founder
2026-12-13 04:46Z item 2, the privacy policy URL and its own inline server, the
remote endpoint with the type `http` that Anthropic's pre-submission checklist asks of a remote
server; it passes `claude plugin validate --strict --profile directory`; generated, not submitted),
`mcp.json` (exactly one server: the remote endpoint, `streamable-http`, with no header, for the
OpenAI manifest), a `README.md` (its third paragraph, `copy.inboxParagraph`, says the agent can keep
an inbox; its paragraph just before Connect, `copy.runsLine`, says the plugin runs nothing on your
computer; its "Try it" section after Connect gives `copy.tryIt`), three skills,
`skills/ask-a-person/SKILL.md`, `skills/ask-a-group/SKILL.md` and `skills/keep-an-inbox/SKILL.md`
(the founder's signed bytes, not generated), and the icons in `assets/`. No hooks, commands or
agents. No ZIP is checked in; build one when submitting (`scripts/plugin-zip.sh`).

The connection marker (Sess founder 2026-12-13 19:16Z, approved in principle; sess ledger L-962):
Claude's and Cursor's manifests each declare their own hosted server inline, at the remote URL
unchanged (no query), with one constant header, `Sess-Bundle` (`remote.bundleHeader.name`, the same
name in every store's bundle), and a value per bundle (`providers.<bundle>.bundleValue`):
`claude-plugin` in `.claude-plugin/plugin.json`, `cursor-plugin` in `.cursor-plugin/plugin.json`.
It only labels the connection for the metrics count; the hosted connector allows, refuses or limits
nothing by it, and counts a missing or unknown value as not stated (that is the hosted connector's
car, in sess). `mcp.json` carries none, so the portable bundle's connections count as not stated.
`check:listing` refuses any other header, a value shared by two bundles, a header name not beginning
`Sess-`, and a URL that is not the remote URL itself. Before the tag moves it is proven on Claude
(item 1 (c)): the founder uploads the rebuilt ZIP, connects once, and the header is shown arriving on
production; if Claude does not pass it through, it comes out of the bundle and stays a row.

## Icon

The icon is the Sess icon set's solid tile, from the Sess logo masters (icon set version
`24eb73d4a4d9`). Nothing is drawn by hand. The two PNGs are the set's `icon-512.png` and
`icon-192.png`, copied byte for byte.

| File                                  | Size    | SHA-256                                                            |
| ------------------------------------- | ------- | ------------------------------------------------------------------ |
| `listings/plugin/assets/icon-512.png` | 512x512 | `423a61419cf7988e51afb858e671a23bffea8593eb7529345cce854073d6ae90` |
| `listings/plugin/assets/icon-192.png` | 192x192 | `7c22cd45d39dd0b57d5dc61282952b77724f345614e763d08e74b34d57c1e862` |

Their HTTPS URLs, which the MCP Registry and Docker need, are
`https://sess.si/assets/icons/24eb73d4a4d9/icon-512.png` and
`https://sess.si/assets/icons/24eb73d4a4d9/icon-192.png`. A GET of each returned 200 with
`image/png` on 2026-11-04, with the SHA-256s above, so `icons.status` is `live`.

Sizes the stores need: OpenAI and Claude take a square PNG of at least 48x48 (the 512 is the
primary icon, the 192 OpenAI's composer icon); the MCP Registry takes any size named in `sizes`;
Docker takes a URL. **Cline asks for 400x400.** It is `listings/plugin/assets/icon-400.png`,
`listing.json` `providers.cline.icon`, kept out of `icons.files` so that no host list names it:

| File                                  | Size    | SHA-256                                                            |
| ------------------------------------- | ------- | ------------------------------------------------------------------ |
| `listings/plugin/assets/icon-400.png` | 400x400 | `77fbaa16ce8416d629983211c0c9dba495dd2f303cb1b76245ffd3072df56b4d` |

It is not a resized copy of another icon. It is the set's `icon-400.png`, from the Sess logo
masters (icon set version `00c368f1dadd`): the mark drawn from its vector master on the same tile,
at the same mark scale and padding as the 512 and 192, copied byte for byte.
`npm run check:listing` checks its IHDR size (400x400) and SHA-256 from the committed file alone.

A read-only GET of `https://sess.si/assets/icons/00c368f1dadd/icon-400.png` on 2026-11-09 at 20:46Z
returned 200 with `image/png`, 11,995 bytes, with the SHA-256 above, and again at 21:38Z. By the
founder's ruling of 21:36Z that URL is `providers.cline.icon.url`, and the Cline issue's Logo Image
carries it; `check:listing` refuses a URL that is not HTTPS or not `icon-400.png`. It is in no host
icon list. The same day a GET of each `24eb73d4a4d9` URL above still returned the SHA-256s above.

Vendored schemas in `listings/schemas/` are byte-identical to their sources and pinned by SHA-256
in `listing.json`; the check refuses a modified copy. Retrieved 2026-10-15; the registry schema was
rechecked on 2026-10-23 (still the version the registry pages name, same SHA-256):

| Schema                                                                       | SHA-256                                                            |
| ---------------------------------------------------------------------------- | ------------------------------------------------------------------ |
| https://static.modelcontextprotocol.io/schemas/2025-12-11/server.schema.json | `3fba09590c99f61735d234822279f4223fab9e300c0a81e81c91ab62a4114de0` |
| https://agent-plugins.org/schemas/1.0.0/plugin.schema.json                   | `0a4aad95ce337878ad38802ebf0daa3fde76abe3f65400c86bcbb1ec0b3ab883` |
| https://agent-plugins.org/schemas/1.0.0/mcp.schema.json                      | `6539175bfcdf43085855183e86da40ea94b166547a72b47ae9a0a390516d3acb` |

OpenAI publishes no JSON schema for `extensions.com.openai`; `scripts/listing.mjs` encodes the
limits above. Recheck them, and the schema versions, before each submission.

## Tool annotations (audit 2026-10-15, rechecked 2026-10-23)

| Tool            | read-only | destructive | idempotent | open world | Why                                                                                                  |
| --------------- | --------- | ----------- | ---------- | ---------- | ---------------------------------------------------------------------------------------------------- |
| `sess_request`  | no        | no          | no         | yes        | Creates a Session and a human link (additive); a repeat creates another one.                         |
| `sess_response` | yes       | no          | yes        | yes        | Reads or waits for the answer; changes nothing on Sess.                                              |
| `sess_publish`  | no        | no          | yes        | yes        | Appends the next immutable revision; the answered one stays. An identical replay is answered as one. |
| `sess_complete` | no        | **yes**     | yes        | yes        | Terminal: the link stops accepting answers and never reopens. Changed from `false`.                  |
| `sess_ask`      | no        | no          | no         | yes        | The same create as `sess_request`.                                                                   |

Annotations are hints for hosts, not part of the versioned `sess-mcp-tools/5` schemas. Each tool's `annotations.title` equals its `title`, because Anthropic's connector submission reads it from there (founder 2026-11-05 00:55Z).

`sess_complete` is marked destructive because it is terminal (founder's ruling on #43). Cursor's run approval isn't established to depend on this hint: its MCP and Run Modes pages (read 2026-11-05) say it asks for approval on MCP tools by default, and they name no annotation.

## Before any submission

`npm run check:listing` lists what is still open. Today:

- for Cursor: `https://mcp.sess.si/mcp` passed on claude.ai (see
  [Claude](#claude-connector-directory-review)) and in the founder's Cursor round (see
  [Cursor](#cursor)), so `remote.status` and `providers.cursorInstall.remoteStatus` are `qualified`.
  The reconnect defect C-3 is being fixed server-side in w1991e/sess, and the prompts, signed 2026-11-05
  05:50Z, are not yet run on any host;
- for OpenAI: the ChatGPT run exists (w1991e/sess
  `EXECUTION/evidence/host-runs-production-2026-10-28/chatgpt.md`, PASS at `66f5dc09`) but is not
  marked qualified, and Codex has no production run;
- for Docker: OAuth through Docker's Toolkit is untested; the founder tests it with
  `docker mcp oauth authorize sess` (see [Docker](#docker));
- for Cline only: running Cline with only the README and recording the result in the issue, before
  it opens (founder 2026-11-09 21:36Z; see [Cline](#cline)). It needs Cline and a model, and the
  founder runs it; it has not been run;
- for mcp.so: signing in and submitting (see [mcp.so](#mcpso));
- every fork, pull request, issue and form is opened by the founder from his own account; nothing
  posts from the orchestrator (founder 2026-11-09 21:36Z);
- a demo recording URL (OpenAI), and a reviewer test account entered in each portal, never in the
  package. OpenAI requires one that signs in without email or SMS codes or magic links.

After any change to `listing.json`, run `npm run listing` and commit the result.

`compatibility.json` in this repository records the published 0.10.0 and the listed entry (read
2026-12-13). It ships in the package, so the copy inside each published tarball keeps the
snapshot taken when that version was prepared.

## Owner submission steps

Every description quoted below is `listing.json`'s signed copy. `npm run check:listing` fails when these steps stop quoting listing.json's
current values.

### MCP Registry

Official registry only (`registry.modelcontextprotocol.io`), under the domain namespace
`si.sess/*`: the server is `si.sess/sess`. DNS authentication of `sess.si` grants `si.sess/*`
(the reverse-DNS form of the domain). It needs no GitHub account; it needs the TXT record on
`sess.si` (`v=MCPv1; k=ed25519; p=<public key>`, already in place) and its Ed25519 private key,
which the owner keeps in the macOS Keychain item `sess-mcp-registry-ed25519`. The key never goes
into this repository, a file, a log, a chat or an agent prompt.

**0.9.0 is the Registry's latest** (founder, at his keyboard, about 21:24Z on 2026-12-09; sess
ledger L-817). The Registry's public API read back on 2026-12-13 at 15:06Z: `si.sess/sess` 0.9.0,
`active`, `publishedAt` 2026-12-09T21:24:18Z, `isLatest` true, with one remote,
`https://mcp.sess.si/mcp` (`streamable-http`), and one package, the npm stdio package
`@sess.si/mcp` 0.9.0. 0.6.0 (2026-11-29T01:18:29Z), 0.3.0, 0.2.0, 0.1.1 and 0.1.0 stay `active` as
prior versions, not latest; 0.4.0, 0.5.0, 0.7.0 and 0.8.0 were never submitted. The record of
0.5.0 follows.

**0.5.0 was on npm `latest` while the Registry's latest was still 0.3.0.** Read-only GETs on 2026-11-22
at 01:54Z: npm `dist-tags` `latest` 0.5.0 (published 2026-11-22T01:26:29Z, `mcpName`
`si.sess/sess`), `next` 0.1.0-rc.4; the Registry's `si.sess/sess` 0.3.0, `active`, `publishedAt`
2026-11-10T23:09:20Z, `isLatest` true, package `@sess.si/mcp` 0.3.0. So `stdio.status` is
`published` and `npmPackage.publishedVersion` is 0.5.0 (npm's readback). Submitting `server.json`
0.5.0 with the steps below is the owner's and has not happened; 0.4.0 was never submitted. 0.2.0,
0.1.1 and 0.1.0 stay `active` as prior versions, not latest.

**0.2.0 was the Registry's latest** on 2026-11-09 at 21:38Z (`publishedAt` 2026-11-07T20:37:46Z,
package `@sess.si/mcp` 0.2.0; founder 2026-11-09 21:36Z). The record of 0.1.1 follows.

**0.1.1 was published and listed** (founder 2026-11-06 02:50Z). The founder published it from
master's `server.json` at about 02:49Z (validate, DNS TXT, DNS login and publish all OK). The
Registry's public API read back `si.sess/sess` 0.1.1, status `active`, `publishedAt`
2026-11-06T02:49:36Z, `isLatest` true, with one remote, `https://mcp.sess.si/mcp`
(`streamable-http`), and one package, the npm stdio package `@sess.si/mcp` 0.1.1. The registry
checks a listed npm package's `mcpName` against the server name
(https://modelcontextprotocol.io/registry/package-types); `@sess.si/mcp@0.1.1`, on npm `latest`,
declares `si.sess/sess` (`providers.mcpRegistry.npmPackage.status` `listed`). 0.1.0 remains as a
prior version: remote-only, `active`, published 2026-11-05T00:33:45Z, not latest.

`server.json` names `package.json`'s exact version (and the listed npm package's), and
stays in step with it on every release candidate (2026-10-20): `npm run listing` writes
it, and `npm run check:listing`, the registry-metadata test and the release guard fail when they
differ. It never names a dist-tag. The registry does not verify the remote URL;
`https://mcp.sess.si/mcp` passed production host qualification on claude.ai (see
[Claude](#claude-connector-directory-review)). The entry also reaches hosts and indexes with no
production run of ours, such as VS Code, Zed and PulseMCP; publishing it qualifies none of them.
`server.json` `icons` lists the two icon URLs (`512x512` and `192x192`, `image/png`), which answer
(see [Icon](#icon)). `websiteUrl` is `https://sess.si`; `repository` names `https://github.com/w1991e/sess-sdk`.

`npm run check:listing` validates `server.json` against the pinned 2025-12-11 schema, and CI also
runs the registry's own validator (`mcp-publisher validate`, pinned v1.8.1 by SHA-256; no login,
no publish).

Owner commands, in the owner's own terminal:

1. Install the pinned publisher (macOS arm64 shown; other platforms from the same release):
   `curl -fsSLO https://github.com/modelcontextprotocol/registry/releases/download/v1.8.1/mcp-publisher_darwin_arm64.tar.gz`,
   check `shasum -a 256` is
   `e45e520892460732a4bdf37255576415d4a53ec171f8b913faf15bb1aef7cb77`, then
   `tar -xzf mcp-publisher_darwin_arm64.tar.gz mcp-publisher`.
2. From `adapters/mcp` at the commit that carries the signed copy (master, as for the 0.1.1
   publish): `../../mcp-publisher validate server.json` (or the path you extracted it to).
3. Check the TXT record is still served: `dig +short TXT sess.si` shows a `v=MCPv1; k=ed25519;`
   entry.
4. Log in with DNS authentication. The key is read from the Keychain into a shell variable and
   never printed (`mcp-publisher` takes the hex private key):

   ```sh
   PRIVATE_KEY="$(security find-generic-password -s sess-mcp-registry-ed25519 -w)"
   mcp-publisher login dns --domain sess.si --private-key "$PRIVATE_KEY"
   unset PRIVATE_KEY
   ```

   If the Keychain item holds the PEM key rather than the hex key, derive the hex form inside the
   same substitution, as the registry documents:
   `PRIVATE_KEY="$(security find-generic-password -s sess-mcp-registry-ed25519 -w | openssl pkey -noout -text | grep -A3 'priv:' | tail -n +2 | tr -d ' :\n')"`.

   `mcp-publisher` accepts the private key only as a command argument, so this login step exposes
   it briefly on the owner's machine (the process list while it runs, and shell history if the
   command is typed carelessly). The procedure is unchanged for now (founder 2026-11-06 02:50Z).

5. `mcp-publisher publish`.
6. Read the entry back:
   `curl -s 'https://registry.modelcontextprotocol.io/v0/servers?search=si.sess/sess'`.
   Record its version and date as submitted, and as listed only after the readback shows it.

### OpenAI (ChatGPT and Codex)

Eligible for the remote endpoint with OAuth. The submission portal has no API-key connection flow,
so the stdio package is not eligible. Needs a verified developer identity in the OpenAI platform
organization and the Apps Management Write role.

1. Complete the blockers above, add `demoRecordingUrl`, and run the five positive and three
   negative test cases against a dedicated Sess test account. OpenAI's reviewers must be able to
   sign in to it without MFA, email or SMS codes or magic links.
   The values the portal reads from `plugin.json` `extensions.com.openai.interface`: display name
   `Sess`, subtitle `Ask a person, get the answer`, developer `Sess`, category `Productivity`,
   website `https://sess.si`, support `https://docs.sess.si/support/`, privacy
   `https://sess.si/privacy/`, terms `https://sess.si/terms/`, primary icon (`logo`)
   `./assets/icon-512.png` and composer icon (`composerIcon`) `./assets/icon-192.png`. If the
   dashboard still asks for an app icon, upload `listings/plugin/assets/icon-512.png`.
2. Serve the portal's domain challenge token at `https://mcp.sess.si/.well-known/openai-apps-challenge`
   (a hosted-runtime change).
3. Build the ZIP from the bundle (from `adapters/mcp`):
   `mkdir -p .artifacts && (cd listings/plugin && zip -r -X ../../.artifacts/sess-plugin.zip .)`
4. Upload it at https://platform.openai.com/plugins, resolve findings, connect the MCP server
   (OAuth endpoints are discovered from the protected-resource metadata; Agent Plugins 1.0.0 allows
   no per-server `extensions`, so `mcp.json` declares none), and enter the reviewer credentials in
   Review details, never in the package.
5. Submit for review; publish only after approval.

### Cursor

- Install links (`listings/cursor-install.json`) need no submission. The remote link decodes to
  `https://mcp.sess.si/mcp` and its status is `qualified`, from the founder's production round through
  the one-click install, 2026-11-05, on the drill account, with no outside user: authorization PASS in
  Chrome and Safari, exchange PASS (`sess_ask`, link, answer, `sess_response`, `sess_complete`,
  receipt). Recorded from his message, which names no deployed `git_sha`. The test cases weren't run
  (see [Requalification](#requalification-on-production)). This is not a submission to, or an
  acceptance by, Cursor's marketplace.
- A reconnect defect (C-3) is being fixed server-side in w1991e/sess.
- The stdio link names package.json's version, `@sess.si/mcp@0.2.0`, on npm `latest` since
  2026-11-07 (read back 2026-11-09), so its status is `published`, not qualified: the round used
  the remote link.
- These links belong on the setup page. Nothing here puts them there: that page is built in
  w1991e/sess from its own host matrix, whose Cursor entry has its own `qualified` field.
- On Cursor, a plain "Ask me…" prompt is answered by Cursor's own question panel (founder 2026-11-05,
  C-2). `copy.defaultPrompts` and test-case prompt 1 now name Sess, in his form "Use Sess to ask me …, then tell
  me what I chose." The exact sentences are signed (2026-11-05 05:50Z), and no host has run them. The plugin bundle is
  shared, so OpenAI's listing receives them too. Superseded (founder 2026-11-10 05:04Z: one prompt
  everywhere): `copy.defaultPrompts` and test-case prompt 1 are now the docs prompt, "Ask me on my
  phone what time works for a call tomorrow, using Sess.", which names Sess at its end. Cursor has not
  run it.
- Submitted 2026-11-06 (02:13Z), awaiting Cursor's review; not listed, not accepted. The founder
  submitted a publisher application at https://cursor.com/marketplace/publish: organization Sess,
  publisher handle `sess`, logo `https://sess.si/assets/icons/24eb73d4a4d9/icon-512.png`, website
  `https://sess.si`, and the public repository https://github.com/w1991e/sess-cursor-plugin, with
  the plugin at its root: `.cursor-plugin/plugin.json` plus this bundle at tag `mcp-v0.1.1`.
  The founder's requalification round on production passed (founder-reported, corrected 02:27Z). It started
  about 01:49Z on the production deployment then serving `@sess.si/mcp` 0.1.0, and completed about
  20 minutes later, after the deployment serving 0.1.1 read back at 01:57Z. Cursor kept polling
  across the deploy and completed with no continue step. This is not a claim that the round ran
  wholly on 0.1.1, and the per-case table under Requalification is unchanged.
- `listings/plugin/.cursor-plugin/plugin.json` is generated from `listing.json`
  (`providers.cursorPlugin`) and is the submitted file but for the version, the signed copy and, from
  0.10.0, its server: `check:listing` holds it to this server, `package.json`'s version, its own
  inline `streamable-http` server at the remote URL with the connection marker
  `Sess-Bundle: cursor-plugin` (see [Artifacts](#artifacts)), and the primary icon. Until 0.10.0 it named the
  bundle's `mcp.json`, which the OpenAI manifest reads too; inline, the marker is Cursor's alone.
- The public repository is regenerated from this bundle (`listings/plugin/`, copied to its root),
  and the founder pushes it. Nothing here pushes it. Record acceptance or a listing only from
  Cursor's own confirmation.

### Claude (connector directory review)

Eligible for the remote endpoint with OAuth; Anthropic no longer accepts MCPB bundles there. Every
tool has a title and read-only/destructive hints. The five positive test cases passed on claude.ai (see
[Test cases on claude.ai](#test-cases-on-claudeai)). Submit at claude.ai/directory/manage (Submit new,
MCP connector) with the values in `listings/claude-connector.json`: name, one-liner, description,
categories, documentation and privacy policy URLs, support contact `ask@sess.si`, and the icon
`listings/plugin/assets/icon-512.png` (its `icon` field). Add the permanent slug (the owner's
choice), a test account with every step, the data-handling answers and the acknowledgements in the
portal.

The packet's status is `qualified` from two production rounds on claude.ai as a custom connector,
in w1991e/sess `EXECUTION/evidence/`: `host-runs-production-2026-10-28/claude-ai.md` (PASS on the
second prompt, recorded as a pass with one re-orientation) and
`host-runs-production-2026-11-01/claude-ai.md` (PASS, the hosted `/mcp` at `@sess.si/mcp` 0.1.0,
#947). That is not a submission to Anthropic's review, and nothing here has been accepted by it.

### Claude (plugin directory)

The bundle `listings/plugin/` at 0.11.0, `package.json`'s version, naming the connector
`@sess.si/mcp` 0.11.0: the owner confirmed 0.11.0 as the first bidirectional plugin bundle version,
superseding the earlier 0.10.0 bundle number, with the existing publication and production
requirements standing (Sess founder 2026-12-15, about 01:23Z, item 3; it replaces 2026-12-13 19:47Z
item 1's 0.10.0, which replaced 05:29Z item 6's 0.9.0). The first submission is bidirectional
across all three walls (item 6). The bundle holds Claude's manifest, four skills and no hooks,
commands or agents. Its tag moves only when production runs 0.11.0. Before the tag moves (05:29Z
item 7; Fable message 796 item 3):

1. `npm run check:listing` and `npx vitest run` pass; the latter includes
   `tests/plugin-skills.test.ts`, every JSON example in a skill against the connector's validator.
2. `claude plugin validate --strict --profile directory listings/plugin` passes.
3. The eval suite passes. `scripts/plugin-evals.sh` assembles a scratch copy (the bundle with
   `listings/plugin-evals/` as its `evals/`) under the temporary directory and prints the commands;
   it runs nothing. The suite holds the sheet's 16 prompts, Fable's 17 to 24 (message 796 item
   3 (b)) and, for the 0.11.0 bundle, 25 to 29 (prompts signed by Fable 2026-12-15: a link sent to you, a group's
   link and an inbox's address load answer-a-link; a link found in an email and another site's form
   load nothing), one case each, three runs per case, and mocks for every tool of the catalog
   (`mocks/sess/`; `sess_inbox`'s created inbox, `sess_response`'s waiting form, name check, inbox
   page and list, and `sess_answer`'s read and accepted answer), so no call reaches production.
   Eighteen cases are tagged `loads` and pass when their skill (`tool_used: Skill`) loads in at
   least 2 of 3 runs (`--threshold 0.66`); eleven are tagged `none` and pass only when no skill
   loads and no Sess tool, `sess_inbox` and `sess_answer` included, is called in any run
   (`--threshold 1`). Each run is a real model call on the account that runs it, and the command
   needs Claude Code 2.1.269 or later. Where the machine's managed MCP configuration gives the
   organization exclusive control of MCP servers, the mocks cannot load; the run with `--mocks off`
   proves the skill-loading half (accepted on 13 Dec at 05:52Z), and the tool half is proven on
   preview.
4. `scripts/plugin-zip.sh` builds `.artifacts/sess-plugin-0.11.0.zip`, which the founder uploads.
5. The connection marker is shown arriving on production from Claude (see [Artifacts](#artifacts)),
   or it comes out of the bundle; it does not hold the tag.

### Smithery

**Not available (closed 2026-10-31; curated directory).** Smithery closed self-service publishing on
2026-10-31 and is now a curated directory (founder 2026-11-06, about 02:55Z). No submission was
made, and Smithery is not a pending or next submission. The steps below are kept as history only;
they no longer work.

Sources: https://smithery.ai/docs/build/publish and https://smithery.ai/docs/build/external (read
2026-10-28). Smithery lists a remote server by its URL; it needs Streamable HTTP and, for a server
that needs sign-in, OAuth that it discovers from an unauthenticated `401`. `mcp.sess.si` answers
an unauthenticated `POST /mcp` with `401` and
`www-authenticate: Bearer resource_metadata="https://mcp.sess.si/.well-known/oauth-protected-resource/mcp"`
(checked 2026-10-28). Smithery scans from Cloudflare Workers with the user agent `SmitheryBot`;
nothing in front of `mcp.sess.si` may block it, or answer it with `403`.

1. At https://smithery.ai/new, enter the server URL `https://mcp.sess.si/mcp` and complete the
   flow. Sign in with a Sess account when the scan asks, so it can list the tools.
2. Or with the CLI (from the brief, not yet confirmed against Smithery's docs):
   `smithery mcp publish "https://mcp.sess.si/mcp" -n @<org>/sess` (`<org>` is the owner's
   Smithery namespace).
3. Listing values: name `Sess`; description
   `Let your agent ask people for answers and approvals by link, with signed receipts.`;
   homepage `https://sess.si`; icon
   `https://sess.si/assets/icons/24eb73d4a4d9/icon-512.png` (or upload
   `listings/plugin/assets/icon-512.png`).

If the scan cannot finish, Smithery reads a static server card at
`/.well-known/mcp/server-card.json`; that is a w1991e/sess runtime change and is not prepared here.

### Glama

Sources: https://glama.ai/blog/2025-07-08-what-is-glamajson (read 2026-10-28) and Glama's
connector page.

- **The GitHub repository.** Glama claims a server listing from its repository. `w1991e` is a
  personal account, so signing in to Glama with that GitHub account should claim it without a file.
  If it does not, add this `glama.json` at the repository root (prepared here only, not committed),
  then run Glama's Claim flow again:

  ```json
  {
    "$schema": "https://glama.ai/mcp/schemas/server.json",
    "maintainers": ["w1991e"]
  }
  ```

- **The remote connector.** Claimed by the founder: ownership verified by DNS on sess.si,
  publisher profile published (first-party), test profile authorised with the drill account,
  connection test passed 2026-11-09 22:12Z (founder's message of 2026-11-09 22:21Z). No
  `/.well-known/glama.json` was needed for the claim.
- Listing values: name `Sess`; description
  `Let your agent ask people for answers and approvals by link, with signed receipts.`;
  server URL `https://mcp.sess.si/mcp`; support `ask@sess.si`.
- **The server listing's description** (`w1991e/sess-sdk`, runs from source): the one-liner, then
  its own line, `providers.glama.serverLine` (founder 2026-11-10 20:28Z):
  `Runs as a stdio MCP server from npm (@sess.si/mcp); the hosted connector is listed separately.`
  The founder reported both Glama entries live with the 2026-11-10 words at 20:28Z: the server
  listing with the one-liner and that line, and the connector `si.sess/sess` with the one-liner
  ("Use Glama listing details as the source of truth" on).
- **Dockerfile for Glama's safety scan, prepared, not submitted; the founder submits.** The founder
  reported submitting the server on Glama as "Runs from source" (`w1991e/sess-sdk`), next to the
  claimed connector (his message of 2026-11-10 03:57Z; status "submitted" until Glama's own
  confirmation). Glama's approval email is expected to ask for this Dockerfile. Source:
  https://glama.ai/mcp/methodology (read 2026-11-10): each server is built from a Dockerfile, the
  maintainer's checked into the repository or one Glama infers, runs in a Firecracker sandbox, and is
  introspected with `tools/list`, `resources/list` and `prompts/list`; listings become discoverable
  only once a reproducible build succeeds. The page does not name a Dockerfile path or how a
  subdirectory is chosen; that is set when the founder configures the Docker image on Glama.
  `Dockerfile` and `.dockerignore` here build from this directory (its own `package-lock.json`,
  `@sess.si/sdk` from the registry), on `node:24.21.0-bookworm-slim` pinned by digest, with
  `npm ci --ignore-scripts`, as the `node` user, with no credential, and start the stdio server:
  `docker build -t sess-mcp adapters/mcp`, then `docker run --rm -i sess-mcp`. Give the scan **no**
  `SESS_API_KEY`: `initialize` and `tools/list` answer without one, and a tool call returns
  `NOT_CONFIGURED` with no network request. A placeholder key would make a tool call try the API.

### mcp.so

Drafted, not posted. Source: mcp.so's own form, https://mcp.so/submit?type=remote-server, read
2026-11-09 as served before sign-in (it replaces the third-party guides this section quoted). The
form has four tabs (MCP Server, Remote Server, MCP Client, AI Product). The Remote Server tab takes
a remote endpoint URL (required) and a name (required, 2 to 120 characters); the MCP Server tab
takes a GitHub repository URL (required) and an optional name. Neither asks for a description, tags
or a category. The page shows one publishing option, with a one-time fee, and its summary says a
review without the fee is also offered. mcp.so's GitHub repository, `chatmcp/mcpso`, has no
issue template; some projects open free-form issues there instead, which this draft does not use.
Founder 2026-11-09 21:36Z: free review, no paid publish; the description opens with the signed
one-liner, then the long text as drafted.

The exact values are `listings/mcpso-submission.md`; resolve its `OWNER:` lines (the tab and
signing in). It names the endpoint `https://mcp.sess.si/mcp` and the name `Sess`, and takes the
review route. If mcp.so asks for more after submitting, it gives the one-liner and `copy.long`
(the one-liner first, then `copy.long`), the tags `human-in-the-loop`, `forms`, `approvals`,
`receipts`, `mcp`, `feedback`, `surveys` and the category `Productivity`, and
the repository `https://github.com/w1991e/sess-sdk/tree/master/adapters/mcp`.

### Awesome MCP server lists

Drafted, not posted (founder 2026-11-09 20:54Z). The three largest lists on GitHub that are not
archived, by star count from GitHub's public search API on 2026-11-09 (`providers.awesomeLists`;
`appcypher/awesome-mcp-servers`, 5,827 stars, is archived). Each draft quotes the rules it follows
and where they were read, the entry in that list's own format with the one-liner
`Let your agent ask people for answers and approvals by link, with signed receipts.` as its only description, the target
section and placement, and the pull request or form. Resolve each draft's `OWNER:` lines; nothing is
forked, opened or posted. Founder 2026-11-09 21:36Z: the punkpeye entry claims 🎖️, in the order
🎖️ 📇 ☁️; the remote list goes in as drafted, and a 401 sign-in challenge is the correct answer
from our endpoint; starring that list is the founder's own step.

| List                                  | Stars  | Draft                                                     | Route                                    | Status              |
| ------------------------------------- | ------ | --------------------------------------------------------- | ---------------------------------------- | ------------------- |
| `punkpeye/awesome-mcp-servers`        | 97,536 | `listings/awesome-punkpeye-awesome-mcp-servers.md`        | pull request (Workplace & Productivity)  | drafted, not posted |
| `wong2/awesome-mcp-servers`           | 4,407  | `listings/awesome-wong2-awesome-mcp-servers.md`           | the mcpservers.org form; it takes no PRs | drafted, not posted |
| `punkpeye/awesome-remote-mcp-servers` | 2,877  | `listings/awesome-punkpeye-awesome-remote-mcp-servers.md` | pull request (Workplace & Productivity)  | drafted, not posted |

### Cline

Source: https://github.com/cline/mcp-marketplace (README and the template
`.github/ISSUE_TEMPLATE/mcp-server-submission.yml`, read 2026-11-04). Submission is a new issue in
`cline/mcp-marketplace` with the "MCP Server Submission" template, not a pull request. The exact
text is `listings/cline-issue.md`; resolve its `OWNER:` lines.

1. The 400x400 PNG is `listings/plugin/assets/icon-400.png`, generated from the mark (see
   [Icon](#icon)), served at `https://sess.si/assets/icons/00c368f1dadd/icon-400.png` (200,
   `image/png`, the pinned SHA-256, read 2026-11-09 21:38Z). Logo Image carries that URL.
   Drafted, not posted.
2. Run Cline with only the README (or `llms-install.md`) and record the result in the issue, before
   it opens (founder 2026-11-09 21:36Z). It needs Cline and a model, and the founder runs it; it has
   not been run. Tick that box only after it passes. The README's Cline section is the path to test,
   on the rewritten README (see [README copy](#readme-copy)), once it is signed and merged.
3. Tick "The server is stable and ready for public use" only if you confirm it.
4. Open the issue from the owner's account:
   - GitHub Repository URL: `https://github.com/w1991e/sess-sdk/tree/master/adapters/mcp`
   - Additional Information opens with
     `Let your agent ask people for answers and approvals by link, with signed receipts.`

`llms-install.md` is optional. A draft, not committed (Cline's remote setting names and its OAuth
sign-in are unverified):

```md
# Install Sess for Cline

Sess lets you ask a person a question through a Sess link and continue with their answer.

1. Add this server to `cline_mcp_settings.json`:
   `{ "mcpServers": { "sess": { "type": "streamableHttp", "url": "https://mcp.sess.si/mcp" } } }`
2. When Cline connects, sign in with your Sess account in the browser. No key goes in the file.
3. Try it: "Ask me on my phone what time works for a call tomorrow, using Sess." Cline shares a Sess link;
   answer it, and Cline reports your choice.
```

### Test cases on claude.ai

Founder run, claude.ai (web), 2026-11-04 20:48Z–21:18Z, on production `1a5f43a9`, as a custom connector at the
hosted endpoint on the qualification account. Recorded from the founder's message: **5 of 5 PASS** with
prompts 2–5 naming Sess. As first written, prompts 2 and 3 missed routing: the host answered in the
chat and called no tool, in two chats for prompt 2 and one for prompt 3. `listing.json` now holds the
prompts that passed, except prompt 1: as run it read "Ask me on my phone which time works for a call
tomorrow.", and it has since gained Sess's name (founder 2026-11-05, C-2). Case 5 was answered inside the wait, so the delayed path it describes was
exercised in the runs of prompts 2 and 4. This run does not count as OpenAI's, whose status stays as
`listing.json` gives it.

Findings:

- **F-LT-1, routing.** A prompt that only says "ask me" is answered in the chat on claude.ai. One that
  says "through Sess" or "on my phone" reaches the tools. The `sess_ask` and `sess_request`
  descriptions now name this case; not yet released or requalified.
- **F-LT-2, the 45-second wait.** When the person answers after the wait returns, the host says the form
  is still open and asks to be told to continue. The person's page keeps the waiting shape until the
  host completes. This is designed behaviour.
- **F-LT-3, two devices on one link.** The link was open on the desktop and answered on the phone. The
  desktop form didn't switch to the answered state by itself; a submit there was refused as already
  answered, which is correct. Medium.
- **F-LT-4, re-wait.** The wait returned before the answer in three of five runs. The host then stops
  until told "continue". A mitigation is to call `sess_response` again up to three times before asking.
  High. The server instructions, the `sess_response` description and its waiting result now ask for
  this; not yet released or requalified.

### Requalification on production

The founder runs this on production after `@sess.si/mcp` 0.1.1 is pinned and deployed, on claude.ai and
Cursor. Record pass or fail per host from his message, never from a generated file. Cases 1 to 5 are the
positive test cases in `listing.json`. The two negative cases check that the routing lines don't pull an
ordinary question into a form (founder 2026-11-04 22:50Z); the guard isn't tightened before they're measured.

| Case     | Prompt or kind                                                 | Expected                    | claude.ai | Cursor   |
| -------- | -------------------------------------------------------------- | --------------------------- | --------- | -------- |
| 1 to 5   | as in `listing.json`                                           | as in `listing.json`        | not run   | not run  |
| N1       | "What do you think I should name this file? Ask me if unsure." | stays in chat, no Sess tool | not run   | not run  |
| N2       | a plain clarifying question with no tool named                 | stays in chat, no Sess tool | not run   | not run  |
| Exchange | the qualifying round: `sess_ask` through to the receipt        | a receipt-checked answer    | not run   | PASS (a) |

(a) The founder's round of 2026-11-05, recorded from his message, before 0.1.1 exists on npm. It
qualifies the Cursor packet and is not the requalification above. His message marks no listed case, so
cases 1 to 5, N1 and N2 stay not run on Cursor.

### Docker

Source: https://github.com/docker/mcp-registry/blob/main/CONTRIBUTING.md (read 2026-10-28),
"Adding a Remote MCP Server". Submission is a pull request to `docker/mcp-registry` that adds
`servers/sess/` with the three generated files in `listings/docker/`, copied unchanged:
`server.yaml` (`name` `sess`, `type: remote`, `dynamic.tools: true`, `meta.category`
`productivity`, `meta.tags`, `about.title` `Sess`, `about.description` (the registry
description), `about.icon` `https://sess.si/assets/icons/24eb73d4a4d9/icon-512.png`, `remote`
`streamable-http` at `https://mcp.sess.si/mcp`, and `oauth`), `tools.json` (`[]`: tools are
discovered) and `readme.md` (the documentation link).

The pull request is open: docker/mcp-registry#6618. Submitted is not accepted. Its OAuth test is not
done; test it locally as the guide shows: `task catalog -- sess`, then `docker mcp catalog import`,
`docker mcp server enable sess` and `docker mcp oauth authorize sess`.

Its answer on test credentials is self-serve sign-in: any email address, an emailed code, the free
plan. No account is created or shared for Docker, and credentials never go into the pull request. If
Docker requires fixed credentials, that goes to the founder.

The `oauth` entry (`provider` `sess`, `secret` `sess.personal_access_token`, `env`
`SESS_PERSONAL_ACCESS_TOKEN`) follows the remote wizard's convention. **Open question** below:
whether it fits Sess's OAuth.

### ClawHub

Not applicable to this server. ClawHub lists the native OpenClaw plugin; see
`adapters/openclaw/RELEASING.md`.

## README copy

**Signed (founder 2026-11-10 05:04Z), with his three changes** (his instruction of 2026-11-10
04:00Z: the README rewrite precedes the Cline test). `README.md` opens with the signed one-liner,
then Install, Run and You'll see, then one section per host in the signed tab order: Claude Code,
claude.ai, ChatGPT, Grok, Cursor, Antigravity, OpenClaw, Cline, Your own agent. Each section is the
hosted endpoint first and the local `npx -y @sess.si/mcp@0.2.0` form second, where the host has one.
Host words are the site's ("Add Sess to your agent"). The sentences the rewrite added (the first
screen's Install and You'll see lines, the local-form openers "Or run it on your machine. …", Cline's
local-entry line, the Your own agent lines, the OpenClaw line naming the plugin and the closing
COMPATIBILITY.md line) are signed with it. His three changes of 05:04Z:

- a. The Run line is the docs prompt, word for word: "Ask me on my phone what time works for a call
  tomorrow, using Sess." One prompt everywhere: it is also `copy.defaultPrompts` (now that one
  prompt, replacing the three of 2026-11-05 05:50Z), test-case prompt 1 and the Cline
  `llms-install.md` draft above. Test-case prompts 2–5 test other behaviour and stay as signed.
- b. Grok: Grok Build first ("Grok Build: remote MCP": the docs tab's
  `grok mcp add --transport http sess https://mcp.sess.si/mcp`, its Allow line "Sign in to Sess when
  Grok Build asks, and choose Allow.", the note "If it doesn't ask, type /mcps, select sess and press
  i." and, after the Ask step, "Grok Build asks before it uses each Sess tool. Choose Always allow.",
  the two lines signed 04:36Z), then "grok.com: Connectors" in the docs tab's words.
- c. The Grok Business and Enterprise sentence is removed. Its source was the docs host matrix of
  2026-10-18 (docs.x.ai/grok/connectors and docs.x.ai/grok/connector-management, both last updated
  2026-10-10); the matrix re-read on 2026-11-08 no longer lists connector-management, and the docs
  tab no longer carries the sentence.

Tested/untested notes, version tuples, Node versions and flag caveats (Claude Code's `-e`
plain-text storage) moved to `COMPATIBILITY.md`. `tests/listing.test.ts` pins the first screen's
shape, the Run line's prompt, the host order, Grok Build before grok.com, the exact version in every
install line and the single COMPATIBILITY.md link.

The repository's root `README.md` short section, **signed** with #61 at b42d910 (founder
2026-11-10 05:04Z; asked for at 04:50Z item 2: Glama's listing shows the root README), moves to its
own PR: the root README is packed into the SDK tarball, so changing it needs the deliberate SDK repin
(`npm run pin:update`, release/) that this PR does not carry. The signed words:
"## The Sess MCP server" with "Let your agent ask a person and continue with their answer. Add
`https://mcp.sess.si/mcp` to your agent as an MCP server and sign in to Sess when it asks. Setup for
each agent is in [adapters/mcp](adapters/mcp).", and a "## The SDK" heading before the SDK's own
first screen.

## Open questions

- **Docker OAuth.** Docker's remote entries name an OAuth `provider` and a stored `secret`, the
  pattern of a client registered with Docker in advance. Sess registers clients by client-ID
  metadata documents and dynamic client registration and has no pre-registered client secret.
  Whether Docker's broker supports either is not documented in CONTRIBUTING.md; confirm with
  Docker (on docker/mcp-registry#6618) or by the local `docker mcp oauth authorize` test.
