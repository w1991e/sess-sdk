// Real, validating MCP clients over Streamable HTTP, in the
// three client and protocol configurations hosts use, five cases each. Every connection lists the
// tools before it calls one, so the client validates each result's structuredContent against the
// listed output schema, as a host does; a test that calls the handler directly cannot see a result
// its own schema refuses (the first read of an active public Ask or inbox, -32602, before the
// strict declaration of `link.start`). The stdio row is tests/answer-stdio.test.ts. Synthetic
// principals, fake Sess runtimes and links on loopback; nothing leaves this machine.
import { chmodSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Ajv } from 'ajv';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ANSWER_SCOPE, PUBLIC_LINK_NOTE } from '../src/answer-words.js';
import { TOOL_NAMES, answerResultSchema } from '../src/tools.js';
import { recordCheckingAvailable, verifyingAvailable } from '../src/verify.js';

// Changed expectation (sess_verify): a hosted grant also lists sess_verify (no scope of its own)
// when the installed SDK has checkReceiptFile (the pinned 0.12.1 has it; 0.11.0 has none).
// Changed expectation (sess-mcp-tools/14): and sess_verify_record after it where the installed SDK
// has checkReceiptFile's archivalRecord option (the pinned 0.12.1 has it).
const VERIFY = [
  ...(verifyingAvailable() ? ['sess_verify'] : []),
  ...(recordCheckingAvailable() ? ['sess_verify_record'] : []),
];
import { FakeLink, FakePublicLink, MemoryAnswerBackend, checkFile } from './answer-fakes.js';
import { ANSWER_1, ROUND_1, tempDir } from './helpers.js';
import {
  PRINCIPALS,
  SCOPE,
  legacyV1Client,
  legacyV2Client,
  modernClient,
  startHttp,
  toolPayload,
  type Harness,
} from './http-helpers.js';

type Result = { content?: unknown; structuredContent?: unknown; isError?: unknown };
interface Connected {
  version: string | undefined;
  listTools(): Promise<{ tools: { name: string }[] }>;
  callTool(params: { name: string; arguments: Record<string, unknown> }): Promise<Result>;
  close(): Promise<void>;
}

const TOKEN = 'mcp-token-alice';
const CONFIGURATIONS: { label: string; protocol: string; connect(url: URL): Promise<Connected> }[] = [
  {
    label: 'Streamable HTTP, SDK 1.32.1',
    protocol: '2025-11-25',
    connect: async (url) => {
      const { client, transport } = await legacyV1Client(url, TOKEN);
      return {
        version: transport.protocolVersion,
        listTools: () => client.listTools(),
        callTool: (params) => client.callTool(params) as Promise<Result>,
        close: () => client.close(),
      };
    },
  },
  {
    label: 'Streamable HTTP, client 2.4.0 default',
    protocol: '2025-11-25',
    connect: async (url) => {
      const client = await legacyV2Client(url, TOKEN);
      return {
        version: client.getNegotiatedProtocolVersion(),
        listTools: () => client.listTools(),
        callTool: (params) => client.callTool(params) as Promise<Result>,
        close: () => client.close(),
      };
    },
  },
  {
    label: 'Streamable HTTP, client 2.4.0 pinned',
    protocol: '2026-07-28',
    connect: async (url) => {
      const client = await modernClient(url, TOKEN);
      return {
        version: client.getNegotiatedProtocolVersion(),
        listTools: () => client.listTools(),
        callTool: (params) => client.callTool(params) as Promise<Result>,
        close: () => client.close(),
      };
    },
  },
];

let dir: ReturnType<typeof tempDir>;
let harness: Harness | undefined;
const open: Connected[] = [];
beforeEach(() => {
  dir = tempDir();
});
afterEach(async () => {
  for (const c of open.splice(0)) await c.close().catch(() => undefined);
  await harness?.close();
  harness = undefined;
  dir.cleanup();
});

/** A hosted connection whose grant holds `scopes`, with the hosted-style answer store. */
async function hosted(link: FakeLink | FakePublicLink, scopes: string[]): Promise<Harness> {
  harness = await startHttp({
    overrides: {
      authenticate: (request) => {
        const token = request.headers.get('authorization')?.replace(/^Bearer /, '');
        if (token !== TOKEN) return undefined;
        // With the inbox scope, so the six base tools stay listed whole (catalog.test.ts holds the
        // inbox's own visibility).
        const { sessCredential, ...rest } = { ...PRINCIPALS[token]!, scopes: [...scopes, 'sess:inboxes'] };
        return { ...rest, credential: () => sessCredential };
      },
      answerStore: (binding) => backend.view(binding),
      createLinks: () => link.operations(),
    },
  });
  return harness;
}
let backend: MemoryAnswerBackend;
beforeEach(() => {
  backend = new MemoryAnswerBackend();
});

/** Connects, checks the negotiated revision and lists the tools: the client now validates results. */
async function connect(
  config: (typeof CONFIGURATIONS)[number],
  url: URL,
): Promise<{ client: Connected; listed: string[] }> {
  const client = await config.connect(url);
  open.push(client);
  expect(client.version).toBe(config.protocol);
  const listed = (await client.listTools()).tools.map((t) => t.name);
  return { client, listed };
}

