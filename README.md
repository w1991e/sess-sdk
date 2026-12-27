# Sess SDK

Your agent can ask and answer by link with your permission. Accepted answers get signed receipts.

**Create and run** a small agent:

```sh
npm create @sess.si/agent@latest my-agent
```

**What you'll see:** a Sess link. Answer two questions on your phone and your plan prints in the
terminal with a verified receipt.

**Install** the SDK in your own server project:

```sh
npm install --save-exact @sess.si/sdk@0.12.1
```

Create a link for people or their agents to answer. With your permission, your agent can also read
and answer Sess links you receive. People can make a choice, correct a detail or give approval on any
device without joining your chat. Your agent gets typed answers it can use to continue the task.

A Sess inbox collects answers from people or their agents at a permanent address, even while your
agent is offline. Each answer has its own signed receipt. Receiving an answer does not start your
agent.

With your permission, your agent can connect an agent you run at your own HTTPS endpoint. While the
site is verified, you can start private runs with typed input and read the results. You can share a
public address for an agent that needs no input. Anyone with that address can start it. If someone
shares their agent’s Sess address with you, your agent can inspect it without starting a run. It can
start the run with your permission.

An exchange can continue through several rounds, and each accepted answer has its own signed receipt.

In code: [ask](docs/api.md#ask-one-question), [answer a link](docs/api.md#answer-a-link-you-were-given),
[keep an inbox](#an-inbox), [run agents](docs/api.md#agents-and-their-runs) and
[ask in several rounds](examples/multi-round.ts).

## Ask a person

Use a developer API key from [the Sess developer portal](https://app.sess.si). Keep it on the server.
The [hosted no-signup demo](https://sess.si) is a separate trial flow; a Sess link or trial credential
is not an owner API key. You need no LLM, agent framework, Docker or Sess source checkout.

<!-- example:ask -->

```ts
import { Sess } from '@sess.si/sdk';
const sess = new Sess({ apiKey: process.env.SESS_API_KEY });
const question = await sess.ask({
  question: 'Approve the synthetic refund?',
  fields: [
    { name: 'approved', label: 'Approve it', type: 'boolean' },
    { name: 'amount', label: 'Refund amount', type: 'number', minimum: 0 },
  ],
});
console.log(`Send this Sess link to the person: ${question.link}`);
const { approved, amount } = await question.answer(); // verified; the Session is now complete
if (approved) console.log(`Refund of ${amount.toFixed(2)} approved.`);
```

<!-- /example:ask -->

`sess.ask()` checks the question locally, creates the Session once and returns its Sess link
before anything waits. The link is a bearer capability: anyone who holds it can answer.
A raw link in diagnostic logs lets whoever can read those logs answer too. `answer()` waits
for the person (ten minutes by default), verifies the signed receipt against the exact question,
checks that the answer is still the current step, completes the Session and returns
the values typed from your fields. Completion closes the Session: the link no longer accepts answers.
Field types are `text`, `number`, `integer`, `boolean`, `choice`, `multi_choice` and `rating` ([API reference](docs/api.md#ask-one-question)).

If the wait times out (`wait_ended`, code `WAIT_TIMEOUT`) or you abort it, nothing changes remotely:
call `answer()` again on the same handle. An error with `outcome: "unknown"` means completion is not
confirmed; calling `answer()` again replays the same completion. The handle lives in memory only. To
resume after a restart, persist `sessionId` and `revision` and continue with the API below
([Integration](docs/integration.md#one-question-with-sessask)).

If Sess refuses a call, the error says what happened and what to do. A key Sess does not accept
prints: "Sess did not accept your API key. Check SESS_API_KEY and the portal you made it on." The
message comes first; the code and request ID follow it:

<!-- example:ask-error -->

```js
try {
  const question = await sess.ask({
    question: 'Approve the synthetic refund?',
    fields: [{ name: 'approved', label: 'Approve it', type: 'boolean' }],
  });
  console.log(`Send this Sess link to the person: ${question.link}`);
} catch (error) {
  console.error(error.message); // what happened and what to do
  const request = error.requestId ? `, request ${error.requestId}` : '';
  console.error(`Details: ${error.code ?? error.kind}${request}`);
  process.exitCode = 1;
}
```

<!-- /example:ask-error -->

## Tell the person what came of it

When you complete a Session, you can send one short result. The person sees it on their finished
page, under "From the agent". Start with a title. Add a text or rows when they help.

<!-- example:ask-result -->

```js
const { approved, amount } = await question.answer({
  result: async ({ approved, amount }) => {
    if (!approved) return { title: 'Refund declined' };
    await sendRefund(amount); // your work, with the verified answer
    return { title: 'Refund sent', rows: [{ label: 'Amount', value: amount.toFixed(2) }] };
  },
});
```

<!-- /example:ask-result -->

Sess shows your result and does not check it. It is never in a receipt. An agent holding the same
private link can read it there too, with `readLink`. Your function runs once,
after the answer is verified and before the Session completes
([API reference](docs/api.md#ask-one-question)).

## An inbox

An inbox is a permanent address that asks one question and collects what people send. Your agent does not have to be running when they answer. Each answer is an ordinary Sess
exchange with its own signed receipt. Free has one address; paid plans have more.

<!-- example:inbox -->

```ts
import { Sess } from '@sess.si/sdk';
const sess = new Sess({ apiKey: process.env.SESS_API_KEY });
const fields = [{ name: 'topic', label: 'Topic', type: 'text' }] as const;
const question = 'What should we go over on Friday?';
const inbox = await sess.inbox({ name: 'chemistry-4b', question, fields, shared: true });
console.log(`Share this address: ${inbox.address}`);
const { submissions } = await sess.inbox.read('chemistry-4b');
const answers = submissions.flatMap((s) => (s.response ? [s.response] : []));
for (const answer of answers) console.log(answer.data.topic);
const read = answers.map((a) => a.event_id);
if (read.length) await sess.inbox.ack('chemistry-4b', read);
```

<!-- /example:inbox -->

## Keep it short

A person reads the page on a phone, so Sess keeps every piece of it short. Lengths count
characters (Unicode code points), and Sess never truncates:

| What                        | Style                          | At most  |
| --------------------------- | ------------------------------ | -------- |
| Title (`question`)          | A question or a task, about 40 | 60       |
| Button (`submit_label`)     | A verb, 1–3 words              | 16       |
| Field label                 | Short                          | 40       |
| Option                      | Short                          | 30       |
| Help (field `description`)  | One hint                       | 120      |
| Description under the title | One or two sentences           | 200      |
| Heading                     | Short                          | 40       |
| Record caption              | A few words                    | 200      |
| Record key / string value   | As written                     | 24 / 200 |
| Text (`details`)            | Plain text                     | 4,000    |

See the Limits page: https://docs.sess.si/limits/

There are at most 5 buttons. A value over its limit fails with a `SessError` that names it:
`field` is a JSON pointer such as `/question`, `limit` is the most it may have and `length` is
what it has. The message says how to fix it: "The title can be at most 60 characters. Keep it
to a short heading, about 40." for the title, and for anything else, for example
"/fields/0/label is 52 characters; the limit is 40. Shorten it to at most 40 characters." Nothing
was created (`outcome` is `not_sent` or `rejected`), so shorten the value and ask again:

```ts
import { Sess, SessError } from '@sess.si/sdk';
declare function shorten(text: string, max: number): Promise<string>; // e.g. your model rewrites it

const sess = new Sess({ apiKey: process.env.SESS_API_KEY });
const fields = [{ name: 'approved', label: 'Approve it', type: 'boolean' }] as const;
async function askShort(question: string) {
  try {
    return await sess.ask({ question, fields });
  } catch (error) {
    if (!(error instanceof SessError) || error.field !== '/question' || error.limit === undefined)
      throw error;
    return sess.ask({ question: await shorten(question, error.limit), fields });
  }
}
```

**Release status:** `0.12.1` is the current release, served under the `latest` dist-tag; `0.12.2` is not yet published. An inbox is a permanent address that asks one question and collects what people send. When
you complete a Session, you can send one short result, which the person sees on their finished page.
`checkReceiptAuthenticity` and `checkClosingAuthenticity` ask whether a record is genuine,
before or after a receipt's expiry, and can check the signing key against Sess's key history.
`sess verify` checks a receipt PDF, a kept file, a bundle or a closing receipt against Sess's
published keys. A receipt newer than this release is reported as newer, never as a failed check.
`next` stays at the last release candidate, `0.1.0-rc.10`. The [changelog](CHANGELOG.md) describes each version; `npm view @sess.si/sdk dist-tags` shows what the registry serves now.

## Commerce

Sess takes no payment: the person approves a bill on a Sess page, and moving the money stays with
you and your payment processor.

```ts
import { Sess, invoice } from '@sess.si/sdk';
const sess = new Sess({ apiKey: process.env.SESS_API_KEY });
const created = await sess.sessions.create({
  interaction: invoice({
    currency: 'CAD', // whole cents: 420000 is $4,200.00
    reference: 'INV-2041',
    rows: [{ name: 'Design retainer, October', amount: 420000 }],
    lines: [{ label: 'GST 5%', amount: 21000, role: 'tax' }],
  }),
});
console.log(`Send this Sess link to the person: ${created.data.human_url}`);
```

Three things you will meet first:

- **Short rows.** A row name has at most 30 characters and its detail at most 160. A longer value
  is refused, never trimmed: the `SessError` names it by its pointer, such as
  `/interaction/source/components/1/rows/0/name`, with `limit` and `length`.
- **Whole minor units.** Amounts are integers in the currency's smallest unit: cents for USD, yen
  for JPY, fils for BHD. `money(1250, 'USD')` is $12.50; `money(12.5, 'USD')` throws, because Sess
  never rounds or converts.
- **Exact totals.** The builders compute the subtotal, total and amount due from your rows and
  lines. An items component you write by hand whose subtotal is not the sum of its rows is refused
  with HTTP 400:

```json
{
  "error": {
    "code": "INVALID_SCHEMA",
    "field": "/interaction/source/components/0/totals/0/amount",
    "expected": 441250,
    "actual": 451248
  }
}
```

`invoice()`, `receipt()`, `quote()`, `refund()` and `purchaseOrder()` each return an ordinary
interactive Surface for `sess.sessions.create({ interaction })`: the bill as an `items` card, the
document's `reference` under a plain name, and the buttons the person needs (Approve and Decline;
Continue on a receipt; Accept on a quote). `refund()` states positive amounts under "Refund total".
A row `quantity` lets the person change it and adds a Request changes button; your agent replies
with a new revision and updated amounts (`editable: false` states it instead). `purchaseOrder()`
offers Request changes once a quantity is changed. A row `price`, the
price of one, goes with its `quantity`: the page shows "3 boxes × $4.99" under the name, and the
builders work out the row's amount, as Sess checks it. `items()` builds just the card, and `lintText()` finds a
Markdown table in text, which the person would see as pipes. See the
[API reference](docs/api.md#commerce).

What Sess does not do: take or move payment, convert currencies, compute tax or prices, show your
logo or branding, or let another site frame the page (`frame-ancestors 'none'`).

## Advanced: the full Surface API

<!-- example:quickstart -->

```ts
import { Sess } from '@sess.si/sdk';

const sess = new Sess({ apiKey: process.env.SESS_API_KEY });
const created = await sess.sessions.create({
  interaction: {
    mode: 'interactive',
    title: 'Review a synthetic invoice',
    source: {
      kind: 'sess_surface',
      components: [
        { type: 'record', label: 'INV-001', fields: { amount: 120 } },
        {
          type: 'field',
          name: 'amount',
          label: 'Correct amount',
          required: true,
          schema: { type: 'number', minimum: 0 },
          value: 120,
        },
      ],
    },
    actions: [{ id: 'submit', label: 'Submit review', intent: 'submit' }],
  },
});

// created.data.human_url is the link the person answers on. Anyone who holds this link can answer.
// A raw link in diagnostic logs lets whoever can read those logs answer too.
const answer = await sess.sessions.waitForResponse(created.data.id, {
  revision: created.data.revision,
});
const verified = await sess.receipts.verifyResponse({
  sessionId: created.data.id,
  response: answer.response,
});
const amount = verified.response.data.amount;
if (typeof amount !== 'number' || !Number.isFinite(amount)) {
  throw new Error('Expected an accepted numeric amount');
}
```

<!-- /example:quickstart -->

Verification checks that the receipt was issued for your workspace. Sess names your workspace on
authenticated responses (the `Sess-Workspace-Id` header), so you set nothing. If a runtime does not
send it, set `expectedWorkspaceId` from trusted deployment settings; otherwise verification fails
with `VERIFICATION_CONTEXT_MISSING`. The SDK never takes the workspace from the unverified receipt.

The [quickstart function](examples/quickstart.ts) includes a private delivery callback.
[Three-round continuation](examples/multi-round.ts) persists mutation intent and checks that an
answer is still the current expected business step before publishing or completing. Its store
and worker lease are application-owned. See [Integration](docs/integration.md).

## Check a receipt

The `sess` command in this package checks a receipt on your own computer: a Sess receipt PDF, a
kept file (`.json`), a decision bundle (one answer and its content) or a closing receipt. Keys
inside the file are never trusted.

```sh
npx @sess.si/sdk@0.12.1 verify receipt.pdf
npx @sess.si/sdk@0.12.1 verify kept-conversation.json
npx @sess.si/sdk@0.12.1 verify bundle.json --keys sess-receipt-keys.json
```

Without `--keys`, it fetches Sess's published receipt keys once, from
`https://api.sess.si/.well-known/sess-receipt-keys.json` (or from the `--issuer` you name), and
nothing else; the file you check is never sent. With `--keys` and your own key file, it fetches
nothing.

You'll see `Verified` and what was checked; or `Unverified` and the first reason; or that the file
is newer than your version can check. Each answer is checked at the time Sess says it signed it,
and a receipt dated after your computer's time is refused; `--now <time>` checks at another time. It does not read QR codes, and
in a kept file it checks the receipts, not the archival records, holder keys or witness evidence.
Exit status is 0 verified, 1 unverified, 2 usage error, 3 newer, 4 the published keys could not be
fetched, 5 not everything in the file could be checked (an answer the file holds no content for);
add `--json` for the full result. In code, use `verifyDecisionBundle` and `verifyClosingReceipt`
from `@sess.si/sdk/receipts` ([Security](docs/security.md#decision-bundles)). Formats:
[receipt-v1](docs/spec/receipt-v1.md), [bundle-v1](docs/spec/bundle-v1.md) and
[closing-receipt-v1](docs/spec/closing-receipt-v1.md).

To give someone a decision bundle for one of your answers, export it with your API key:
`sess.sessions.exportDecisionBundle(sessionId, eventId)` returns it exactly as Sess sent it.
`verifyDecisionBundle` checks it ([API](docs/api.md#owner-resources)).

## Show the link as a QR code

When the person is at a laptop and would answer on their phone, draw the link as a QR code, locally,
with no network call:

```ts
import { printQr, qr } from '@sess.si/sdk/qr';

const link = 'https://sess.si/s/synthetic-link'; // the link sess.ask() returned
console.log(link);
printQr(link); // prints "Scan to answer on your phone" and the code, on an interactive terminal only
const svg = qr(link, { format: 'svg' }); // also 'png' (bytes) and 'terminal' (text)
```

It suits a screen away from the person's phone: a desktop chat window, a dashboard, a kiosk, print.
Sess never shows or sends the code. `printQr` prints nothing without a TTY, in CI (`CI` set), in
production (`NODE_ENV=production`), with `--no-qr` or with `{ qr: false }`, and draws without colour under
`NO_COLOR`. The code is the private link in another form: anyone who scans it can answer,
and in diagnostic logs it lets whoever can read those logs answer too.

## Runtime and imports

Supported: maintained Node 22 releases at or above 22.14, and Node 24 (recommended).
TypeScript consumer declarations target 5.9 and current stable. JavaScript consumers need no compiler.
The package contains one ESM build. CommonJS applications use `await import('@sess.si/sdk')`, as in the
[CommonJS example](examples/commonjs.cjs); synchronous `require` is not a supported contract.

Entry points are `@sess.si/sdk`, `@sess.si/sdk/receipts`, `@sess.si/sdk/webhooks` and `@sess.si/sdk/qr`. Importing or constructing
the SDK does not contact a service, start a server, read credential files or log data.

## Errors and retries

Errors are `SessError` with stable `kind`, API `code`, `status`, `requestId`, `attempts` and write
`outcome` fields when applicable. Server bodies and request secrets are omitted from default errors.

Session creation is attempted once. An unknown outcome may mean a Session exists whose private
URL was lost. Never automatically create again. If a valid creation body arrived with defective
headers, explicitly inspect `error.getRecoveryResult()` and protect that capability.

Publish and complete require a strong quoted `ifMatch`. Persist the body, original ETag and explicit
`idempotencyKey` before a durable write. Internal retries retain those values and the same resolved
credential. A 409 or 412 is returned to the caller; the SDK never refreshes an ETag to force a write.

## Direct HTTP remains supported

The same create operation is available without the SDK:

```sh
curl --request POST https://api.sess.si/v1/sessions \
  --header "Authorization: Bearer $SESS_API_KEY" \
  --header 'Content-Type: application/json' \
  --data-binary @interaction.json
```

Here `interaction.json` contains the same `{ "interaction": ... }` request body. The response
contains a private human URL; protect terminal output and disable request tracing. The complete
contract is served at [OpenAPI](https://api.sess.si/openapi.json).

## Guides

- [API reference](docs/api.md): supported operations, validated responses, options and errors.
- [Integration](docs/integration.md): authoring, lifecycle, validation, durability and future boundaries.
- [Security](docs/security.md) and [receipt example](examples/receipt-verification.ts).
- [Webhooks](docs/webhooks.md) and [Node receiver with a durable-inbox boundary](examples/webhook-receiver.ts).
- [Compatibility](docs/compatibility.md), [migrating to the registry package](docs/migration.md) and [release runbook](docs/releasing.md).
- [Plain-Node quickstart](examples/quickstart-node/README.md): a complete program, from the first call to the verified answer.

Sess renders the page the person sees; this SDK has no appearance settings.

[Contribute](CONTRIBUTING.md) · [Security reporting](SECURITY.md) · [Apache-2.0](LICENSE)
