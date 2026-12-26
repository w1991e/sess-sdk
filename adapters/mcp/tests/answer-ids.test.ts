// The Session ID beside the event ID (sess-mcp-tools/14, unreleased). Every receipt-checked answer a
// result returns names its receipt with both: one person's answer (sess_response, sess_complete),
// each group respondent's and each inbox answer. With the two, a connection that may read receipts
// takes that one decision's bundle from sess_receipts, with no list. Neither is authority: without the
// receipts permission, for a pair that is not one receipt, and for a restricted record, the export is
// refused as it was before, and a withheld answer returns neither. Synthetic data only.
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { SessError, type AcceptedResponse } from '@sess.si/sdk';
import { Ajv } from 'ajv';
import { afterEach, describe, expect, it } from 'vitest';
import type {
  AskOperations,
  InboxAnswerRecord,
  InboxOperations,
  InboxRecord,
  SessClient,
} from '../src/operations.js';
import { RECEIPTS_NOTES, RECEIPTS_SCOPE, RECEIPT_MESSAGES } from '../src/receipt-words.js';
import { evidenceReads } from '../src/receipts.js';
import { createSessMcpServer } from '../src/server.js';
import { TOOL_CATALOG } from '../src/tools.js';
import {
  ANSWER_1,
  API_KEY,
  FakeSess,
  ORIGIN,
  ROUND_1,
  SESSION_ID,
  acceptingVerifier,
  clientFor,
  env,
  tempDir,
} from './helpers.js';
import { SCOPE, modernClient, startHttp, toolPayload, type Harness } from './http-helpers.js';

const id = (prefix: string, n: number) => `${prefix}_${String(n).padStart(26, '0')}`;
const ASK = id('ask', 1);
const INBOX = 'friday-topics';
/** The one question both the group and the inbox ask, as the tools take it and as Sess stores it. */
const QUESTION = {
  question: 'What should we cover?',
  fields: [{ name: 'topic', label: 'Topic', type: 'text' }],
};
const STORED = {
  mode: 'interactive',
  title: 'What should we cover?',
  source: {
    kind: 'sess_surface',
    components: [
      {
        type: 'field',
        name: 'topic',
        label: 'Topic',
        required: true,
        schema: { type: 'string' },
      },
    ],
  },
  actions: [{ id: 'submit', label: 'Send', intent: 'submit' }],
  response_policy: 'first',
};
type Answered = { sessionId: string; response: AcceptedResponse };
const answerOf = (n: number, topic: string): Answered => ({
  sessionId: id('ses', n),
  response: {
    event_id: id('evt', n),
    sequence: 1,
    revision: 1,
    action_id: 'submit',
    data: { topic },
    actor: { assurance: 'link_holder' },
    accepted_at: '2026-12-26T09:00:00.000Z',
    receipt: 'aaaa.bbbb.cccc',
  } as AcceptedResponse,
});
const GROUP = [answerOf(11, 'Moles'), answerOf(12, 'Acids')];
const POSTED = [answerOf(21, 'Titration'), answerOf(22, 'Bonding')];

const unused = async (): Promise<never> => {
  throw new Error('not used here');
};
const respondents: AskOperations = {
  create: async () => ({
    askId: ASK,
    link: `${ORIGIN}/n/${'g'.repeat(43)}`,
    expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
    max: 2,
  }),
  retrieve: async () => ({
    data: {
      id: ASK,
      status: 'closed',
      closed_by: 'max',
      closed_at: '2026-12-26T09:00:00.000Z',
      max: 2,
      action_expires_at: new Date(Date.now() + 3_600_000).toISOString(),
      counts: { started: 2, answered: 2, completed: 2, refused: { full: 0, paused: 0 } },
      sessions: GROUP.map(({ sessionId, response }) => ({
        id: sessionId,
        status: 'completed',
        started_at: '2026-12-26T08:59:00.000Z',
        completed_at: response.accepted_at,
        responses: [structuredClone(response)],
      })),
      next_cursor: null,
    } as never,
  }),
};
const inbox = {
  id: id('tgt', 1),
  name: INBOX,
  address: `https://sess.test/a/${INBOX}`,
  status: 'active',
  interaction: structuredClone(STORED),
  started: 2,
  created_at: '2026-12-26T08:00:00.000Z',
  retired_at: null,
} as InboxRecord;
const inboxes: InboxOperations = {
  create: unused,
  list: async () => ({ inboxes: [structuredClone(inbox)], next_cursor: null }),
  retrieve: async () => structuredClone(inbox),
  read: async () => ({
    inbox_id: inbox.id,
    submissions: POSTED.map(
      ({ sessionId, response }) =>
        ({
          session_id: sessionId,
          status: 'completed',
          started_at: '2026-12-26T08:59:00.000Z',
          completed_at: response.accepted_at,
          response: { ...structuredClone(response), acknowledged_at: null },
        }) as InboxAnswerRecord,
    ),
    next_cursor: null,
  }),
  ack: unused,
  share: unused,
  pause: unused,
  retire: unused,
  checkNames: unused,
};