const structured = (result: Result) => result.structuredContent as Record<string, any>;
const DATA = { note: 'fine' };
const answerArgs = (href: string) => ({ link: href, revision: 1, action: 'approve', data: DATA });

/**
 * Reads, answers with its acknowledgment lost, then (Keep failing once) recovers on a new
 * connection by the identical call, and checks the file the client saves. `privateOf` is where the
 * accepted answer lives (the link itself, or a public link's one exchange).
 */
async function answerThrough(
  config: (typeof CONFIGURATIONS)[number],
  url: URL,
  href: string,
  publicKind: boolean,
  lose: () => void,
  privateOf: () => FakeLink,
  question: () => string,
): Promise<void> {
  const first = await connect(config, url);
  expect(first.listed).toEqual([...TOOL_NAMES, 'sess_read_link', 'sess_answer', ...VERIFY]);
  const read = await first.client.callTool({ name: 'sess_read_link', arguments: { link: href } });
  expect(read.isError).toBeFalsy();
  const link = structured(read).link;
  expect(link).toMatchObject({ state: 'active', revision: 1 });
  if (publicKind) expect(link.start).toBe(PUBLIC_LINK_NOTE);
  else expect(link).not.toHaveProperty('start');

  // The owner's explicit, typed answer; its acknowledgment is lost.
  lose();
  const lost = await first.client.callTool({ name: 'sess_answer', arguments: answerArgs(href) });
  expect(lost.isError).toBe(true);
  expect(toolPayload(lost).error.code).toBe('OUTCOME_UNKNOWN');
  await first.client.close();

  // A new connection lists again; Keep fails once, so the identical call reports the file pending.
  const exchange = privateOf();
  expect(exchange.events).toHaveLength(1);
  exchange.keepFails = true;
  const second = await connect(config, url);
  expect(second.listed).toContain('sess_answer');
  const pending = await second.client.callTool({ name: 'sess_answer', arguments: answerArgs(href) });
  expect(pending.isError).toBeFalsy();
  expect(structured(pending).answer).toMatchObject({
    outcome: 'accepted',
    file: { status: 'pending' },
    file_returned: false,
  });
  exchange.keepFails = false;
  const done = await second.client.callTool({ name: 'sess_answer', arguments: answerArgs(href) });
  expect(done.isError).toBeFalsy();
  const answer = structured(done).answer;
  expect(answer).toMatchObject({
    outcome: 'accepted',
    revision: 1,
    action: 'approve',
    file_verified: true,
    file_returned: true,
    file: { status: 'returned' },
  });
  // The host saves the returned file, owner-only, and checks it against this decision.
  const saved = join(dir.path, 'kept.json');
  writeFileSync(saved, answer.file.content, { mode: 0o600 });
  chmodSync(saved, 0o600);
  expect(
    checkFile(readFileSync(saved, 'utf8'), {
      questionDigest: question(),
      clientEventId: answer.client_event_id,
      request: { revision: 1, action_id: 'approve', data: DATA },
    }),
  ).toHaveProperty('receipt');
  // One accepted answer, whatever the retries.
  expect(exchange.events).toHaveLength(1);
}

for (const config of CONFIGURATIONS)
  describe(`${config.label} (${config.protocol}): a validating client that lists the tools first`, () => {
    it('1. creates, shows the link before waiting, verifies the signed answer and completes', async () => {
      const h = await hosted(new FakeLink(), [SCOPE, ANSWER_SCOPE]);
      const { client } = await connect(config, h.url);
      const created = await client.callTool({ name: 'sess_request', arguments: { interaction: ROUND_1 } });
      expect(created.isError).toBeFalsy();
      const fake = h.fakes['sess-cred-alice']!;
      const interaction = structured(created).interaction;
      expect(interaction.humanUrl).toBe(fake.humanUrl);
      expect((created.content as { text: string }[])[0]!.text).toContain(fake.humanUrl);
      const eventId = fake.answerSigned(ANSWER_1.data, ANSWER_1.action_id);
      const answered = await client.callTool({
        name: 'sess_response',
        arguments: { handle: interaction.handle, revision: 1, wait_ms: 0 },
      });
      expect(answered.isError).toBeFalsy();
      expect(structured(answered).interaction.response).toMatchObject({ eventId, verified: true });
      const done = await client.callTool({
        name: 'sess_complete',
        arguments: { handle: interaction.handle, expected_revision: 1, response_event_id: eventId },
      });
      expect(structured(done).interaction.state).toBe('completed');
    });

    it('2. without the answer scope: sess_answer is not listed, and a direct call is refused with no link access', async () => {
      const link = new FakeLink();
      const h = await hosted(link, [SCOPE]);
      const { client, listed } = await connect(config, h.url);
      expect(listed).toEqual([...TOOL_NAMES, ...VERIFY]);
      const refused = await client.callTool({ name: 'sess_read_link', arguments: { link: link.href } });
      expect(refused.isError).toBe(true);
      expect(toolPayload(refused).error.code).toBe('NOT_ALLOWED');
      expect(link.reads + link.sends + link.keeps).toBe(0);
    });

    it('3. a private link: read, answer, lost reply, Keep failing once, reconnect, identical retry, saved file', async () => {
      const link = new FakeLink();
      const h = await hosted(link, [SCOPE, ANSWER_SCOPE]);
      await answerThrough(
        config,
        h.url,
        link.href,
        false,
        () => (link.nextSend = 'drop_ack'),
        () => link,
        () => link.question(),
      );
    });

    for (const [n, kind, name] of [
      [4, 'ask', 'an active public Ask'],
      [5, 'address', 'an active inbox'],
    ] as const)
      it(`${n}. ${name}: the read validates with its start note; the answer starts one exchange and continues there`, async () => {
        const link = new FakePublicLink(kind);
        const h = await hosted(link, [SCOPE, ANSWER_SCOPE]);
        const only = () => {
          expect(link.children.size).toBe(1);
          return [...link.children.values()][0]!;
        };
        await answerThrough(
          config,
          h.url,
          link.href,
          true,
          () => (link.nextStart = 'drop_ack'),
          only,
          () => link.card.question(),
        );
        expect(link.children.size).toBe(1);
        expect(link.keeps).toBe(0);
        // After the public acceptance, a read of the public link continues in the private exchange,
        // validated, without the start note and without naming the exchange's link.
        const { client } = await connect(config, h.url);
        const asked = link.asked.length;
        const again = await client.callTool({ name: 'sess_read_link', arguments: { link: link.href } });
        expect(again.isError).toBeFalsy();
        expect(structured(again).link).toMatchObject({ state: 'waiting', revision: 1 });
        expect(structured(again).link).not.toHaveProperty('start');
        expect(link.asked.slice(asked)).toEqual([{ at: 'private', op: 'read' }]);
        expect(JSON.stringify(again)).not.toContain(only().href.split('/').pop()!);
        expect(link.reads).toBe(1);
      });
  });

