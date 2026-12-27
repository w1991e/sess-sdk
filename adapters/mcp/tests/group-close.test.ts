// sess_complete's close_group (sess-mcp-tools/10): a group Ask (sess_ask with respondents) closed
// early, explicitly, by its handle alone. The handle resolves to its Ask through this connection's
// own store (local and hosted); one POST /v1/asks/{id}/close is sent with this connection's
// credential, and nothing else: no answer, Ask page or respondent is read, so nothing is marked
// received and no receipt is made. Refusals: a private exchange's handle, a mix with the private
// completion's arguments, another connection's handle (unknown) or generation, Sess's 404 (not
// this connection's Ask: permanent), 401, 403. An uncertain outcome is settled by the identical
// call, which Sess answers with the same outcome. Synthetic data only.
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { Sess, SessError, type SessOptions } from '@sess.si/sdk';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  CLOSE_GROUP_DESCRIPTION,
  CLOSE_GROUP_MESSAGES,
  COMPLETE_DESCRIPTION,
  COMPLETE_PRIVATE_DESCRIPTION,
  COMPLETE_TITLE,
  closeGroupNote,
} from '../src/close-words.js';
import { COMPLETE_QUESTION_LINE } from '../src/question-words.js';
import { AdapterError, stderrDiagnostics } from '../src/errors.js';
import { sdkClient, type AskCloseRecord, type AskOperations, type AskPage } from '../src/operations.js';
import { createSessMcpServer } from '../src/server.js';
import { ASK_READ_RULE, TOOLS, completeResultSchema, openResult } from '../src/tools.js';
import { parseCompleteArgs, parseCompleteToolArgs, type JsonObject } from '../src/validate.js';
import { API_KEY, FakeSess, ROUND_1, clientFor, env, tempDir } from './helpers.js';
import { SCOPE, modernClient, startHttp, type Harness } from './http-helpers.js';
import { MemoryHandleBackend } from './memory-store.js';
import { FAKE_ASK_ID, createFakeRuntime, type FakeRuntime } from '../../../tests/fixtures/fake-runtime.mjs';

const QUESTION = {
  question: 'End of class check',
  fields: [{ name: 'understood', label: 'Did it make sense?', type: 'choice', options: ['Yes', 'No'] }],
};
const HANDLE = `sh_${'a'.repeat(22)}`;
const EVENT = 'evt_00000000000000000000000001';
const HOUR = 3_600_000;

type ToolResult = {
  isError?: boolean;
  content: { type: string; text: string }[];
  structuredContent?: any;
};
const errorOf = (result: ToolResult) => JSON.parse(result.content[0]!.text).error;
const refusal = (raw: unknown): AdapterError => {
  try {
    parseCompleteToolArgs(raw);
  } catch (error) {
    expect(error).toBeInstanceOf(AdapterError);
    return error as AdapterError;
  }
  throw new Error('accepted');
};

let dir: ReturnType<typeof tempDir>;
beforeEach(() => {
  dir = tempDir();
});
afterEach(() => dir.cleanup());

/** The local profile's handle records, as saved. */
const records = () => {
  const handles = join(dir.path, 'profiles', 'default', 'handles');
  return readdirSync(handles).map((f) => JSON.parse(readFileSync(join(handles, f), 'utf8')));
};

