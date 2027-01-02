import { chmodSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { Sess, SessError, type AcceptedResponse } from '@sess.si/sdk';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { AdapterError, stderrDiagnostics } from '../src/errors.js';
import { isUnsafeToolCall } from '../src/guard.js';
import {
  ANSWER_NOT_CHECKED_LINE,
  sdkClient,
  type AskOperations,
  type AskPage,
  type SessClient,
} from '../src/operations.js';
import { createSessMcpServer } from '../src/server.js';
import { TOOLS, resultSchema } from '../src/tools.js';
import { parseAskArgs, parseRequestArgs, type JsonObject } from '../src/validate.js';
import { VERSION } from '../src/version.js';
import { API_KEY, FakeSess, ORIGIN, ROUND_1, clientFor, env, tempDir } from './helpers.js';
import {
  FAKE_ASK_ID,
  FAKE_ASK_LINK,
  createFakeRuntime,
  type FakeRuntime,
} from '../../../tests/fixtures/fake-runtime.mjs';

/** The Ask (Sess P2-24(d)): sess_ask's Advanced `respondents`, read by sess_response. */
const ASK_ID = `ask_01JASK${'0'.repeat(20)}`;
const QUESTION = {
  question: 'End of class check',
  fields: [{ name: 'understood', label: 'Did it make sense?', type: 'choice', options: ['Yes', 'No'] }],
};

/** QUESTION's round one as each respondent's Session stores it, written out independently. */
const ROUND_ONE = {
  mode: 'interactive',
  title: 'End of class check',
  source: {
    kind: 'sess_surface',
    components: [
      {
        type: 'field',
        name: 'understood',
        label: 'Did it make sense?',
        required: true,
        schema: { type: 'string', enum: ['Yes', 'No'] },
      },
    ],
  },
  actions: [{ id: 'submit', label: 'Send', intent: 'submit' }],
  response_policy: 'first',
};
/** The same with Sess's "Your name" field (`respondents.name: true`), before the first field. */
const ROUND_ONE_NAMED = {
  ...ROUND_ONE,
  source: {
    kind: 'sess_surface',
    components: [
      {
        type: 'field',
        name: 'name',
        label: 'Your name',
        required: true,
        schema: { type: 'string', minLength: 1, maxLength: 40 },
      },
      ...ROUND_ONE.source.components,
    ],
  },
};
const HOUR = 3_600_000;

/**
 * An in-memory stand-in for the two SDK operations the adapter uses for an Ask:
 * `sess.ask({ ..., respondents })` and `sess.asks.retrieve`. The real SDK, against a synthetic
 * runtime that signs real receipts, is exercised at the end of this file.
 */
class FakeAsks implements AskOperations {
  inputs: JsonObject[] = [];
  reads = 0;
  // Synthetic and shorter than a real short-link token, so the tracked-source scan never flags it.
  link = 'https://app.sess.test/n/synthetic-link';
  page: AskPage = {
    status: 'open',
    closed_by: null,
    max: 3,
    action_expires_at: new Date(Date.now() + HOUR).toISOString(),
    counts: { started: 0, answered: 0, completed: 0, refused: { full: 0, paused: 0 } },
    sessions: [],
    next_cursor: null,
  };
  /** The interaction each respondent's Session stores (what verification returns as its surface). */
  stored = new Map<string, unknown>();
  roundOne: unknown = ROUND_ONE;
  /** The runtime's clock for reads (`meta.serverDate`); absent, the adapter uses its own. */
  serverDate: number | undefined;
  createFailure: SessError | undefined;
  onCreate: (() => void) | undefined;
  pageSize = 100;
  async create(input: JsonObject) {
    this.inputs.push(structuredClone(input));
    if (this.createFailure) throw this.createFailure;
    this.onCreate?.();
    return { askId: ASK_ID, link: this.link, expiresAt: this.page.action_expires_at, max: 3 };
  }
  /** When set, the read with this number (counted from the first) fails with this error. */
  readFailure: { read: number; error: unknown } | undefined;
  async retrieve(id: string, options: { cursor?: string } = {}) {
    this.reads++;
    expect(id).toBe(ASK_ID);
    if (this.readFailure?.read === this.reads) throw this.readFailure.error;
    const from = options.cursor ? Number(options.cursor) : 0;
    const sessions = this.page.sessions.slice(from, from + this.pageSize);
    const more = from + this.pageSize < this.page.sessions.length;
    return {
      data: {
        ...structuredClone(this.page),
        sessions,
        next_cursor: more ? String(from + this.pageSize) : null,
      },
      meta: this.serverDate === undefined ? {} : { serverDate: this.serverDate },
    };
  }
  start(): string {
    const id = `ses_01JRESP${String(this.page.sessions.length + 1).padStart(19, '0')}`;
    this.stored.set(id, structuredClone(this.roundOne));
    this.page.sessions.push({
      id,
      status: 'active',
      started_at: '2026-11-05T10:01:00.000Z',
      completed_at: null,
      responses: [],
    });
    this.page.counts.started++;
    if (this.page.sessions.length === this.page.max) {
      this.page.status = 'closed';
      this.page.closed_by = 'max';
    }
    return id;
  }
  answer(id: string, data: Record<string, unknown>): AcceptedResponse {
    const s = this.page.sessions.find((r) => r.id === id)!;
    const response = {
      event_id: `evt_${String(this.page.counts.answered + 1).padStart(26, '0')}`,
      sequence: 1,
      revision: 1,
      action_id: 'submit',
      data,
      actor: { assurance: 'link_holder' as const },
      accepted_at: '2026-11-05T10:02:00.000Z',
      receipt: 'aaaa.bbbb.cccc',
    };
    s.responses.push(response);
    s.status = 'completed';
    s.completed_at = response.accepted_at;
    this.page.counts.answered++;
    this.page.counts.completed++;
    return response;
  }
}

type Verify = SessClient['receipts']['verifyResponse'];
/**
 * Accepts what the fake runtime holds for that Session and returns its stored surface, as the
 * SDK's verifyResponse does after checking the receipt (receipt cryptography itself is the SDK's).
 */
function verifierFor(asks: FakeAsks, calls: string[] = []): Verify {
  return (async ({ sessionId, response }: { sessionId: string; response: AcceptedResponse }) => {
    calls.push(sessionId);
    const held = asks.page.sessions.find((s) => s.id === sessionId);
    if (!held?.responses.some((r) => r.event_id === response.event_id))
      throw new SessError('receipt_verification', 'not held', { code: 'RECORD_BINDING_MISMATCH' });
    return {
      claims: {},
      response,
      surface: { id: sessionId, revision: 1, interaction: asks.stored.get(sessionId), response_schema: {} },
    };
  }) as unknown as Verify;
}

let dir: ReturnType<typeof tempDir>;
beforeEach(() => {
  dir = tempDir();
});
afterEach(() => dir.cleanup());

async function connect(asks: FakeAsks | undefined, verify?: Verify, lines: string[] = []) {
  const fake = new FakeSess();
  let secrets: () => readonly string[] = () => [];
  const base = clientFor(fake);
  const created = createSessMcpServer({
    env: env(dir.path),
    createClient: (config) => ({
      ...base(config),
      ...(verify ? { receipts: { verifyResponse: verify } } : {}),
      ...(asks ? { respondents: asks } : {}),
    }),
    diagnostics: stderrDiagnostics(
      (line) => lines.push(line),
      () => secrets(),
    ),
  });
  secrets = () => created.adapter.secrets();
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await created.connect(serverTransport);
  const client = new Client({ name: 'test-client', version: '0.0.0' });
  await client.connect(clientTransport);
  return { client, lines, fake, adapter: created.adapter };
}
const call = (client: Client, name: string, args: Record<string, unknown>) =>
  client.callTool({ name, arguments: args }) as Promise<{
    isError?: boolean;
    content: { type: string; text: string }[];
    structuredContent?: any;
  }>;
const errorOf = (result: { content: { text: string }[] }) => JSON.parse(result.content[0]!.text).error;

describe('sess_ask with respondents: the schema', () => {
  const ask = TOOLS.find((t) => t.name === 'sess_ask')!;
  it('takes respondents under Advanced, with max required and the SDK’s shape (no auto_complete: no tool continues one respondent)', () => {
    const schema = (ask.inputSchema as any).properties.respondents;
    expect(schema).toMatchObject({ type: 'object', additionalProperties: false, required: ['max'] });
    expect(schema.description).toMatch(/^Advanced: /);
    expect(Object.keys(schema.properties)).toEqual(['max', 'name', 'expires_in', 'respondent_expires_in']);
    expect(schema.properties.max).toMatchObject({ type: 'integer', minimum: 2 });
    for (const key of ['name', 'expires_in', 'respondent_expires_in'])
      expect(schema.properties[key].description, key).toMatch(/^Advanced: /);
    expect((ask.inputSchema as any).required).toEqual(['question', 'fields']);
  });

  it('leaves sess_request exactly as it was: no respondents, no Ask in its result', () => {
    const request = TOOLS.find((t) => t.name === 'sess_request')!;
    expect(Object.keys((request.inputSchema as any).properties)).toEqual(['interaction', 'expires_in']);
    const out = (request.outputSchema as any).properties.interaction.properties;
    expect(out.ask).toBeUndefined();
    // Changed expectation: the declared state names its values in words; the exact one lists them.
    expect(out.state.description).not.toContain('closed');
    expect(resultSchema.properties.interaction.properties.state.enum).not.toContain('closed');
    expect(() => parseRequestArgs({ interaction: ROUND_1, respondents: { max: 3 } })).toThrow(AdapterError);
  });

  it('parses respondents to the create body, only what was given; without respondents nothing changes', () => {
    expect(parseAskArgs({ ...QUESTION, respondents: { max: 20 } }).ask!.body).toEqual({
      respondents: { max: 20 },
    });
    expect(
      parseAskArgs({
        ...QUESTION,
        respondents: { max: 20, name: true, expires_in: 3600, respondent_expires_in: 600 },
      }).ask!.body,
    ).toEqual({ respondents: { max: 20, name: true }, expires_in: 3600, respondent_expires_in: 600 });
    const plain = parseAskArgs(QUESTION);
    expect(Object.keys(plain)).toEqual(['interaction']);
    expect(parseAskArgs({ ...QUESTION, respondents: { max: 2 } }).interaction).toEqual(plain.interaction);
  });

  it('the unsafe-key guard and the argument check reach inside respondents', () => {
    const raw = `{"question":"Q","fields":[{"name":"a","label":"A","type":"text"}],"respondents":{"max":3,"__proto__":{"x":1}}}`;
    expect(
      isUnsafeToolCall({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { arguments: JSON.parse(raw) },
      }),
    ).toBe(true);
    expect(() => parseAskArgs(JSON.parse(raw))).toThrow(AdapterError);
  });

  it('refuses before sending what Sess would refuse, naming the argument', () => {
    const refused = (args: Record<string, unknown>) => {
      try {
        parseAskArgs({ ...QUESTION, ...args });
      } catch (error) {
        expect(error).toBeInstanceOf(AdapterError);
        return (error as AdapterError).message;
      }
      throw new Error('accepted');
    };
    for (const max of [1, 2.5, '20', null])
      expect(refused({ respondents: { max } })).toBe('respondents.max: must be a whole number, at least 2');
    expect(refused({ respondents: {} })).toMatch(/^respondents: /);
    expect(refused({ respondents: { max: 3, auto_complete: false } })).toMatch(
      /^respondents: .*auto_complete/,
    );
    expect(refused({ respondents: { max: 3 }, expires_in: 600 })).toBe(
      'expires_in: is for one person’s link; with respondents, use respondents.expires_in',
    );
    expect(refused({ respondents: { max: 3, expires_in: 29 } })).toBe(
      'respondents.expires_in: must be a whole number of seconds, at least 30',
    );
    expect(refused({ respondents: { max: 3, respondent_expires_in: 1.5 } })).toBe(
      'respondents.respondent_expires_in: must be a whole number of seconds, at least 30',
    );
    expect(refused({ respondents: { max: 3, name: 'yes' } })).toBe('respondents.name: must be a boolean');
    expect(
      refused({
        fields: [{ name: 'name', label: 'Name', type: 'text' }],
        respondents: { max: 3, name: true },
      }),
    ).toBe('respondents.name: adds a field named "name"; rename the field that has it');
  });
});

describe('sess_ask with respondents: the Ask through the tools', () => {
  it('creates one Ask through the SDK with the arguments, shares its one link and returns the Ask id', async () => {
    const asks = new FakeAsks();
    const { client, fake, lines } = await connect(asks, verifierFor(asks));
    const args = { ...QUESTION, respondents: { max: 3 } };
    const created = await call(client, 'sess_ask', args);
    expect(created.isError).toBeFalsy();
    expect(asks.inputs).toEqual([args]);
    expect(fake.calls).toEqual([]);
    const { interaction } = created.structuredContent;
    expect(interaction).toMatchObject({
      revision: 1,
      state: 'waiting',
      humanUrl: asks.link,
      expiresAt: asks.page.action_expires_at,
      ask: { id: ASK_ID, max: 3 },
    });
    const text = created.content[0]!.text;
    // Changed expectation (signed 27 December): the lines say what the link is, not whom to share it with.
    expect(text.startsWith(`The group's link: ${asks.link}\n`)).toBe(true);
    expect(text).toContain(
      'Each respondent answers in a separate exchange. sess_response reads their answers.',
    );
    expect(lines.join('')).not.toContain(asks.link);
  });

  it('releases a respondent’s answer with fields named constructor and prototype intact, and pollutes nothing', async () => {
    const asks = new FakeAsks();
    const { client } = await connect(asks, verifierFor(asks));
    const { handle } = (await call(client, 'sess_ask', { ...QUESTION, respondents: { max: 3 } }))
      .structuredContent.interaction;
    const data = { understood: 'Yes', constructor: 'Moles', prototype: ['a', 'b'] };
    const before = Object.getOwnPropertyNames(Object.prototype);
    asks.answer(asks.start(), data);
    const read = await call(client, 'sess_response', { handle, revision: 1 });
    expect(read.isError).toBeFalsy();
    const [respondent] = read.structuredContent.interaction.ask.respondents;
    expect(respondent.response).toMatchObject({ verified: true });
    expect(JSON.parse(JSON.stringify(respondent.response.data))).toEqual(data);
    expect(Object.getOwnPropertyNames(Object.prototype)).toEqual(before);
    expect(({} as Record<string, unknown>).constructor).toBe(Object);
  });

  it('sess_response reads the Ask at once: counts, each respondent in Start order, each answer verified', async () => {
    const asks = new FakeAsks();
    const verified: string[] = [];
    const { client } = await connect(asks, verifierFor(asks, verified));
    const { handle } = (await call(client, 'sess_ask', { ...QUESTION, respondents: { max: 3 } }))
      .structuredContent.interaction;
    const first = asks.start();
    asks.answer(first, { understood: 'Yes' });
    const second = asks.start();
    const read = await call(client, 'sess_response', { handle, revision: 1 });
    expect(read.isError).toBeFalsy();
    const { interaction } = read.structuredContent;
    expect(interaction.state).toBe('waiting');
    expect(interaction.ask).toMatchObject({
      id: ASK_ID,
      status: 'open',
      closedBy: null,
      counts: { started: 2, answered: 1, completed: 1 },
    });
    expect(interaction.ask.respondents).toEqual([
      {
        status: 'completed',
        startedAt: '2026-11-05T10:01:00.000Z',
        completedAt: '2026-11-05T10:02:00.000Z',
        response: {
          eventId: 'evt_00000000000000000000000001',
          session_id: first,
          actionId: 'submit',
          data: { understood: 'Yes' },
          verified: true,
          actorAssurance: 'link_holder',
        },
      },
      { status: 'active', startedAt: '2026-11-05T10:01:00.000Z' },
    ]);
    expect(verified).toEqual([first]);
    // An Ask's read is the JSON result alone: the one-person re-wait line does not apply.
    expect(JSON.parse(read.content[0]!.text)).toEqual(read.structuredContent);
    // A second read verifies only the new answer; the first is remembered.
    asks.answer(second, { understood: 'No' });
    await call(client, 'sess_response', { handle, revision: 1 });
    expect(verified).toEqual([first, second]);
  });

  it('is closed once no more answers can come; closed at the last place while someone still answers is waiting', async () => {
    const asks = new FakeAsks();
    const { client } = await connect(asks, verifierFor(asks));
    const { handle } = (await call(client, 'sess_ask', { ...QUESTION, respondents: { max: 3 } }))
      .structuredContent.interaction;
    const ids = [asks.start(), asks.start(), asks.start()];
    asks.answer(ids[0]!, { understood: 'Yes' });
    asks.answer(ids[1]!, { understood: 'No' });
    let read = (await call(client, 'sess_response', { handle, revision: 1 })).structuredContent.interaction;
    expect(read.ask).toMatchObject({ status: 'closed', closedBy: 'max' });
    expect(read.state).toBe('waiting');
    expect(read.ask.counts.answered).toBe(2);
    expect(read.ask.respondents.filter((r: any) => r.response)).toHaveLength(2);
    asks.answer(ids[2]!, { understood: 'Yes' });
    read = (await call(client, 'sess_response', { handle, revision: 1 })).structuredContent.interaction;
    expect(read.state).toBe('closed');
    expect(read.ask.respondents.map((r: any) => r.response.data.understood)).toEqual(['Yes', 'No', 'Yes']);
    // Final: later reads still return the answers, and the handle no longer holds the link.
    const again = (await call(client, 'sess_response', { handle, revision: 1 })).structuredContent
      .interaction;
    expect(again.state).toBe('closed');
    expect(again.ask.respondents).toHaveLength(3);
    const saved = readdirSync(join(dir.path, 'profiles', 'default', 'handles'));
    const record = JSON.parse(
      readFileSync(join(dir.path, 'profiles', 'default', 'handles', saved[0]!), 'utf8'),
    );
    expect(record).toMatchObject({ state: 'completed', askId: ASK_ID, revision: 1 });
    expect(record.humanUrl).toBeUndefined();
  });

  it('the owner’s close is final at once; a purged respondent is listed without an answer', async () => {
    const asks = new FakeAsks();
    const { client } = await connect(asks, verifierFor(asks));
    const { handle } = (await call(client, 'sess_ask', { ...QUESTION, respondents: { max: 3 } }))
      .structuredContent.interaction;
    asks.start();
    const purged = asks.start();
    asks.answer(purged, { understood: 'Yes' });
    const s = asks.page.sessions[1]!;
    s.status = 'purged';
    s.responses = [];
    asks.page.status = 'closed';
    asks.page.closed_by = 'owner';
    const read = (await call(client, 'sess_response', { handle, revision: 1 })).structuredContent.interaction;
    expect(read.state).toBe('closed');
    expect(read.ask.respondents.map((r: any) => [r.status, r.response])).toEqual([
      ['active', undefined],
      ['purged', undefined],
    ]);
  });

  it('closed by its deadline is final only once the runtime’s clock is past it by the grace, as for one person', async () => {
    const asks = new FakeAsks();
    const { client } = await connect(asks, verifierFor(asks));
    const { handle } = (await call(client, 'sess_ask', { ...QUESTION, respondents: { max: 3 } }))
      .structuredContent.interaction;
    asks.start();
    const deadline = Date.now() - 500;
    asks.page.action_expires_at = new Date(deadline).toISOString();
    asks.page.status = 'closed';
    asks.page.closed_by = 'deadline';
    // An answer accepted just before the deadline may still be landing.
    asks.serverDate = deadline + 1000;
    let read = (await call(client, 'sess_response', { handle, revision: 1 })).structuredContent.interaction;
    expect(read.state).toBe('waiting');
    asks.serverDate = deadline + 2000;
    read = (await call(client, 'sess_response', { handle, revision: 1 })).structuredContent.interaction;
    expect(read.state).toBe('closed');
  });

  it('closed at its last place with someone who never answers is final once the deadline has passed', async () => {
    const asks = new FakeAsks();
    const { client } = await connect(asks, verifierFor(asks));
    const { handle } = (await call(client, 'sess_ask', { ...QUESTION, respondents: { max: 3 } }))
      .structuredContent.interaction;
    const ids = [asks.start(), asks.start(), asks.start()];
    asks.answer(ids[0]!, { understood: 'Yes' });
    asks.answer(ids[1]!, { understood: 'No' });
    const deadline = Date.parse(asks.page.action_expires_at);
    asks.serverDate = deadline - 60_000;
    let read = (await call(client, 'sess_response', { handle, revision: 1 })).structuredContent.interaction;
    expect(read).toMatchObject({ state: 'waiting', ask: { status: 'closed', closedBy: 'max' } });
    asks.serverDate = deadline + 1999;
    read = (await call(client, 'sess_response', { handle, revision: 1 })).structuredContent.interaction;
    expect(read.state).toBe('waiting');
    // The third respondent never answers: their link ended by the deadline, so nothing more comes.
    asks.serverDate = deadline + 2000;
    read = (await call(client, 'sess_response', { handle, revision: 1 })).structuredContent.interaction;
    expect(read.state).toBe('closed');
    expect(read.ask.respondents.map((r: any) => r.status)).toEqual(['completed', 'completed', 'active']);
  });

  it('releases no answer from a Session that does not hold this Ask’s round one (another Session of the workspace)', async () => {
    const asks = new FakeAsks();
    const lines: string[] = [];
    const { client } = await connect(asks, verifierFor(asks), lines);
    const { handle } = (await call(client, 'sess_ask', { ...QUESTION, respondents: { max: 3 } }))
      .structuredContent.interaction;
    asks.answer(asks.start(), { understood: 'Yes' });
    // A read that lists a respondent whose Session holds a different question, receipt and all.
    const other = asks.start();
    asks.stored.set(other, { ...ROUND_ONE, title: 'Approve the refund?' });
    asks.answer(other, { understood: 'Yes' });
    const read = await call(client, 'sess_response', { handle, revision: 1 });
    expect(read.isError).toBe(true);
    expect(errorOf(read)).toMatchObject({ code: 'VERIFICATION_FAILED' });
    expect(errorOf(read).message).toBe(
      'An answer to this Ask did not match its question. No answers were released.',
    );
    expect(read.content[0]!.text).not.toContain('understood');
    expect(lines.join('')).toContain('RECORD_BINDING_MISMATCH');
  });

  it('a respondent’s receipt newer than this package releases no answer of the read, never fails verification; updated, the read releases them', async () => {
    const asks = new FakeAsks();
    const lines: string[] = [];
    const accept = verifierFor(asks);
    let newerFor: string | undefined;
    // What @sess.si/sdk 0.4.0 throws for a later receipt type or revision envelope.
    const verify = (async (input: { sessionId: string; response: AcceptedResponse }, options: object) => {
      if (input.sessionId === newerFor)
        throw new SessError('receipt_newer' as never, 'newer', { code: 'RECEIPT_NEWER' });
      return (accept as any)(input, options);
    }) as unknown as Verify;
    const { client } = await connect(asks, verify, lines);
    const { handle } = (await call(client, 'sess_ask', { ...QUESTION, respondents: { max: 3 } }))
      .structuredContent.interaction;
    asks.answer(asks.start(), { understood: 'Yes' });
    const second = asks.start();
    asks.answer(second, { understood: 'No' });
    newerFor = second;
    for (let attempt = 0; attempt < 2; attempt++) {
      const read = await call(client, 'sess_response', { handle, revision: 1 });
      expect(read.isError).toBe(true);
      expect(read.structuredContent).toBeUndefined();
      // The error and nothing else: no respondent, answer or count reaches the agent.
      expect(read.content[0]!.text).toBe(
        JSON.stringify({
          error: {
            code: 'RECEIPT_NEWER',
            message: `This receipt is newer than @sess.si/mcp ${VERSION}. A newer @sess.si/mcp checks it. No answer data was returned.`,
            retryable: false,
          },
        }),
      );
    }
    expect(lines.join('')).toContain('receipt_newer code=receipt_newer/RECEIPT_NEWER');
    expect(lines.join('')).not.toContain('verification_failed');
    // Updated: the same handle reads both answers; nothing was blocked or cached against them.
    newerFor = undefined;
    const read = (await call(client, 'sess_response', { handle, revision: 1 })).structuredContent.interaction;
    expect(read.ask.respondents.map((r: any) => r.response.data)).toEqual([
      { understood: 'Yes' },
      { understood: 'No' },
    ]);
  });

  it('receipt keys unavailable for one respondent: no answer of the read is released, the signed line says so, and the same call verifies it later', async () => {
    const asks = new FakeAsks();
    const lines: string[] = [];
    const calls: string[] = [];
    const accept = verifierFor(asks, calls);
    let deferFor: string | undefined;
    // What the SDK throws when the trusted key set cannot be loaded (a transient verification failure).
    const verify = (async (input: { sessionId: string; response: AcceptedResponse }, options: object) => {
      if (input.sessionId === deferFor)
        throw new SessError('receipt_verification', 'keys', { code: 'KEY_FETCH_COOLDOWN' });
      return (accept as any)(input, options);
    }) as unknown as Verify;
    const { client } = await connect(asks, verify, lines);
    const { handle } = (await call(client, 'sess_ask', { ...QUESTION, respondents: { max: 3 } }))
      .structuredContent.interaction;
    asks.answer(asks.start(), { understood: 'Yes' });
    const second = asks.start();
    asks.answer(second, { understood: 'No' });
    deferFor = second;
    const read = await call(client, 'sess_response', { handle, revision: 1 });
    expect(read.isError).toBe(true);
    expect(read.structuredContent).toBeUndefined();
    // Signed 17 December 2026, written out: the error
    // and nothing else, no respondent, answer or count, and no request to answer again.
    expect(read.content[0]!.text).toBe(
      JSON.stringify({
        error: {
          code: 'SESS_UNAVAILABLE',
          message:
            'An answer arrived, but Sess receipt keys were unavailable, so it is not verified and nothing was released or recorded. Call sess_response again shortly; the person does not need to answer again.',
          retryable: true,
        },
      }),
    );
    expect(lines.join('')).not.toContain('verification_failed');
    // The keys are back: the same handle and call verify the deferred answer and release both.
    deferFor = undefined;
    const before = calls.filter((id) => id === second).length;
    const again = (await call(client, 'sess_response', { handle, revision: 1 })).structuredContent
      .interaction;
    expect(calls.filter((id) => id === second).length).toBe(before + 1);
    expect(again.ask.respondents.map((r: any) => r.response.data)).toEqual([
      { understood: 'Yes' },
      { understood: 'No' },
    ]);
  });

  it('releases no answer given by another action than submit', async () => {
    const asks = new FakeAsks();
    const { client } = await connect(asks, verifierFor(asks));
    const { handle } = (await call(client, 'sess_ask', { ...QUESTION, respondents: { max: 3 } }))
      .structuredContent.interaction;
    const id = asks.start();
    asks.answer(id, { understood: 'Yes' });
    asks.page.sessions[0]!.responses[0]!.action_id = 'approve';
    expect(errorOf(await call(client, 'sess_response', { handle, revision: 1 })).code).toBe(
      'VERIFICATION_FAILED',
    );
  });

  it('with name: binds to round one with Sess’s "Your name" field and releases the name', async () => {
    const asks = new FakeAsks();
    asks.roundOne = ROUND_ONE_NAMED;
    const { client } = await connect(asks, verifierFor(asks));
    const { handle } = (await call(client, 'sess_ask', { ...QUESTION, respondents: { max: 3, name: true } }))
      .structuredContent.interaction;
    asks.answer(asks.start(), { name: 'Ada', understood: 'Yes' });
    const read = (await call(client, 'sess_response', { handle, revision: 1 })).structuredContent.interaction;
    expect(read.ask.respondents[0].response.data).toEqual({ name: 'Ada', understood: 'Yes' });
    // The same Session without the name field is not this Ask's round one.
    const plain = new FakeAsks();
    const second = await connect(plain, verifierFor(plain));
    const named = (
      await call(second.client, 'sess_ask', { ...QUESTION, respondents: { max: 3, name: true } })
    ).structuredContent.interaction;
    plain.answer(plain.start(), { understood: 'Yes' });
    expect(
      errorOf(await call(second.client, 'sess_response', { handle: named.handle, revision: 1 })).code,
    ).toBe('VERIFICATION_FAILED');
  });

  it('refuses a changed record of an answer already released, and keeps the first (both receipts verify)', async () => {
    const asks = new FakeAsks();
    const lines: string[] = [];
    const { client } = await connect(asks, verifierFor(asks), lines);
    const { handle } = (await call(client, 'sess_ask', { ...QUESTION, respondents: { max: 3 } }))
      .structuredContent.interaction;
    const id = asks.start();
    asks.answer(id, { understood: 'Yes' });
    const first = (await call(client, 'sess_response', { handle, revision: 1 })).structuredContent
      .interaction;
    expect(first.ask.respondents[0].response).toMatchObject({
      eventId: 'evt_00000000000000000000000001',
      data: { understood: 'Yes' },
    });
    // The same Session and event ID, a different accepted record; the verifier accepts it too.
    asks.page.sessions[0]!.responses[0]!.data = { understood: 'No' };
    const second = await call(client, 'sess_response', { handle, revision: 1 });
    expect(second.isError).toBe(true);
    expect(errorOf(second)).toMatchObject({ code: 'VERIFICATION_FAILED' });
    expect(errorOf(second).message).toBe(
      'An answer to this Ask changed after it was verified. No answers were released.',
    );
    expect(second.content[0]!.text).not.toContain('"No"');
    expect(lines.join('')).toContain('RECORD_BINDING_MISMATCH');
    // The cached record was not replaced: the original record still reads, the changed one never does.
    asks.page.sessions[0]!.responses[0]!.data = { understood: 'Yes' };
    const third = (await call(client, 'sess_response', { handle, revision: 1 })).structuredContent
      .interaction;
    expect(third.ask.respondents[0].response.data).toEqual({ understood: 'Yes' });
    asks.page.sessions[0]!.responses[0]!.data = { understood: 'No' };
    expect(errorOf(await call(client, 'sess_response', { handle, revision: 1 })).code).toBe(
      'VERIFICATION_FAILED',
    );
  });

  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
    'an Ask created but not saved locally says its link is lost and the same sess_ask call may be made again',
    async () => {
      const asks = new FakeAsks();
      const { client } = await connect(asks, verifierFor(asks));
      const handles = join(dir.path, 'profiles', 'default', 'handles');
      asks.onCreate = () => chmodSync(handles, 0o500);
      try {
        const result = await call(client, 'sess_ask', { ...QUESTION, respondents: { max: 3 } });
        expect(result.isError).toBe(true);
        expect(errorOf(result)).toMatchObject({ code: 'CREATED_NOT_SAVED', retryable: true });
        expect(errorOf(result).message).toBe(
          'Sess created the Ask, but this server could not save its record, so its link is lost. An unused Ask reserves nothing: make the same sess_ask call again. On a server your owner runs, its state folder is the place to check.',
        );
        expect(result.content[0]!.text).not.toContain(asks.link);
        expect(errorOf(result).message).not.toContain('sess_request');
      } finally {
        chmodSync(handles, 0o700);
      }
    },
  );

  it('follows every page of the read', async () => {
    const asks = new FakeAsks();
    asks.pageSize = 2;
    asks.page.max = 10;
    const { client } = await connect(asks, verifierFor(asks));
    const { handle } = (await call(client, 'sess_ask', { ...QUESTION, respondents: { max: 10 } }))
      .structuredContent.interaction;
    for (let i = 0; i < 5; i++) asks.answer(asks.start(), { understood: i % 2 ? 'No' : 'Yes' });
    const read = (await call(client, 'sess_response', { handle, revision: 1 })).structuredContent.interaction;
    expect(read.ask.respondents).toHaveLength(5);
    expect(asks.reads).toBe(3);
  });

  it('releases no answer when one receipt does not verify', async () => {
    const asks = new FakeAsks();
    const failing = (async () => {
      throw new SessError('receipt_verification', 'bad', { code: 'SIGNATURE_INVALID' });
    }) as unknown as Verify;
    const { client } = await connect(asks, failing);
    const { handle } = (await call(client, 'sess_ask', { ...QUESTION, respondents: { max: 3 } }))
      .structuredContent.interaction;
    asks.answer(asks.start(), { understood: 'Yes' });
    const read = await call(client, 'sess_response', { handle, revision: 1 });
    expect(read.isError).toBe(true);
    expect(errorOf(read).code).toBe('VERIFICATION_FAILED');
    expect(read.content[0]!.text).not.toContain('understood');
  });

  it('refuses sess_publish and sess_complete for an Ask, and a revision other than 1', async () => {
    const asks = new FakeAsks();
    const { client } = await connect(asks, verifierFor(asks));
    const { handle } = (await call(client, 'sess_ask', { ...QUESTION, respondents: { max: 3 } }))
      .structuredContent.interaction;
    const event = 'evt_00000000000000000000000001';
    for (const [name, extra] of [
      ['sess_complete', {}],
      ['sess_publish', { interaction: ROUND_1 }],
    ] as const) {
      const result = await call(client, name, {
        handle,
        expected_revision: 1,
        response_event_id: event,
        ...extra,
      });
      expect(result.isError, name).toBe(true);
      expect(errorOf(result)).toMatchObject({ code: 'INVALID_STATE' });
      expect(errorOf(result).message).toContain(
        'This handle is an Ask: each respondent’s exchange completes on its own',
      );
    }
    expect(errorOf(await call(client, 'sess_response', { handle, revision: 2 })).code).toBeDefined();
  });

  it('a refused create keeps nothing; an uncertain one keeps nothing and says the same call may be made again', async () => {
    const asks = new FakeAsks();
    const { client } = await connect(asks, verifierFor(asks));
    asks.createFailure = new SessError('api', 'x', {
      code: 'INVALID_SCHEMA',
      status: 400,
      outcome: 'rejected',
    });
    const rejected = await call(client, 'sess_ask', { ...QUESTION, respondents: { max: 30 } });
    expect(errorOf(rejected)).toMatchObject({ code: 'CREATE_REJECTED' });
    expect(errorOf(rejected).message).toBe('Sess did not create the Ask (INVALID_SCHEMA).');
    asks.createFailure = new SessError('unknown_outcome', 'x', { outcome: 'unknown' });
    const unknown = await call(client, 'sess_ask', { ...QUESTION, respondents: { max: 3 } });
    expect(errorOf(unknown)).toMatchObject({ code: 'CREATE_OUTCOME_UNKNOWN', retryable: true });
    expect(readdirSync(join(dir.path, 'profiles', 'default', 'handles'))).toEqual([]);
  });

  it('the SDK client always carries the Ask (the pin, 0.2.0, has sess.ask with respondents and sess.asks)', () => {
    const sess = new Sess({
      apiKey: API_KEY,
      baseUrl: ORIGIN,
      fetch: (() => {
        throw new Error('no network');
      }) as unknown as typeof fetch,
    });
    const client = sdkClient(sess);
    expect(typeof client.respondents?.create).toBe('function');
    expect(typeof client.respondents?.retrieve).toBe('function');
  });

  it('a client without the Ask (a test double) refuses respondents before anything is sent', async () => {
    const { client: mcp, fake } = await connect(undefined);
    const result = await call(mcp, 'sess_ask', { ...QUESTION, respondents: { max: 3 } });
    expect(errorOf(result)).toMatchObject({ code: 'NOT_CONFIGURED' });
    expect(errorOf(result).message).toContain('Nothing was created');
    expect(fake.calls).toEqual([]);
    // Without respondents, sess_ask is as before.
    const one = await call(mcp, 'sess_ask', QUESTION);
    expect(one.structuredContent.interaction).toMatchObject({ state: 'waiting', revision: 1 });
    expect(one.structuredContent.interaction.ask).toBeUndefined();
    expect(one.content[0]!.text.startsWith('The link to answer: ')).toBe(true);
  });
});