/**
 * Sess's evidence side for one workspace: the bundle of each decision it holds, on that decision's own
 * exchange, 404 for any other pair, 403 without the receipts permission and 409 for a restricted
 * record. Every request is recorded. Its refusals carry a marker, which no result may relay.
 */
class Bundles {
  seen: string[] = [];
  held = new Map<string, unknown>();
  permitted = true;
  restricted = new Set<string>();
  static of = ({ sessionId, response }: Answered) => ({
    type: 'sess.decision-bundle',
    version: 1,
    session_id: sessionId,
    event_id: response.event_id,
    receipt: 'header.payload.signature',
    decision: { action: response.action_id, data: response.data },
  });
  hold(answer: Answered): void {
    this.held.set(`${answer.sessionId}/${answer.response.event_id}`, Bundles.of(answer));
  }
  fetch = (async (input: string | URL, init: RequestInit = {}) => {
    const { pathname } = new URL(String(input));
    this.seen.push(`${init.method ?? 'GET'} ${pathname}`);
    const json = (status: number, body: unknown) =>
      new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
    const refused = (status: number, code: string, reason?: string) =>
      json(status, {
        error: {
          code,
          message: `Sess-side text about ${pathname}`,
          request_id: 'req_1',
          ...(reason ? { reason } : {}),
        },
      });
    if (!this.permitted) return refused(403, 'ACTION_NOT_ALLOWED', 'receipts_permission_required');
    // A receipt's own status: 200, also while it is restricted.
    const own = /^\/v1\/evidence\/records\/(evt_\w+)$/.exec(pathname)?.[1];
    if (own && [...this.held.keys()].some((k) => k.endsWith(`/${own}`)))
      return json(200, { event_id: own, status: this.restricted.has(own) ? 'restricted' : 'available' });
    const pair = /^\/v1\/sessions\/(ses_\w+)\/events\/(evt_\w+)\/bundle$/.exec(pathname);
    const held = pair ? this.held.get(`${pair[1]}/${pair[2]}`) : undefined;
    if (held === undefined) return refused(404, 'NOT_FOUND');
    return this.restricted.has(pair![2]!) ? refused(409, 'EVIDENCE_RESTRICTED') : json(200, held);
  }) as typeof fetch;
}

/** One client over the fakes; `genuine: false` makes every receipt check fail. */
function clientOf(fake: FakeSess, bundles: Bundles, genuine = true): SessClient {
  const one = acceptingVerifier(fake);
  const byId = new Map([...GROUP, ...POSTED].map((a) => [a.sessionId, a]));
  const base = clientFor(fake)({ apiKey: API_KEY, origin: ORIGIN } as never);
  return {
    ...base,
    sessions: {
      ...base.sessions,
      create: base.sessions.create.bind(base.sessions),
      waitForResponse: base.sessions.waitForResponse.bind(base.sessions),
      publish: base.sessions.publish.bind(base.sessions),
      complete: base.sessions.complete.bind(base.sessions),
      retrieveSurface: base.sessions.retrieveSurface!.bind(base.sessions),
      retrieve: (async (sessionId: string, ...rest: unknown[]) => {
        const held = byId.get(sessionId);
        return held
          ? { data: { id: sessionId, revision: 1, responses: [structuredClone(held.response)] } }
          : (base.sessions.retrieve as (...a: unknown[]) => unknown).call(base.sessions, sessionId, ...rest);
      }) as unknown as SessClient['sessions']['retrieve'],
    },
    receipts: {
      verifyResponse: (async (args: Answered, ...rest: unknown[]) => {
        if (!genuine) throw new SessError('receipt_verification', 'no', { code: 'RECORD_BINDING_MISMATCH' });
        if (!byId.has(args.sessionId)) return (one as (...a: unknown[]) => unknown)(args, ...rest);
        return {
          claims: {},
          response: args.response,
          surface: { id: args.sessionId, revision: 1, interaction: STORED, response_schema: {} },
        };
      }) as unknown as SessClient['receipts']['verifyResponse'],
    },
    respondents,
    inboxes,
    evidence: evidenceReads({ apiKey: API_KEY, baseUrl: ORIGIN }, bundles.fetch),
  };
}