// The exact schema: what this release returns. The tools declare it open (openResult), where `start` is
// a note whose words a later release may change.
describe('the exact result of a read has the approved note and nothing else', () => {
  const validate = new Ajv({ strict: false }).compile(answerResultSchema);
  const read = (extra: Record<string, unknown> = {}) => ({
    link: { state: 'active', revision: 1, actions: [], note: 'n', ...extra },
  });

  it('accepts a read with no start, or with exactly the approved public-link note', () => {
    expect(validate(read())).toBe(true);
    expect(validate(read({ start: PUBLIC_LINK_NOTE }))).toBe(true);
  });

  it('refuses another note, another type and any member it does not declare', () => {
    for (const bad of [
      { start: 'Answering this link starts your own exchange.' },
      { start: `${PUBLIC_LINK_NOTE} ` },
      { start: '' },
      { start: 1 },
      { start: null },
      { start: [PUBLIC_LINK_NOTE] },
      { start: { text: PUBLIC_LINK_NOTE } },
      { door: 'public' },
      { private_link: 'x' },
    ])
      expect(validate(read(bad)), JSON.stringify(bad)).toBe(false);
    expect(validate({ ...read(), start: PUBLIC_LINK_NOTE })).toBe(false);
  });

  // As signed: the read relays one member of the link's help, `what`; the schema
  // declares it alone and admits no other.
  it('declares help with `what` alone', () => {
    expect(validate(read({ help: { what: 'A question for you.' } }))).toBe(true);
    expect(validate(read({ help: {} }))).toBe(true);
    for (const member of ['answer', 'wait', 'keep', 'tools', 'guide', 'skill', 'start', 'sess_uses'])
      expect(validate(read({ help: { what: 'w', [member]: 'x' } })), member).toBe(false);
    expect(validate(read({ help: { what: 1 } }))).toBe(false);
  });

  it('declares agent_result: its three statuses, never signed or trusted, the card within Sess’s limits', () => {
    const given = (result: unknown, extra: Record<string, unknown> = {}) =>
      read({ agent_result: { status: 'given', signed: false, trusted: false, result, note: 'n', ...extra } });
    const row = { label: 'l'.repeat(24), value: 'v'.repeat(200) };
    const full = { title: 't'.repeat(60), text: 't'.repeat(280), rows: Array(8).fill(row) };
    for (const status of ['none', 'not_available'])
      expect(validate(read({ agent_result: { status, note: 'n' } }))).toBe(true);
    expect(validate(given({ title: 'T' }))).toBe(true);
    expect(validate(given(full))).toBe(true);
    for (const bad of [
      given(full, { signed: true }),
      given(full, { trusted: true }),
      given(full, { receipt: 'x' }),
      given({ ...full, title: 't'.repeat(61) }),
      given({ ...full, text: 't'.repeat(281) }),
      given({ ...full, rows: Array(9).fill(row) }),
      given({ ...full, rows: [] }),
      given({ title: 'T', status: 'done' }),
      read({ agent_result: { status: 'unknown', note: 'n' } }),
      read({ agent_result: { status: 'none' } }),
      read({ result: { title: 'T' } }),
    ])
      expect(validate(bad), JSON.stringify(bad).slice(0, 120)).toBe(false);
  });
});