/**
 * The Ask through the pinned SDK (0.2.0) itself, end to end: sess_ask with respondents sends
 * POST /v1/asks through `sess.ask`, and sess_response reads GET /v1/asks/{id} through
 * `sess.asks.retrieve` and releases each answer only after the SDK has verified its signed receipt.
 * The runtime is the repository's synthetic one (tests/fixtures/fake-runtime.mjs): it signs real
 * Ed25519 receipts with an ephemeral key; nothing here is a credential.
 */
describe('sess_ask with respondents: through the SDK against a synthetic runtime', () => {
  async function connectRuntime(runtime: FakeRuntime) {
    const created = createSessMcpServer({
      env: env(dir.path),
      createClient: () => sdkClient(new Sess({ apiKey: API_KEY, fetch: runtime.fetch, maxRetries: 0 })),
      diagnostics: stderrDiagnostics(
        () => {},
        () => [],
      ),
    });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await created.connect(serverTransport);
    const client = new Client({ name: 'test-client', version: '0.0.0' });
    await client.connect(clientTransport);
    return client;
  }
  const paths = (runtime: FakeRuntime) => runtime.requests.map((r) => `${r.method} ${r.path}`);

  it('creates one Ask with the SDK’s body, then releases each verified answer bound to round one', async () => {
    const runtime = createFakeRuntime();
    const client = await connectRuntime(runtime);
    const created = await call(client, 'sess_ask', { ...QUESTION, respondents: { max: 3, name: true } });
    expect(created.isError).toBeFalsy();
    expect(paths(runtime)).toEqual(['POST /v1/asks']);
    // The create body is exactly the SDK's: round one as the question compiles, and only the
    // respondents given (Sess adds the name field and the response policy itself).
    const body = runtime.ask()!.body;
    expect(Object.keys(body).sort()).toEqual(['interaction', 'respondents']);
    expect(body.respondents).toEqual({ max: 3, name: true });
    expect(body.interaction.source).toEqual(ROUND_ONE.source);
    expect(runtime.ask()!.interaction).toMatchObject({
      source: ROUND_ONE_NAMED.source,
      response_policy: 'first',
    });
    const { interaction } = created.structuredContent;
    expect(interaction).toMatchObject({
      revision: 1,
      state: 'waiting',
      humanUrl: FAKE_ASK_LINK,
      ask: { id: FAKE_ASK_ID, max: 3 },
    });

    const first = runtime.start()!;
    runtime.answerRespondent(first, { name: 'Ana', understood: 'Yes' });
    runtime.start();
    const read = await call(client, 'sess_response', { handle: interaction.handle, revision: 1 });
    expect(read.isError).toBeFalsy();
    expect(read.structuredContent.interaction.state).toBe('waiting');
    expect(read.structuredContent.interaction.ask).toMatchObject({
      id: FAKE_ASK_ID,
      max: 3,
      status: 'open',
      closedBy: null,
      counts: { started: 2, answered: 1 },
    });
    const respondents = read.structuredContent.interaction.ask.respondents;
    expect(respondents.map((r: { status: string }) => r.status)).toEqual(['completed', 'active']);
    expect(respondents[0].response).toMatchObject({
      actionId: 'submit',
      data: { name: 'Ana', understood: 'Yes' },
      verified: true,
      actorAssurance: 'link_holder',
    });
    expect(respondents[1].response).toBeUndefined();
    expect(paths(runtime)).toContain(`GET /v1/asks/${FAKE_ASK_ID}`);
  });

  it('releases no answer whose signed record was changed after signing', async () => {
    const runtime = createFakeRuntime();
    const client = await connectRuntime(runtime);
    const { handle } = (await call(client, 'sess_ask', { ...QUESTION, respondents: { max: 3 } }))
      .structuredContent.interaction;
    const id = runtime.start()!;
    runtime.answerRespondent(id, { understood: 'Yes' });
    runtime.tamper(id, (r) => {
      r.responses[0].data = { understood: 'No' };
    });
    const read = await call(client, 'sess_response', { handle, revision: 1 });
    expect(read.isError).toBe(true);
    expect(errorOf(read).code).toBe('VERIFICATION_FAILED');
    expect(read.structuredContent).toBeUndefined();
  });

  it('sends nothing for what Sess would refuse (respondents.max below two)', async () => {
    const runtime = createFakeRuntime();
    const client = await connectRuntime(runtime);
    const result = await call(client, 'sess_ask', { ...QUESTION, respondents: { max: 1 } });
    expect(result.isError).toBe(true);
    expect(runtime.requests).toEqual([]);
  });
});