let h: Harness | undefined;
let dir: ReturnType<typeof tempDir> | undefined;
afterEach(async () => {
  await h?.close();
  h = undefined;
  dir?.cleanup();
  dir = undefined;
});

const ajv = new Ajv({ strict: false });
const OUTPUTS = new Map<string, ReturnType<typeof ajv.compile>>(
  TOOL_CATALOG.map(({ tool }) => [tool.name, ajv.compile(tool.outputSchema as object)]),
);
type Call = (name: string, args: Record<string, unknown>) => Promise<{ isError: boolean; payload: any }>;
interface Connection {
  fake: FakeSess;
  bundles: Bundles;
  call: Call;
  listed: () => Promise<string[]>;
}
const calling =
  (callTool: (request: { name: string; arguments: Record<string, unknown> }) => Promise<unknown>): Call =>
  async (name, args) => {
    const result = (await callTool({ name, arguments: args })) as {
      isError?: boolean;
      content: { text: string }[];
      structuredContent?: unknown;
    };
    if (result.isError) return { isError: true, payload: toolPayload(result) };
    const validate = OUTPUTS.get(name)!;
    expect(validate(result.structuredContent), `${name} ${JSON.stringify(validate.errors)}`).toBe(true);
    return { isError: false, payload: result.structuredContent };
  };

async function hosted(scopes: string[], genuine = true): Promise<Connection> {
  const fake = new FakeSess();
  const bundles = new Bundles();
  h = await startHttp({
    overrides: {
      authenticate: () => ({
        workspaceId: fake.workspace,
        principalId: 'usr_alice',
        clientId: 'https://host-one.test/client.json',
        grantId: 'grt_alice_one',
        grantGeneration: 'gen_1',
        scopes: [...scopes, 'sess:inboxes'],
        credential: () => API_KEY,
      }),
      createClient: () => clientOf(fake, bundles, genuine),
      receipts: true,
    },
  });
  const client = await modernClient(h.url, 'mcp-token-alice');
  return {
    fake,
    bundles,
    call: calling((request) => client.callTool(request)),
    listed: async () => (await client.listTools()).tools.map((t) => t.name),
  };
}

async function local(): Promise<Connection> {
  dir = tempDir();
  const fake = new FakeSess();
  const bundles = new Bundles();
  const { connect } = createSessMcpServer({
    env: env(dir.path),
    createClient: () => clientOf(fake, bundles),
  });
  const [c, s] = InMemoryTransport.createLinkedPair();
  await connect(s);
  const client = new Client({ name: 'test-client', version: '0.0.0' });
  await client.connect(c);
  return {
    fake,
    bundles,
    call: calling((request) => client.callTool(request)),
    listed: async () => (await client.listTools()).tools.map((t) => t.name),
  };
}

type Ids = { session_id: string; eventId: string; data: unknown };
/** One person's answer, read with sess_response. */
async function onePerson({ fake, call }: Connection): Promise<{ answer: Ids; args: object }> {
  const { payload } = await call('sess_request', { interaction: ROUND_1 });
  fake.answer(ANSWER_1.data, ANSWER_1.action_id);
  const args = { handle: payload.interaction.handle, revision: 1 };
  const read = await call('sess_response', args);
  return { answer: read.payload.interaction?.response, args };
}
const groupAnswers = async ({ call }: Connection): Promise<Ids[]> => {
  const { payload } = await call('sess_ask', { ...QUESTION, respondents: { max: 2 } });
  const read = await call('sess_response', { handle: payload.interaction.handle, revision: 1 });
  expect(read.isError, JSON.stringify(read.payload)).toBe(false);
  return read.payload.interaction.ask.respondents.map((r: { response: Ids }) => r.response);
};
const inboxAnswers = async ({ call }: Connection): Promise<Ids[]> => {
  const { payload } = await call('sess_response', { inbox: INBOX });
  return payload.answers.map((a: { response: Ids }) => a.response);
};
const bundleOf = ({ call }: Connection, answer: Pick<Ids, 'session_id' | 'eventId'>) =>
  call('sess_receipts', { operation: 'bundle', session_id: answer.session_id, event_id: answer.eventId });
const ID = /\b(?:ses|evt)_\w/;