describe('sess_complete close_group: the arguments', () => {
  it('takes close_group: true with a handle alone, as its own selector', () => {
    expect(parseCompleteToolArgs({ handle: HANDLE, close_group: true })).toEqual({
      kind: 'close_group',
      handle: HANDLE,
    });
  });

  it('refuses a mix with the private completion’s arguments, naming the argument', () => {
    for (const [key, value] of [
      ['expected_revision', 1],
      ['response_event_id', EVENT],
      ['result', { title: 'Done' }],
    ] as const) {
      const error = refusal({ handle: HANDLE, close_group: true, [key]: value });
      expect(error.code).toBe('INVALID_ARGUMENTS');
      expect(error.message).toMatch(new RegExp(`^${key}: does not go with close_group`));
    }
    // All three together, as a model might copy them from a private completion.
    expect(
      refusal({ handle: HANDLE, close_group: true, expected_revision: 1, response_event_id: EVENT }).code,
    ).toBe('INVALID_ARGUMENTS');
  });

  it('refuses close_group other than true, an inbox, a raw Ask ID and anything else beside it', () => {
    for (const value of [false, 'true', 1, null])
      expect(refusal({ handle: HANDLE, close_group: value }).message).toBe('close_group: must be true');
    expect(refusal({ handle: HANDLE, close_group: true, inbox: 'lunch-orders' }).message).toMatch(
      /unknown property "inbox"/,
    );
    expect(refusal({ handle: HANDLE, close_group: true, ask_id: FAKE_ASK_ID }).message).toMatch(
      /unknown property "ask_id"/,
    );
    // An Ask ID is never a handle.
    expect(refusal({ handle: FAKE_ASK_ID, close_group: true }).code).toBe('INVALID_ARGUMENTS');
    expect(refusal({ close_group: true }).message).toMatch(/missing required property "handle"/);
  });

  it('needs the explicit selector: a handle alone is a private completion, refused for its missing arguments', () => {
    expect(refusal({ handle: HANDLE }).message).toMatch(/missing required property "expected_revision"/);
  });

  it('leaves the private completion exactly as it was', () => {
    for (const args of [
      { handle: HANDLE, expected_revision: 2, response_event_id: EVENT },
      { handle: HANDLE, expected_revision: 1, response_event_id: EVENT, result: { title: 'Order placed' } },
    ])
      expect(parseCompleteToolArgs(args)).toEqual(parseCompleteArgs(args));
  });
});

describe('sess_complete close_group: the tool as a host reads it', () => {
  const tool = TOOLS.find((t) => t.name === 'sess_complete')!;

  it('describes the group close after the private sentences: that it cannot be undone, and what happens to those still answering', () => {
    // Changed expectation (sess-mcp-tools/11): the proposed question line follows the signed
    // private sentences; the group paragraph after them is unchanged.
    expect(tool.description).toBe(
      `${COMPLETE_PRIVATE_DESCRIPTION} ${COMPLETE_QUESTION_LINE}\n\n${CLOSE_GROUP_DESCRIPTION}`,
    );
    expect(COMPLETE_DESCRIPTION).toBe(`${COMPLETE_PRIVATE_DESCRIPTION}\n\n${CLOSE_GROUP_DESCRIPTION}`);
    // Changed expectation (proposed): what the call does (was "Required once you are done…"), and that
    // a close cannot be undone in place of who has to ask for it.
    expect(tool.description).toMatch(
      /^Finishes a private exchange after a person or agent answers\. The page then shows that the exchange is complete,/,
    );
    expect(tool.description).toContain('It cannot be undone: no one new can start');
    // Changed expectation (the signed wording of 19 December 2026): was "people who started but
    // have not answered lose their page and cannot send their answer".
    expect(tool.description).toContain(
      'no one new can start, and anyone who started but has not answered can no longer send an answer.',
    );
    expect(tool.description).toContain('Answers already accepted are kept');
    const input = tool.inputSchema as any;
    expect(input.properties.close_group).toMatchObject({ const: true });
    expect(input.properties.close_group.description).toContain('it cannot be undone');
    // Changed expectation: the declaration is the exact schema opened (was that schema itself).
    expect(tool.outputSchema).toEqual(openResult(completeResultSchema));
    // sess_response tells the agent which one call an Ask takes.
    expect(ASK_READ_RULE).toContain('sess_complete with its handle and close_group: true closes the group');
  });

  // Changed expectation (the title signed on 19 December 2026): the signed title that names both
  // actions takes the place of "Finish the Sess exchange", with the same destructive hint.
  it('carries the signed title that names both actions, and its destructive hint', () => {
    expect(COMPLETE_TITLE).toBe('Finish an exchange or close a group');
    expect(tool.title).toBe(COMPLETE_TITLE);
    expect(tool.annotations).toMatchObject({
      title: COMPLETE_TITLE,
      destructiveHint: true,
      idempotentHint: true,
    });
    expect(TOOLS.map((t) => t.title)).not.toContain('Finish the Sess exchange');
  });
});