/**
 * sess_response on a group's handle when Sess answers the read of its Ask 404 NOT_FOUND: a refusal
 * that is not retryable and names no cause, with nothing local changed, so a later read of the same
 * handle can still succeed. Every other failure of the same read keeps its earlier answer.
 */
describe('sess_response on a group Sess will not show this connection', () => {
  const NOT_READABLE = 'This connection cannot read that group. Nothing was changed.';
  const unavailableLine = (code?: string) =>
    `Sess could not be reached or returned an error${code ? ` (${code})` : ''}. Nothing was changed locally; the same call can be repeated.`;
  const handlesDir = () => join(dir.path, 'profiles', 'default', 'handles');
  /** Every saved handle file, by name, byte for byte. */
  const savedFiles = () =>
    Object.fromEntries(
      readdirSync(handlesDir()).map((name) => [name, readFileSync(join(handlesDir(), name))]),
    );

  it('a 404 NOT_FOUND is NOT_FOUND, not retryable, with the line; nothing is sent or changed, and a later read works', async () => {
    const asks = new FakeAsks();
    const { client, fake } = await connect(asks, verifierFor(asks));
    const { handle } = (await call(client, 'sess_ask', { ...QUESTION, respondents: { max: 3 } }))
      .structuredContent.interaction;
    asks.answer(asks.start(), { understood: 'Yes' });
    const before = savedFiles();
    expect(Object.keys(before)).toHaveLength(1);
    asks.readFailure = {
      read: 1,
      error: new SessError('api', 'The Sess API returned an error.', { code: 'NOT_FOUND', status: 404 }),
    };

    const refused = await call(client, 'sess_response', { handle, revision: 1 });
    expect(refused.isError).toBe(true);
    expect(errorOf(refused)).toEqual({ code: 'NOT_FOUND', message: NOT_READABLE, retryable: false });
    expect(refused.structuredContent).toBeUndefined();
    expect(refused.content[0]!.text).not.toContain('understood');
    // Only the read was sent: no create, close or write.
    expect(asks.reads).toBe(1);
    expect(asks.inputs).toHaveLength(1);
    expect(fake.calls).toEqual([]);
    // The saved handle is exactly as it was: not removed, not blocked, not changed.
    expect(savedFiles()).toEqual(before);

    // The same handle, read again once Sess shows it: the answer as usual.
    asks.readFailure = undefined;
    const later = await call(client, 'sess_response', { handle, revision: 1 });
    expect(later.isError).toBeFalsy();
    const [respondent] = later.structuredContent.interaction.ask.respondents;
    expect(respondent.response).toMatchObject({ data: { understood: 'Yes' }, verified: true });
    expect(asks.inputs).toHaveLength(1);
  });

  it('a 404 NOT_FOUND on a later page of the read is the same refusal, with nothing half returned', async () => {
    const asks = new FakeAsks();
    asks.pageSize = 2;
    asks.page.max = 10;
    const verified: string[] = [];
    const { client, fake } = await connect(asks, verifierFor(asks, verified));
    const { handle } = (await call(client, 'sess_ask', { ...QUESTION, respondents: { max: 10 } }))
      .structuredContent.interaction;
    for (let i = 0; i < 5; i++) asks.answer(asks.start(), { understood: i % 2 ? 'No' : 'Yes' });
    const before = savedFiles();
    asks.readFailure = { read: 2, error: new SessError('api', 'x', { code: 'NOT_FOUND', status: 404 }) };

    const refused = await call(client, 'sess_response', { handle, revision: 1 });
    expect(errorOf(refused)).toEqual({ code: 'NOT_FOUND', message: NOT_READABLE, retryable: false });
    expect(refused.structuredContent).toBeUndefined();
    expect(refused.content[0]!.text).not.toContain('understood');
    expect(asks.reads).toBe(2);
    expect(verified).toEqual([]);
    expect(fake.calls).toEqual([]);
    expect(savedFiles()).toEqual(before);

    asks.readFailure = undefined;
    const later = (await call(client, 'sess_response', { handle, revision: 1 })).structuredContent
      .interaction;
    expect(later.ask.respondents).toHaveLength(5);
  });

  it('every other failure of the same read keeps its earlier answer: retryable unavailability, or configuration and protocol', async () => {
    const asks = new FakeAsks();
    const { client, fake } = await connect(asks, verifierFor(asks));
    const { handle } = (await call(client, 'sess_ask', { ...QUESTION, respondents: { max: 3 } }))
      .structuredContent.interaction;
    const before = savedFiles();
    const cases: [string, SessError, { code: string; message: string; retryable: boolean }][] = [
      [
        '500',
        new SessError('api', 'x', { code: 'INTERNAL_ERROR', status: 500 }),
        { code: 'SESS_UNAVAILABLE', message: unavailableLine('INTERNAL_ERROR'), retryable: true },
      ],
      [
        'a network failure',
        new SessError('transport', 'x'),
        { code: 'SESS_UNAVAILABLE', message: unavailableLine(), retryable: true },
      ],
      [
        'a timeout',
        new SessError('timeout', 'x'),
        { code: 'SESS_UNAVAILABLE', message: unavailableLine(), retryable: true },
      ],
      [
        'an unknown outcome',
        new SessError('unknown_outcome', 'x', { outcome: 'unknown' }),
        { code: 'SESS_UNAVAILABLE', message: unavailableLine(), retryable: true },
      ],
      [
        '401',
        new SessError('api', 'x', { code: 'UNAUTHORIZED', status: 401 }),
        { code: 'SESS_UNAVAILABLE', message: unavailableLine('UNAUTHORIZED'), retryable: true },
      ],
      [
        '403',
        new SessError('api', 'x', { code: 'ACTION_NOT_ALLOWED', status: 403 }),
        { code: 'SESS_UNAVAILABLE', message: unavailableLine('ACTION_NOT_ALLOWED'), retryable: true },
      ],
      // A 404 that is not Sess's NOT_FOUND (another code, or none, as from a proxy) is not this case.
      [
        '404 with another code',
        new SessError('api', 'x', { code: 'SESSION_NOT_FOUND', status: 404 }),
        { code: 'SESS_UNAVAILABLE', message: unavailableLine('SESSION_NOT_FOUND'), retryable: true },
      ],
      [
        '404 with no code',
        new SessError('api', 'x', { status: 404 }),
        { code: 'SESS_UNAVAILABLE', message: unavailableLine(), retryable: true },
      ],
      [
        'NOT_FOUND from the client itself',
        new SessError('configuration', 'x', { code: 'NOT_FOUND' }),
        {
          code: 'NOT_CONFIGURED',
          message:
            'The Sess client rejected the request before sending it (NOT_FOUND). Check the MCP server configuration. Nothing was changed.',
          retryable: false,
        },
      ],
      [
        'a protocol fault',
        new SessError('protocol', 'x', { code: 'INVALID_RESPONSE', status: 404 }),
        {
          code: 'SESS_PROTOCOL_ERROR',
          message:
            'Sess returned a response this client cannot accept (INVALID_RESPONSE). Check that SESS_API_ORIGIN is a compatible Sess API. Nothing was changed.',
          retryable: false,
        },
      ],
    ];
    for (const [name, error, expected] of cases) {
      asks.reads = 0;
      asks.readFailure = { read: 1, error };
      const result = await call(client, 'sess_response', { handle, revision: 1 });
      expect(result.isError, name).toBe(true);
      expect(errorOf(result), name).toEqual(expected);
    }
    expect(fake.calls).toEqual([]);
    expect(asks.inputs).toHaveLength(1);
    expect(savedFiles()).toEqual(before);
  });

  describe('through the SDK against a synthetic runtime', () => {
    async function connectRuntime(runtime: FakeRuntime, timeoutMs?: number) {
      const created = createSessMcpServer({
        env: env(dir.path),
        createClient: () =>
          sdkClient(
            new Sess({
              apiKey: API_KEY,
              fetch: runtime.fetch,
              maxRetries: 0,
              ...(timeoutMs !== undefined ? { timeoutMs } : {}),
            }),
          ),
        diagnostics: stderrDiagnostics(
          () => {},
          () => [],
        ),
      });
      const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
      await created.connect(serverTransport);
      const client = new Client({ name: 'test-client', version: '0.0.0' });
      await client.connect(clientTransport);
      return client;
    }
    const askRead = `GET /v1/asks/${FAKE_ASK_ID}`;
    const paths = (runtime: FakeRuntime) => runtime.requests.map((r) => `${r.method} ${r.path}`);
    const failure = (status: number, code?: string) =>
      new Response(JSON.stringify({ error: { ...(code ? { code } : {}), message: 'synthetic' } }), {
        status,
        headers: { 'content-type': 'application/json' },
      });
    /** Answers the Ask's read with `answer`; every other request goes to the runtime. */
    const onRead =
      (answer: (init: RequestInit) => Promise<Response> | Response) =>
      ({ method, path, init }: { method: string; path: string; init: RequestInit }) =>
        method === 'GET' && path === `/v1/asks/${FAKE_ASK_ID}` ? answer(init) : undefined;

    it('Sess’s 404 NOT_FOUND is the refusal; the handle is kept and the next read, answered, returns the result', async () => {
      const runtime = createFakeRuntime();
      const client = await connectRuntime(runtime);
      const { handle } = (await call(client, 'sess_ask', { ...QUESTION, respondents: { max: 3 } }))
        .structuredContent.interaction;
      runtime.answerRespondent(runtime.start()!, { understood: 'Yes' });
      const before = savedFiles();
      runtime.setHook(onRead(() => failure(404, 'NOT_FOUND')));

      const refused = await call(client, 'sess_response', { handle, revision: 1 });
      expect(errorOf(refused)).toEqual({ code: 'NOT_FOUND', message: NOT_READABLE, retryable: false });
      expect(paths(runtime)).toEqual(['POST /v1/asks', askRead]);
      expect(savedFiles()).toEqual(before);

      runtime.setHook(undefined);
      const later = await call(client, 'sess_response', { handle, revision: 1 });
      expect(later.isError).toBeFalsy();
      expect(later.structuredContent.interaction.ask.respondents[0].response).toMatchObject({
        data: { understood: 'Yes' },
        verified: true,
      });
      expect(paths(runtime).filter((p) => !p.startsWith('GET '))).toEqual(['POST /v1/asks']);
    });

    it('a 500, a 401, a network failure and a timeout stay retryable unavailability, nothing changed', async () => {
      const runtime = createFakeRuntime();
      const client = await connectRuntime(runtime, 200);
      const { handle } = (await call(client, 'sess_ask', { ...QUESTION, respondents: { max: 3 } }))
        .structuredContent.interaction;
      const before = savedFiles();
      const cases: [string, (init: RequestInit) => Promise<Response> | Response, string | undefined][] = [
        ['500', () => failure(500, 'INTERNAL_ERROR'), 'INTERNAL_ERROR'],
        ['401', () => failure(401, 'UNAUTHORIZED'), 'UNAUTHORIZED'],
        ['a 404 with no code', () => failure(404), undefined],
        [
          'a network failure',
          () => {
            throw new TypeError('fetch failed');
          },
          undefined,
        ],
        [
          'a timeout',
          (init) =>
            new Promise<Response>((_, reject) =>
              init.signal?.addEventListener('abort', () => reject(init.signal!.reason)),
            ),
          undefined,
        ],
      ];
      for (const [name, answer, code] of cases) {
        runtime.setHook(onRead(answer));
        const result = await call(client, 'sess_response', { handle, revision: 1 });
        expect(errorOf(result), name).toMatchObject({ code: 'SESS_UNAVAILABLE', retryable: true });
        expect(errorOf(result).message, name).toBe(unavailableLine(code));
      }
      expect(paths(runtime).filter((p) => p !== askRead)).toEqual(['POST /v1/asks']);
      expect(savedFiles()).toEqual(before);
    });
  });
});