describe('a receipt-checked answer names its receipt with its Session ID and its event ID', () => {
  it('one person: sess_response answered, sess_complete and the completed read carry the same two', async () => {
    const c = await hosted([SCOPE]);
    const { answer, args } = await onePerson(c);
    expect(answer).toMatchObject({ eventId: id('evt', 1), session_id: SESSION_ID });
    const done = await c.call('sess_complete', {
      handle: (args as { handle: string }).handle,
      expected_revision: 1,
      response_event_id: answer.eventId,
    });
    expect(done.payload.interaction).toMatchObject({ state: 'completed', response: answer });
    const again = await c.call('sess_response', { ...args });
    expect(again.payload.interaction).toMatchObject({ state: 'completed', response: answer });
  });

  it('each respondent of a group, and each inbox answer, carries its own', async () => {
    const c = await hosted([SCOPE]);
    const pairs = (answers: Ids[]) => answers.map((a) => [a.session_id, a.eventId]);
    const expected = (answers: Answered[]) => answers.map((a) => [a.sessionId, a.response.event_id]);
    expect(pairs(await groupAnswers(c))).toEqual(expected(GROUP));
    expect(pairs(await inboxAnswers(c))).toEqual(expected(POSTED));
  });
});

describe('the two IDs of an answer take its decision bundle directly', () => {
  const held = {
    'one person': async (c: Connection) => (await onePerson(c)).answer,
    'one group respondent': async (c: Connection) => (await groupAnswers(c))[1]!,
    'one inbox answer': async (c: Connection) => (await inboxAnswers(c))[1]!,
  };
  it.each(Object.entries(held))('%s: exactly that decision, one request and no list', async (_l, read) => {
    const c = await hosted([SCOPE, RECEIPTS_SCOPE]);
    const one = { sessionId: SESSION_ID, response: { ...GROUP[0]!.response, event_id: id('evt', 1) } };
    for (const answer of [...GROUP, ...POSTED]) c.bundles.hold(answer);
    c.bundles.hold({ ...one, response: { ...one.response, data: ANSWER_1.data } });
    const answer = await read(c);
    // Reading the answer asked for no receipt.
    expect(c.bundles.seen).toEqual([]);
    const { isError, payload } = await bundleOf(c, answer);
    expect(isError).toBe(false);
    expect(payload).toMatchObject({ operation: 'bundle', state: 'ok', coverage: 'one_decision' });
    expect(JSON.parse(payload.file.content)).toMatchObject({
      session_id: answer.session_id,
      event_id: answer.eventId,
      decision: { data: answer.data },
    });
    expect(c.bundles.seen).toEqual([`GET /v1/sessions/${answer.session_id}/events/${answer.eventId}/bundle`]);
  });
});