describe('sess_complete close_group: the note counts exchanges, never people', () => {
  it('says "exchange" for one start and "exchanges" otherwise, as signed', () => {
    expect(closeGroupNote('owner', { started: 3, answered: 2 })).toBe(
      'The group is closed. No one new can start, and exchanges started but not answered have ended. Accepted answers are kept: 3 exchanges started and 2 answered. Read them with sess_response.',
    );
    expect(closeGroupNote('owner', { started: 1, answered: 0 })).toContain(
      '1 exchange started and 0 answered.',
    );
    expect(closeGroupNote('deadline', { started: 0, answered: 0 })).toContain(
      '0 exchanges started and 0 answered.',
    );
    expect(closeGroupNote('max', { started: 3, answered: 1 })).toContain(
      '3 exchanges started and 1 answered. Some who started may still be answering: read their answers with sess_response later.',
    );
  });

  it('never calls a start a person', () => {
    for (const closedBy of ['owner', 'max', 'deadline'] as const)
      for (const counts of [
        { started: 1, answered: 0 },
        { started: 1, answered: 1 },
        { started: 4, answered: 2 },
      ])
        expect(closeGroupNote(closedBy, counts)).not.toMatch(/\b(?:person|people)\b/i);
  });
});

/** Local (stdio): the SDK itself against the repository's synthetic runtime. */
async function connectRuntime(runtime: FakeRuntime, lines: string[] = []) {
  let secrets: () => readonly string[] = () => [];
  const created = createSessMcpServer({
    env: env(dir.path),
    createClient: () => sdkClient(new Sess({ apiKey: API_KEY, fetch: runtime.fetch, maxRetries: 0 })),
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
  const call = (name: string, args: Record<string, unknown>) =>
    client.callTool({ name, arguments: args }) as Promise<ToolResult>;
  return { call, lines };
}
const requestsOf = (runtime: FakeRuntime) => runtime.requests.map((r) => `${r.method} ${r.path}`);
const CLOSE = `POST /v1/asks/${FAKE_ASK_ID}/close`;

describe('sess_complete close_group on a local server', () => {
  it('closes the group by its handle: one close request, no answer read; unanswered pages end, the accepted answer stays; the record keeps the outcome', async () => {
    const runtime = createFakeRuntime();
    const { call, lines } = await connectRuntime(runtime);
    const created = await call('sess_ask', { ...QUESTION, respondents: { max: 5 } });
    const { handle } = created.structuredContent.interaction;
    const answered = runtime.start()!;
    runtime.answerRespondent(answered, { understood: 'Yes' });
    runtime.start();
    const before = runtime.requests.length;

    const closed = await call('sess_complete', { handle, close_group: true });
    expect(closed.isError).toBeFalsy();
    // Exactly one request: the close. No Ask page, respondent, surface or receipt key was read.
    expect(requestsOf(runtime).slice(before)).toEqual([CLOSE]);
    expect(runtime.requests[before]!.body).toBeUndefined();
    expect(runtime.counts).toMatchObject({ askRead: 0, respondentRetrieve: 0, surface: 0, keys: 0 });
    const result = closed.structuredContent;
    expect(result.interaction).toEqual({
      handle,
      revision: 1,
      state: 'closed',
      ask: {
        id: FAKE_ASK_ID,
        max: 5,
        status: 'closed',
        closedBy: 'owner',
        counts: { started: 2, answered: 1, completed: 1, refused: expect.any(Object) },
      },
    });
    expect(result.interaction.ask.respondents).toBeUndefined();
    expect(JSON.stringify(result)).not.toContain('Yes');
    // Changed expectation (the signed wording of 19 December 2026): a start is never a person.
    expect(result.note).toContain('exchanges started but not answered have ended');
    expect(result.note).toContain('Accepted answers are kept');
    expect(result.note).toContain('2 exchanges started and 1 answered.');
    // The note first, then the same JSON result.
    expect(closed.content[0]!.text).toBe(`${result.note}\n\n${JSON.stringify(result)}`);
    // The record: final, so `completed` (reported closed), its link no longer kept.
    const [record] = records();
    expect(record).toMatchObject({ handle, askId: FAKE_ASK_ID, state: 'completed' });
    expect(record.humanUrl).toBeUndefined();
    expect(lines.join('')).toContain('group_closed');

    // A repeat (or a lost reply sent again) gives the same outcome and still reads nothing.
    const again = await call('sess_complete', { handle, close_group: true });
    expect(again.structuredContent).toEqual(result);
    expect(requestsOf(runtime).slice(before)).toEqual([CLOSE, CLOSE]);
    expect(runtime.counts.askRead).toBe(0);
    // sess_response still reads the accepted answer afterwards.
    const read = await call('sess_response', { handle, revision: 1 });
    expect(read.structuredContent.interaction.state).toBe('closed');
    expect(read.structuredContent.interaction.ask.respondents[0].response.data).toEqual({
      understood: 'Yes',
    });
  });

  it('refuses a private exchange’s handle before anything is sent, and the private path still points an Ask to close_group', async () => {
    const runtime = createFakeRuntime();
    const { call } = await connectRuntime(runtime);
    const one = await call('sess_request', { interaction: ROUND_1 });
    const before = runtime.requests.length;
    const refused = await call('sess_complete', {
      handle: one.structuredContent.interaction.handle,
      close_group: true,
    });
    expect(errorOf(refused)).toMatchObject({
      code: 'INVALID_ARGUMENTS',
      message: CLOSE_GROUP_MESSAGES.notGroup,
    });
    expect(runtime.requests.length).toBe(before);

    const group = await call('sess_ask', { ...QUESTION, respondents: { max: 3 } });
    const handle = group.structuredContent.interaction.handle;
    const mixed = await call('sess_complete', { handle, close_group: true, expected_revision: 1 });
    expect(errorOf(mixed).code).toBe('INVALID_ARGUMENTS');
    const privatePath = await call('sess_complete', {
      handle,
      expected_revision: 1,
      response_event_id: EVENT,
    });
    expect(errorOf(privatePath).code).toBe('INVALID_STATE');
    expect(errorOf(privatePath).message).toContain('close_group: true');
    expect(runtime.counts.askClose).toBe(0);
    const unknown = await call('sess_complete', { handle: HANDLE, close_group: true });
    expect(errorOf(unknown).code).toBe('HANDLE_NOT_FOUND');
    expect(runtime.counts.askClose).toBe(0);
  });

  it('Sess’s 404 is permanent: this connection cannot close it, no retry; 401 and 403 close nothing; the record is unchanged', async () => {
    const runtime = createFakeRuntime();
    const { call } = await connectRuntime(runtime);
    const { handle } = (await call('sess_ask', { ...QUESTION, respondents: { max: 3 } })).structuredContent
      .interaction;
    const recordBefore = records()[0];
    const answer = (status: number, code: string) =>
      runtime.setHook(({ path }: { path: string }) =>
        path.endsWith('/close')
          ? new Response(JSON.stringify({ error: { code, message: 'synthetic', request_id: 'req_x' } }), {
              status,
              headers: { 'content-type': 'application/json' },
            })
          : undefined,
      );
    for (const [status, code, expected, retryable] of [
      [404, 'NOT_FOUND', 'NOT_FOUND', false],
      [401, 'UNAUTHORIZED', 'NOT_ALLOWED', false],
      [403, 'WORKSPACE_SUSPENDED', 'WORKSPACE_SUSPENDED', false],
      [403, 'ACTION_NOT_ALLOWED', 'NOT_ALLOWED', false],
      [429, 'RATE_LIMITED', 'RATE_LIMITED', true],
    ] as const) {
      answer(status, code);
      const result = await call('sess_complete', { handle, close_group: true });
      expect(result.isError, `${status} ${code}`).toBe(true);
      expect(errorOf(result), `${status} ${code}`).toMatchObject({ code: expected, retryable });
      expect(result.structuredContent).toBeUndefined();
    }
    answer(404, 'NOT_FOUND');
    const notFound = errorOf(await call('sess_complete', { handle, close_group: true }));
    expect(notFound.message).toBe(CLOSE_GROUP_MESSAGES.notFound);
    expect(notFound.message).toContain('Nothing was closed.');
    expect(notFound.message).not.toMatch(/again|identical/i);
    expect(records()[0]).toEqual(recordBefore);
    expect(runtime.counts.askClose).toBe(0);
    expect(runtime.counts.askRead).toBe(0);
  });

  it('an uncertain close (a lost reply, a 503) advises the identical call once; it gives the same outcome and closes nothing twice', async () => {
    const runtime = createFakeRuntime();
    const { call } = await connectRuntime(runtime);
    const { handle } = (await call('sess_ask', { ...QUESTION, respondents: { max: 3 } })).structuredContent
      .interaction;
    runtime.start();
    // The close is applied, but its reply is lost.
    runtime.setHook(async ({ path, url, init, route }: any) => {
      if (!path.endsWith('/close')) return undefined;
      await route(url, init);
      throw new TypeError('fetch failed');
    });
    const lost = await call('sess_complete', { handle, close_group: true });
    expect(errorOf(lost)).toEqual({
      code: 'OUTCOME_UNKNOWN',
      message: CLOSE_GROUP_MESSAGES.unknown,
      retryable: true,
    });
    expect(errorOf(lost).message).toContain('Make the identical sess_complete call once more');
    expect(records()[0].state).toBe('waiting');
    runtime.setHook(undefined);
    const settled = await call('sess_complete', { handle, close_group: true });
    expect(settled.structuredContent.interaction).toMatchObject({
      state: 'closed',
      ask: { closedBy: 'owner', counts: { started: 1, answered: 0 } },
    });
    expect(records()[0].state).toBe('completed');

    // A 503 before anything happened: the same advice; the identical call closes it.
    const second = createFakeRuntime();
    dir.cleanup();
    dir = tempDir();
    const local = await connectRuntime(second);
    const group = (await local.call('sess_ask', { ...QUESTION, respondents: { max: 3 } })).structuredContent
      .interaction.handle;
    second.setHook(({ path }: { path: string }) =>
      path.endsWith('/close')
        ? new Response('{"error":{"code":"UNAVAILABLE","message":"x","request_id":"req_x"}}', {
            status: 503,
            headers: { 'content-type': 'application/json' },
          })
        : undefined,
    );
    expect(errorOf(await local.call('sess_complete', { handle: group, close_group: true }))).toMatchObject({
      code: 'OUTCOME_UNKNOWN',
      retryable: true,
    });
    second.setHook(undefined);
    expect(
      (await local.call('sess_complete', { handle: group, close_group: true })).structuredContent.interaction
        .ask.closedBy,
    ).toBe('owner');
    expect(second.counts.askRead).toBe(0);
  });
});

/** An in-process Ask double with the runtime's clock under the test's control. */
class Asks implements AskOperations {
  closes: string[] = [];
  reads = 0;
  serverDate: number | undefined;
  closeFailure: unknown;
  page: AskPage = {
    status: 'open',
    closed_by: null,
    max: 3,
    action_expires_at: new Date(Date.now() + HOUR).toISOString(),
    counts: { started: 0, answered: 0, completed: 0, refused: {} },
    sessions: [],
    next_cursor: null,
  };
  async create(_input: JsonObject) {
    return {
      askId: FAKE_ASK_ID,
      link: 'https://app.sess.test/n/synthetic-link',
      expiresAt: this.page.action_expires_at,
      max: this.page.max,
    };
  }
  async retrieve() {
    this.reads++;
    return { data: structuredClone(this.page) };
  }
  async close(id: string): Promise<{ data: AskCloseRecord; meta?: { serverDate?: number } }> {
    this.closes.push(id);
    if (this.closeFailure) throw this.closeFailure;
    if (this.page.status === 'open') Object.assign(this.page, { status: 'closed', closed_by: 'owner' });
    const { sessions: _s, next_cursor: _n, ...summary } = this.page;
    const data: AskCloseRecord = { id, closed_at: '2026-12-19T12:00:00.000Z', ...summary };
    return { data, meta: this.serverDate === undefined ? {} : { serverDate: this.serverDate } };
  }
}

async function connectAsks(asks: AskOperations | Omit<AskOperations, 'close'>) {
  const fake = new FakeSess();
  const base = clientFor(fake);
  const created = createSessMcpServer({
    env: env(dir.path),
    createClient: (config) => ({ ...base(config), respondents: asks as AskOperations }),
    diagnostics: () => {},
  });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await created.connect(serverTransport);
  const client = new Client({ name: 'test-client', version: '0.0.0' });
  await client.connect(clientTransport);
  const call = (name: string, args: Record<string, unknown>) =>
    client.callTool({ name, arguments: args }) as Promise<ToolResult>;
  const { handle } = (await call('sess_ask', { ...QUESTION, respondents: { max: 3 } })).structuredContent
    .interaction;
  return { call, handle, fake };
}

describe('sess_complete close_group: what had already closed the group', () => {
  it('full (its last place taken): names the cause and the counts, says some who started may still be answering, and leaves the handle waiting', async () => {
    const asks = new Asks();
    Object.assign(asks.page, {
      status: 'closed',
      closed_by: 'max',
      counts: { started: 3, answered: 1, completed: 1, refused: { full: 2 } },
    });
    const { call, handle } = await connectAsks(asks);
    const result = (await call('sess_complete', { handle, close_group: true })).structuredContent;
    expect(result.interaction).toMatchObject({
      state: 'waiting',
      ask: { status: 'closed', closedBy: 'max', counts: { started: 3, answered: 1 } },
    });
    expect(result.note).toContain(
      'The group had already closed itself: every place was taken. Nothing was changed.',
    );
    // Changed expectation (the signed wording of 19 December 2026): a start is never a person.
    expect(result.note).toContain('3 exchanges started and 1 answered.');
    expect(result.note).toContain('Some who started may still be answering');
    expect(records()[0].state).toBe('waiting');
    expect(asks.reads).toBe(0);
  });

  it('full with everyone answered: no one is said to be still answering', async () => {
    const asks = new Asks();
    Object.assign(asks.page, {
      status: 'closed',
      closed_by: 'max',
      counts: { started: 3, answered: 3, completed: 3, refused: {} },
    });
    const { call, handle } = await connectAsks(asks);
    const result = (await call('sess_complete', { handle, close_group: true })).structuredContent;
    expect(result.note).not.toContain('may still be answering');
  });

  it('its deadline: names the cause; closed (final) once the runtime’s clock is past it by the grace, as for an Ask read', async () => {
    const asks = new Asks();
    const deadline = Date.parse('2026-12-19T10:00:00.000Z');
    Object.assign(asks.page, {
      status: 'closed',
      closed_by: 'deadline',
      action_expires_at: new Date(deadline).toISOString(),
      counts: { started: 1, answered: 0, completed: 0, refused: {} },
    });
    const { call, handle } = await connectAsks(asks);
    asks.serverDate = deadline + 1000;
    const within = (await call('sess_complete', { handle, close_group: true })).structuredContent;
    expect(within.interaction).toMatchObject({ state: 'waiting', ask: { closedBy: 'deadline' } });
    expect(within.note).toContain('its deadline passed, so no more answers can come');
    expect(records()[0].state).toBe('waiting');
    asks.serverDate = deadline + 2000;
    const past = (await call('sess_complete', { handle, close_group: true })).structuredContent;
    expect(past.interaction.state).toBe('closed');
    expect(records()[0].state).toBe('completed');
    expect(asks.closes).toEqual([FAKE_ASK_ID, FAKE_ASK_ID]);
    expect(asks.reads).toBe(0);
  });

  it('an answer without the group closed is not a confirmed close: the identical call settles it', async () => {
    const asks = new Asks();
    asks.close = async (id: string) => {
      asks.closes.push(id);
      const { sessions: _s, next_cursor: _n, ...summary } = asks.page;
      return { data: { id, closed_at: null, ...summary } };
    };
    const { call, handle } = await connectAsks(asks);
    expect(errorOf(await call('sess_complete', { handle, close_group: true }))).toMatchObject({
      code: 'OUTCOME_UNKNOWN',
      retryable: true,
    });
    expect(records()[0].state).toBe('waiting');
  });

  it('a client without the Ask close refuses before anything is sent; the SDK client always has it', async () => {
    const asks = new Asks();
    const { call, handle } = await connectAsks({
      create: asks.create.bind(asks),
      retrieve: asks.retrieve.bind(asks),
    } satisfies Omit<AskOperations, 'close'>);
    expect(errorOf(await call('sess_complete', { handle, close_group: true }))).toMatchObject({
      code: 'NOT_CONFIGURED',
      message: CLOSE_GROUP_MESSAGES.notConfigured,
    });
    const client = sdkClient(
      new Sess({
        apiKey: API_KEY,
        fetch: (() => {
          throw new Error('no network');
        }) as unknown as typeof fetch,
      }),
    );
    expect(typeof client.respondents?.close).toBe('function');
  });

  it('a request the SDK refused to send changes nothing and is not uncertain', async () => {
    const asks = new Asks();
    asks.closeFailure = new SessError('configuration', 'x', { outcome: 'not_sent' });
    const { call, handle } = await connectAsks(asks);
    expect(errorOf(await call('sess_complete', { handle, close_group: true }))).toMatchObject({
      code: 'NOT_CONFIGURED',
      retryable: false,
    });
  });
});

/**
 * Hosted: the HTTP composition with its injected store, one synthetic runtime for Alice's Sess
 * credential, and the SDK client the composition builds by default.
 */
describe('sess_complete close_group on a hosted connection', () => {
  let h: Harness | undefined;
  afterEach(async () => {
    await h?.close();
    h = undefined;
  });

  async function hosted(runtime: FakeRuntime, backend = new MemoryHandleBackend()) {
    const fetchFor = (apiKey: SessOptions['apiKey']) =>
      (async (input: string | URL | Request, init: RequestInit = {}) => {
        const key = String(typeof apiKey === 'function' ? await apiKey() : apiKey);
        if (key.replace(/#\d+$/, '') !== 'sess-cred-alice')
          return new Response('{"error":{"code":"UNAUTHORIZED","request_id":"req_x","message":"x"}}', {
            status: 401,
          });
        return runtime.fetch(input, init);
      }) as typeof fetch;
    h = await startHttp({
      backend,
      overrides: {
        createClient: (sessOptions: SessOptions) =>
          sdkClient(new Sess({ ...sessOptions, fetch: fetchFor(sessOptions.apiKey), maxRetries: 0 })),
      },
    });
    return h;
  }
  async function call(harness: Harness, token: string, name: string, args: Record<string, unknown>) {
    const client = await modernClient(harness.url, token);
    try {
      return (await client.callTool({ name, arguments: args })) as ToolResult;
    } finally {
      await client.close();
    }
  }

  it('closes only through the connection that holds the handle: another user, host or workspace has no such handle, another generation is refused, and none sends a close', async () => {
    const runtime = createFakeRuntime();
    const harness = await hosted(runtime);
    const created = await call(harness, 'mcp-token-alice', 'sess_ask', {
      ...QUESTION,
      respondents: { max: 3 },
    });
    const { handle } = created.structuredContent.interaction;
    for (const token of ['mcp-token-bob', 'mcp-token-carol', 'mcp-token-alice-host-two']) {
      const result = await call(harness, token, 'sess_complete', { handle, close_group: true });
      expect(errorOf(result).code, token).toBe('HANDLE_NOT_FOUND');
    }
    const regranted = await call(harness, 'mcp-token-alice-regranted', 'sess_complete', {
      handle,
      close_group: true,
    });
    expect(errorOf(regranted).code).toBe('BINDING_MISMATCH');
    expect(runtime.counts.askClose).toBe(0);
    expect(harness.backend.record(handle).state).toBe('waiting');

    // Through a refreshed token of the same grant: closed, by this connection's own credential.
    const closed = await call(harness, 'mcp-token-alice-refreshed', 'sess_complete', {
      handle,
      close_group: true,
    });
    expect(closed.isError).toBeFalsy();
    expect(closed.structuredContent.interaction).toMatchObject({
      handle,
      state: 'closed',
      ask: { id: FAKE_ASK_ID, closedBy: 'owner' },
    });
    expect(
      runtime.requests.filter((r) => r.path.startsWith('/v1/asks/')).map((r) => `${r.method} ${r.path}`),
    ).toEqual([CLOSE]);
    expect(harness.backend.record(handle).state).toBe('completed');
    expect(harness.backend.record(handle).humanUrl).toBeUndefined();
  });

  it('a restarted handler closes from the shared store; repeating it gives the same outcome; Sess’s 404 is permanent', async () => {
    const runtime = createFakeRuntime();
    const backend = new MemoryHandleBackend();
    let harness = await hosted(runtime, backend);
    const { handle } = (
      await call(harness, 'mcp-token-alice', 'sess_ask', { ...QUESTION, respondents: { max: 3 } })
    ).structuredContent.interaction;
    await harness.close();
    h = undefined;
    harness = await hosted(runtime, backend);
    runtime.setHook(({ path }: { path: string }) =>
      path.endsWith('/close')
        ? new Response('{"error":{"code":"NOT_FOUND","message":"x","request_id":"req_x"}}', {
            status: 404,
            headers: { 'content-type': 'application/json' },
          })
        : undefined,
    );
    const notFound = await call(harness, 'mcp-token-alice', 'sess_complete', { handle, close_group: true });
    expect(errorOf(notFound)).toEqual({
      code: 'NOT_FOUND',
      message: CLOSE_GROUP_MESSAGES.notFound,
      retryable: false,
    });
    expect(backend.record(handle).state).toBe('waiting');
    runtime.setHook(undefined);
    const first = await call(harness, 'mcp-token-alice', 'sess_complete', { handle, close_group: true });
    const second = await call(harness, 'mcp-token-alice', 'sess_complete', { handle, close_group: true });
    expect(second.structuredContent).toEqual(first.structuredContent);
    expect(first.structuredContent.interaction.ask.closedBy).toBe('owner');
    expect(runtime.counts).toMatchObject({ askRead: 0, respondentRetrieve: 0 });
  });

  it('lists sess_complete once, with close_group, for a grant holding only the interact scope', async () => {
    const harness = await hosted(createFakeRuntime());
    const client = await modernClient(harness.url, 'mcp-token-alice');
    try {
      const { tools } = await client.listTools();
      const complete = tools.filter((t) => t.name === 'sess_complete');
      expect(complete).toHaveLength(1);
      expect((complete[0]!.inputSchema as any).properties.close_group).toMatchObject({ const: true });
    } finally {
      await client.close();
    }
    expect(SCOPE).toBe('sess:interact');
  });
});