/**
 * The group was read, and the check of one respondent's answer meets Sess's not found on that
 * respondent's Session or revision: retryable, with its own line, and no answer of the read released.
 */
describe('sess_response on a group: one answer Sess will not show for checking', () => {
  const NOT_CHECKED =
    'One answer could not be read for checking. No answers were released. The same sess_response call can be repeated.';
  const handlesDir = () => join(dir.path, 'profiles', 'default', 'handles');
  const savedFiles = () =>
    Object.fromEntries(
      readdirSync(handlesDir()).map((name) => [name, readFileSync(join(handlesDir(), name))]),
    );
  const failure = (status: number, code?: string) =>
    new Response(JSON.stringify({ error: { ...(code ? { code } : {}), message: 'synthetic' } }), {
      status,
      headers: { 'content-type': 'application/json' },
    });
  async function connectRuntime(runtime: FakeRuntime) {
    const created = createSessMcpServer({
      env: env(dir.path),
      createClient: () => sdkClient(new Sess({ apiKey: API_KEY, fetch: runtime.fetch, maxRetries: 0 })),
      diagnostics: stderrDiagnostics(
        () => {},
        () => [],
      ),
    });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await created.connect(serverTransport);
    const client = new Client({ name: 'test-client', version: '0.0.0' });
    await client.connect(clientTransport);
    return client;
  }

  it('the exported line is the words written out here', () => {
    expect(ANSWER_NOT_CHECKED_LINE).toBe(NOT_CHECKED);
  });

  it('a respondent’s Session or revision answered 404 SESSION_NOT_FOUND or NOT_FOUND: retryable, the line, nothing released or changed; a later read releases both', async () => {
    for (const [code, suffix] of [
      ['SESSION_NOT_FOUND', ''],
      ['NOT_FOUND', '/surfaces/1'],
    ] as const) {
      dir.cleanup();
      dir = tempDir();
      const runtime = createFakeRuntime();
      const client = await connectRuntime(runtime);
      const { handle } = (await call(client, 'sess_ask', { ...QUESTION, respondents: { max: 3 } }))
        .structuredContent.interaction;
      runtime.answerRespondent(runtime.start()!, { understood: 'Yes' });
      const second = runtime.start()!;
      runtime.answerRespondent(second, { understood: 'No' });
      const before = savedFiles();
      runtime.setHook(({ method, path }) =>
        method === 'GET' && path === `/v1/sessions/${second}${suffix}` ? failure(404, code) : undefined,
      );

      const result = await call(client, 'sess_response', { handle, revision: 1 });
      expect(result.isError, code).toBe(true);
      expect(errorOf(result), code).toEqual({
        code: 'SESS_UNAVAILABLE',
        message: NOT_CHECKED,
        retryable: true,
      });
      expect(result.structuredContent, code).toBeUndefined();
      expect(result.content[0]!.text, code).not.toMatch(/"(Yes|No)"/);
      expect(
        runtime.requests.filter((r) => r.method !== 'GET').map((r) => `${r.method} ${r.path}`),
        code,
      ).toEqual(['POST /v1/asks']);
      expect(savedFiles(), code).toEqual(before);

      runtime.setHook(undefined);
      const later = await call(client, 'sess_response', { handle, revision: 1 });
      expect(later.isError, code).toBeFalsy();
      expect(
        later.structuredContent.interaction.ask.respondents.map(
          (r: { response?: { data: unknown } }) => r.response?.data,
        ),
        code,
      ).toEqual([{ understood: 'Yes' }, { understood: 'No' }]);
    }
  });

  it('refused because a receipt is restricted or was deleted, for one respondent or for the group: that refusal, not retryable, nothing released or changed; a later read releases it', async () => {
    const runtime = createFakeRuntime();
    const client = await connectRuntime(runtime);
    const { handle } = (await call(client, 'sess_ask', { ...QUESTION, respondents: { max: 3 } }))
      .structuredContent.interaction;
    const id = runtime.start()!;
    runtime.answerRespondent(id, { understood: 'Yes' });
    const before = savedFiles();
    for (const [status, code, cause, until] of [
      [
        409,
        'EVIDENCE_RESTRICTED',
        'a receipt is restricted',
        'Only Sess can end the restriction; it refuses this read until then.',
      ],
      [410, 'EVIDENCE_DELETED', 'a receipt was deleted', 'The refusal is permanent.'],
    ] as const) {
      for (const [where, message] of [
        [
          `/v1/sessions/${id}`,
          `Sess refused to give one answer for checking: ${cause}. No answers were returned and nothing was changed.`,
        ],
        [
          `/v1/sessions/${id}/surfaces/1`,
          `Sess refused to give one answer for checking: ${cause}. No answers were returned and nothing was changed.`,
        ],
        [
          '/v1/asks/',
          `Sess refused this read: ${cause}. No answer was returned and nothing was changed. ${until}`,
        ],
      ] as const) {
        runtime.setHook(({ method, path }) =>
          method === 'GET' && (where.endsWith('/') ? path.startsWith(where) : path === where)
            ? failure(status, code)
            : undefined,
        );
        const result = await call(client, 'sess_response', { handle, revision: 1 });
        expect(errorOf(result), `${code} ${where}`).toEqual({ code, message, retryable: false });
        expect(result.structuredContent, `${code} ${where}`).toBeUndefined();
        expect(result.content[0]!.text, `${code} ${where}`).not.toContain('"Yes"');
        expect(savedFiles(), `${code} ${where}`).toEqual(before);
      }
    }
    runtime.setHook(undefined);
    const later = await call(client, 'sess_response', { handle, revision: 1 });
    expect(later.structuredContent.interaction.ask.respondents[0].response.data).toEqual({
      understood: 'Yes',
    });
  });

  it('every other failure of that read keeps its earlier answer', async () => {
    const runtime = createFakeRuntime();
    const client = await connectRuntime(runtime);
    const { handle } = (await call(client, 'sess_ask', { ...QUESTION, respondents: { max: 3 } }))
      .structuredContent.interaction;
    const id = runtime.start()!;
    runtime.answerRespondent(id, { understood: 'Yes' });
    const before = savedFiles();
    for (const [name, status, code] of [
      ['500', 500, 'INTERNAL_ERROR'],
      ['a 404 with another code', 404, 'OTHER_CODE'],
      ['a 404 with no code', 404, undefined],
      ['403', 403, 'ACTION_NOT_ALLOWED'],
    ] as const) {
      runtime.setHook(({ method, path }) =>
        method === 'GET' && path === `/v1/sessions/${id}` ? failure(status, code) : undefined,
      );
      const result = await call(client, 'sess_response', { handle, revision: 1 });
      expect(errorOf(result), name).toEqual({
        code: 'SESS_UNAVAILABLE',
        message: `Sess could not be reached or returned an error${code ? ` (${code})` : ''}. Nothing was changed locally; the same call can be repeated.`,
        retryable: true,
      });
    }
    expect(savedFiles()).toEqual(before);
  });
});