describe('an identifier confers no authority', () => {
  it('a Session ID with another exchange’s event ID: no bundle, and nothing of either is told', async () => {
    const c = await hosted([SCOPE, RECEIPTS_SCOPE]);
    for (const answer of [...GROUP, ...POSTED]) c.bundles.hold(answer);
    const [group] = await groupAnswers(c);
    const [posted] = await inboxAnswers(c);
    for (const mixed of [
      { session_id: group!.session_id, eventId: posted!.eventId },
      { session_id: posted!.session_id, eventId: group!.eventId },
    ]) {
      const { payload } = await bundleOf(c, mixed);
      expect(payload).toEqual({
        operation: 'bundle',
        state: 'not_found',
        note: RECEIPTS_NOTES.bundleNotFound,
        code: 'NOT_FOUND',
      });
      const text = JSON.stringify(payload);
      for (const told of ['Moles', 'Titration', 'Sess-side']) expect(text).not.toContain(told);
      expect(text).not.toMatch(ID);
    }
    // The connector asked Sess for exactly the pair given, and for nothing else.
    expect(c.bundles.seen).toHaveLength(2);
  });

  it('a Session ID alone is not an argument of any tool that reads by it', async () => {
    const c = await hosted([SCOPE, RECEIPTS_SCOPE]);
    const [answer] = await groupAnswers(c);
    for (const operation of ['bundle', 'status', 'pdf', 'list']) {
      const { isError, payload } = await c.call('sess_receipts', {
        operation,
        session_id: answer!.session_id,
      });
      expect(isError, operation).toBe(true);
      expect(payload.error.code, operation).toBe('INVALID_ARGUMENTS');
    }
    const read = await c.call('sess_response', { handle: answer!.session_id, revision: 1 });
    expect(read.isError).toBe(true);
    expect(c.bundles.seen).toEqual([]);
    // In the whole catalog, only the bundle takes one as an argument.
    const takes = TOOL_CATALOG.filter(
      ({ tool }) => 'session_id' in ((tool.inputSchema as { properties: object }).properties ?? {}),
    ).map(({ tool }) => tool.name);
    expect(takes).toEqual(['sess_receipts']);
  });

  it.each([
    ['hosted, without the receipts permission', () => hosted([SCOPE])],
    ['a local server, which never reads receipts', () => local()],
  ] as const)(
    '%s: the answer has both IDs, sess_receipts is not listed and is refused',
    async (_l, start) => {
      const c = await start();
      const { answer } = await onePerson(c);
      expect(answer).toMatchObject({ eventId: id('evt', 1), session_id: SESSION_ID });
      expect(await c.listed()).not.toContain('sess_receipts');
      const { isError, payload } = await bundleOf(c, answer);
      expect(isError).toBe(true);
      expect(payload.error).toEqual({
        code: 'NOT_ALLOWED',
        message: RECEIPT_MESSAGES.notAllowed,
        retryable: false,
      });
      expect(c.bundles.seen).toEqual([]);
    },
  );

  it('a permission Sess no longer grants: Sess refuses the export and the IDs change nothing', async () => {
    const c = await hosted([SCOPE, RECEIPTS_SCOPE]);
    c.bundles.permitted = false;
    const { answer } = await onePerson(c);
    const { isError, payload } = await bundleOf(c, answer);
    expect(isError).toBe(true);
    expect(payload.error).toEqual({
      code: 'NOT_ALLOWED',
      message: RECEIPT_MESSAGES.refused,
      retryable: false,
    });
    expect(c.bundles.seen).toHaveLength(1);
  });

  it('a restricted record stays restricted: its state, no file and no content', async () => {
    const c = await hosted([SCOPE, RECEIPTS_SCOPE]);
    c.bundles.hold(GROUP[0]!);
    c.bundles.restricted.add(GROUP[0]!.response.event_id);
    const [answer] = await groupAnswers(c);
    const { payload } = await bundleOf(c, answer!);
    expect(payload).toEqual({
      operation: 'bundle',
      state: 'restricted',
      note: RECEIPTS_NOTES.restricted,
      code: 'EVIDENCE_RESTRICTED',
    });
    expect(JSON.stringify(payload)).not.toMatch(/Moles|Sess-side/);
  });
});

describe('no identifier where no answer is released', () => {
  it('waiting: neither ID', async () => {
    const c = await hosted([SCOPE]);
    const { payload } = await c.call('sess_request', { interaction: ROUND_1 });
    expect(JSON.stringify(payload)).not.toMatch(ID);
    const read = await c.call('sess_response', {
      handle: payload.interaction.handle,
      revision: 1,
      wait_ms: 0,
    });
    expect(read.payload.interaction.state).toBe('waiting');
    expect(JSON.stringify(read.payload)).not.toMatch(ID);
  });

  it('a receipt that does not verify: refused with neither ID, for one person, a group and an inbox', async () => {
    const c = await hosted([SCOPE], false);
    const one = await c.call('sess_request', { interaction: ROUND_1 });
    c.fake.answer(ANSWER_1.data, ANSWER_1.action_id);
    const group = await c.call('sess_ask', { ...QUESTION, respondents: { max: 2 } });
    for (const args of [
      { handle: one.payload.interaction.handle, revision: 1 },
      { handle: group.payload.interaction.handle, revision: 1 },
      { inbox: INBOX },
    ]) {
      const { isError, payload } = await c.call('sess_response', args);
      expect(isError).toBe(true);
      expect(payload.error.code).toBe('VERIFICATION_FAILED');
      expect(JSON.stringify(payload)).not.toMatch(ID);
    }
  });

  it('a completed exchange whose answer is not returned again: no response, so neither ID', async () => {
    const c = await hosted([SCOPE]);
    const { answer, args } = await onePerson(c);
    await c.call('sess_complete', {
      handle: (args as { handle: string }).handle,
      expected_revision: 1,
      response_event_id: answer.eventId,
    });
    c.fake.purged = true;
    const { payload } = await c.call('sess_response', { ...args });
    expect(payload.interaction).toMatchObject({
      state: 'completed',
      response_unavailable: 'not_available',
    });
    expect(payload.interaction.response ?? null).toBeNull();
    expect(JSON.stringify(payload)).not.toMatch(ID);
  });
});
