// Progress checks (`status: true`) over the repository root's SDK source, which has them; the SDK
// version installed here does not (tests/status-pinned.test.ts). Hosted calls go through the real HTTP
// handler, that SDK and a synthetic Sess that signs real receipts and records every request.
import { createHash } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { SessError } from '@sess.si/sdk';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AGENT_MESSAGES } from '../src/agent-words.js';
import type { InvocationApi, RunOperations } from '../src/agents.js';
import { hostedTools } from '../src/http.js';
import { INBOX_PERMISSION_LINE, sdkClient } from '../src/operations.js';
import { createSessMcpServer } from '../src/server.js';
import { GROUP_READ_RULE, RUN_NOT_READABLE, STATUS_MESSAGES } from '../src/status-words.js';
import { ProfileHandleStore } from '../src/store.js';
import {
  ASK_READ_RULE,
  EXACT_STATUS_RESULT_SCHEMAS,
  INBOX_SELECTOR_FIELDS,
  TOOL_CATALOG,
} from '../src/tools.js';
import { ROUND_1, ROUND_2, tempDir } from './helpers.js';
import { PRINCIPALS, modernClient, startHttp, toolPayload, type Harness } from './http-helpers.js';

// The setup file (exact-results.ts) already loaded part of the connector on the installed SDK: load it
// all again, so that the whole of it is on the SDK mocked here.
vi.hoisted(() => vi.resetModules());
vi.mock('@sess.si/sdk', async () => {
  const source = fileURLToPath(new URL('../../../src/index.ts', import.meta.url));
  return (await import(/* @vite-ignore */ source)) as object;
});

const root = join(fileURLToPath(new URL('.', import.meta.url)), '..', '..', '..');
// Computed paths: these modules are outside this package and are not part of its type check.
const at = (path: string) => join(root, path);
interface Runtime {
  fetch: typeof fetch;
  requests: { method: string; path: string; body?: unknown }[];
  counts: Record<string, number>;
  answer(data: object): string;
  publish(interaction: object): void;
  completeNow(result?: object): void;
  start(): string;
  answerRespondent(id: string, data: object): string;
  publishRespondent(id: string, interaction: object): void;
  respondents(): Record<string, any>[];
  tamper(id: string, change: (respondent: Record<string, any>) => void): void;
  restrict(id: string): void;
  purge(id: string): void;
  setServesStatus(serves: boolean): void;
  ask(): { interaction: object };
  setHook(hook: ((call: { path: string }) => Response | undefined) | undefined): void;
}
const { canonical, createFakeRuntime, FAKE_ASK_ID, FAKE_ISSUER, FAKE_SESSION_ID, FAKE_WORKSPACE } =
  (await import(/* @vite-ignore */ at('tests/fixtures/fake-runtime.mjs'))) as {
    canonical(value: unknown): string;
    createFakeRuntime(options?: { nameLimit?: number }): Runtime;
    FAKE_ASK_ID: string;
    FAKE_ISSUER: string;
    FAKE_SESSION_ID: string;
    FAKE_WORKSPACE: string;
  };
const { Sess } = (await import(/* @vite-ignore */ at('src/index.ts'))) as {
  Sess: new (options: object) => Parameters<typeof sdkClient>[0];
};

const ASK_STATUS = `GET /v1/asks/${FAKE_ASK_ID}/status`;
const SESSION_STATUS = `GET /v1/sessions/${FAKE_SESSION_ID}/status`;
const ANSWER = { activity: 'museum', hours: 3 };
const DAY = { question: 'Which day?', fields: [{ name: 'day', label: 'Day', type: 'text' }] };
/** Nothing a check returns: an answer, an event, a receipt, a link or a credential. */
const PRIVATE = /museum|Tuesday|evt_|receipt"|human\.example|sess-cred|"data"/;

// A connection of the same account without the inbox permission.
const NO_INBOX = 'mcp-token-status-no-inbox';
const WITH_INBOX = 'mcp-token-alice';
PRINCIPALS[NO_INBOX] = { ...PRINCIPALS[WITH_INBOX]!, grantId: 'grt_no_inbox', scopes: ['sess:interact'] };

let runtime: Runtime;
let harness: Harness;
/** The next group keeps its answered respondents open: what no tool asks for. */
let keepsOpen = false;
const closers: (() => Promise<unknown>)[] = [];
beforeEach(async () => {
  runtime = createFakeRuntime();
  keepsOpen = false;
  harness = await startHttp({
    overrides: {
      createClient: (options) =>
        // The client the handler makes itself, with the synthetic Sess in place of the network.
        sdkClient(
          new Sess({
            ...options,
            fetch: (input: string | URL | Request, init?: RequestInit) =>
              runtime.fetch(
                input,
                keepsOpen && init?.method === 'POST' && String(input).endsWith('/v1/asks')
                  ? {
                      ...init,
                      body: JSON.stringify({ ...JSON.parse(String(init.body)), auto_complete: false }),
                    }
                  : init,
              ),
            maxRetries: 0,
            expectedWorkspaceId: FAKE_WORKSPACE,
            receiptIssuer: FAKE_ISSUER,
          }),
        ),
    },
  });
  closers.push(() => harness.close());
});
afterEach(async () => {
  for (const close of closers.splice(0).reverse()) await close();
});

type Call = (name: string, args: object) => Promise<any>;
async function connection(token: string): Promise<Call> {
  const client = await modernClient(harness.url, token);
  closers.push(() => client.close());
  return async (name, args) => {
    const result = await client.callTool({ name, arguments: args as Record<string, unknown> });
    return result.isError ? toolPayload(result) : result.structuredContent;
  };
}
const since = (mark: number) => runtime.requests.slice(mark).map((r) => `${r.method} ${r.path}`);
const rows = () => JSON.stringify([...harness.backend.rows]);

describe.each([
  ['with the inbox permission', WITH_INBOX],
  ['without the inbox permission', NO_INBOX],
])('a hosted connection %s', (_, token) => {
  it('checks a private exchange: waiting, answered, a newer question unanswered, finished with a result', async () => {
    const call = await connection(token);
    const { handle } = (await call('sess_request', { interaction: ROUND_1 })).interaction;
    const mark = runtime.requests.length;
    const saved = rows();
    const status = async () => {
      const result = await call('sess_response', { handle, status: true });
      expect(Object.keys(result)).toEqual(['progress']);
      expect(JSON.stringify(result)).not.toMatch(PRIVATE);
      return result.progress;
    };
    expect(await status()).toEqual({
      handle,
      kind: 'exchange',
      status: 'active',
      revision: 1,
      answeredRevision: null,
      currentAnswered: false,
      linkState: 'live',
    });
    runtime.answer(ANSWER);
    expect(await status()).toMatchObject({ status: 'responded', answeredRevision: 1, currentAnswered: true });
    runtime.publish(ROUND_2);
    expect(await status()).toMatchObject({
      status: 'active',
      revision: 2,
      answeredRevision: 1,
      currentAnswered: false,
    });
    runtime.answer({ day: 'Tuesday' });
    runtime.completeNow({ title: 'Booked' });
    expect(await status()).toMatchObject({ status: 'completed', answeredRevision: 2, currentAnswered: true });
    // Only the status route, and nothing kept here: the answer is still to be read.
    expect(since(mark)).toEqual(Array(4).fill(SESSION_STATUS));
    expect(rows()).toBe(saved);
  });

  it('checks a group: full, with someone still answering', async () => {
    const call = await connection(token);
    const { handle } = (await call('sess_ask', { ...DAY, respondents: { max: 2 } })).interaction;
    const [first, second] = [runtime.start(), runtime.start()];
    runtime.answerRespondent(first, { day: 'Tuesday' });
    const mark = runtime.requests.length;
    const saved = rows();
    const result = await call('sess_response', { handle, status: true });
    expect(result.progress).toMatchObject({
      handle,
      kind: 'group_ask',
      status: 'closed',
      closedBy: 'max',
      max: 2,
      counts: { started: 2, answered: 1, completed: 1 },
      notListed: 0,
    });
    expect(result.progress.respondents).toEqual([
      {
        session_id: first,
        status: 'completed',
        revision: 1,
        answeredRevision: 1,
        currentAnswered: true,
        linkState: 'live',
      },
      {
        session_id: second,
        status: 'active',
        revision: 1,
        answeredRevision: null,
        currentAnswered: false,
        linkState: 'live',
      },
    ]);
    expect(JSON.stringify(result)).not.toMatch(PRIVATE);
    expect(since(mark)).toEqual([ASK_STATUS]);
    expect(rows()).toBe(saved);
    // The answers are still read, whole, by the read.
    const read = await call('sess_response', { handle, revision: 1 });
    expect(read.error).toBeUndefined();
    expect(read.interaction.ask.respondents[0].response.data).toEqual({ day: 'Tuesday' });
  });

  it('a restricted respondent is counted and not listed; a purged one is neither answered nor waiting', async () => {
    const call = await connection(token);
    const { handle } = (await call('sess_ask', { ...DAY, respondents: { max: 5 } })).interaction;
    const [purged, restricted] = [runtime.start(), runtime.start()];
    for (const id of [purged, restricted]) runtime.answerRespondent(id, { day: 'Tuesday' });
    runtime.purge(purged);
    runtime.restrict(restricted);
    const { progress } = await call('sess_response', { handle, status: true });
    expect(progress).toMatchObject({ notListed: 1, counts: { started: 2 } });
    expect(progress.respondents).toEqual([
      expect.objectContaining({ session_id: purged, status: 'purged', currentAnswered: null }),
    ]);
  });

  it('never reads the answer instead: an older server, and each refusal', async () => {
    const call = await connection(token);
    const group = (await call('sess_ask', { ...DAY, respondents: { max: 2 } })).interaction.handle;
    const one = (await call('sess_request', { interaction: ROUND_1 })).interaction.handle;
    const refusals: [status: number, code: string, group: object, one: object][] = [
      [
        404,
        'NOT_FOUND',
        { code: 'NOT_FOUND', message: STATUS_MESSAGES.groupNotFound },
        { code: 'NOT_CONFIGURED', message: STATUS_MESSAGES.notServed },
      ],
      // What an older Sess answers a connection there.
      [
        401,
        'UNAUTHORIZED',
        { code: 'NOT_ALLOWED', message: STATUS_MESSAGES.refused },
        { code: 'NOT_ALLOWED', message: STATUS_MESSAGES.refused },
      ],
      [404, 'SESSION_NOT_FOUND', { code: 'SESS_UNAVAILABLE' }, { code: 'NOT_FOUND' }],
      [409, 'EVIDENCE_RESTRICTED', { code: 'EVIDENCE_RESTRICTED' }, { code: 'EVIDENCE_RESTRICTED' }],
      [410, 'EVIDENCE_DELETED', { code: 'EVIDENCE_DELETED' }, { code: 'EVIDENCE_DELETED' }],
      [429, 'RATE_LIMITED', { code: 'SESS_UNAVAILABLE' }, { code: 'SESS_UNAVAILABLE' }],
      [503, 'SERVICE_UNAVAILABLE', { code: 'SESS_UNAVAILABLE' }, { code: 'SESS_UNAVAILABLE' }],
    ];
    for (const [status, code, ofGroup, ofOne] of refusals) {
      runtime.setHook(({ path }) =>
        path.endsWith('/status')
          ? new Response(JSON.stringify({ error: { code, message: 'x', request_id: 'req_1' } }), {
              status,
              headers: { 'content-type': 'application/json' },
            })
          : undefined,
      );
      const mark = runtime.requests.length;
      const saved = rows();
      expect((await call('sess_response', { handle: group, status: true })).error).toMatchObject(ofGroup);
      expect((await call('sess_response', { handle: one, status: true })).error).toMatchObject(ofOne);
      expect(since(mark), code).toEqual([ASK_STATUS, SESSION_STATUS]);
      expect(rows()).toBe(saved);
    }
  });
});

describe('what a check may reach', () => {
  it('another connection’s handle is unknown, and nothing is sent', async () => {
    const mine = await connection(WITH_INBOX);
    const group = (await mine('sess_ask', { ...DAY, respondents: { max: 2 } })).interaction.handle;
    const one = (await mine('sess_request', { interaction: ROUND_1 })).interaction.handle;
    const mark = runtime.requests.length;
    for (const token of [NO_INBOX, 'mcp-token-bob', 'mcp-token-carol', 'mcp-token-alice-host-two']) {
      const other = await connection(token);
      for (const handle of [group, one])
        expect((await other('sess_response', { handle, status: true })).error.code, token).toBe(
          'HANDLE_NOT_FOUND',
        );
    }
    expect(since(mark)).toEqual([]);
  });

  const INBOX_STATUS = 'GET /v1/inboxes/team-lunch/status';
  const ofInbox = { inbox: 'team-lunch', status: true };
  const inboxReply = (status: number, body: object) =>
    runtime.setHook(({ path }) =>
      path === '/v1/inboxes/team-lunch/status'
        ? new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
        : undefined,
    );

  it('an inbox: whether an answer waits, in one request, with nothing read or kept', async () => {
    const call = await connection(WITH_INBOX);
    const saved = rows();
    const id = `tgt_${'0'.repeat(25)}1`;
    for (const status of ['active', 'paused', 'retired'])
      for (const waits of [true, false]) {
        // More than the contract gives is not passed on.
        inboxReply(200, { id, status, answers_waiting: waits, submissions: [{ data: 'museum' }] });
        const mark = runtime.requests.length;
        expect(await call('sess_response', ofInbox)).toEqual({
          progress: { kind: 'inbox', id, status, answersWaiting: waits },
        });
        expect(since(mark)).toEqual([INBOX_STATUS]);
      }
    expect(rows()).toBe(saved);
  });

  it('an inbox needs the inbox permission, here and at Sess, and is never read instead', async () => {
    const without = await connection(NO_INBOX);
    const before = runtime.requests.length;
    expect((await without('sess_response', ofInbox)).error).toMatchObject({
      code: 'NOT_ALLOWED',
      message: INBOX_PERMISSION_LINE,
    });
    const call = await connection(WITH_INBOX);
    const { handle } = (await call('sess_request', { interaction: ROUND_1 })).interaction;
    const mark = runtime.requests.length;
    for (const more of [{ handle }, { view: 'all' }, { cursor: 'x' }, { list_inboxes: true }, { wait_ms: 0 }])
      expect((await call('sess_response', { ...ofInbox, ...more })).error.code).toBe('INVALID_ARGUMENTS');
    expect(runtime.requests.length).toBe(mark);
    expect(mark).toBe(before + 1); // The request above alone.
    const refusals: [status: number, error: object, expected: object][] = [
      [404, { code: 'NOT_FOUND' }, { code: 'NOT_FOUND', message: STATUS_MESSAGES.inboxNotFound }],
      [401, { code: 'UNAUTHORIZED' }, { code: 'NOT_ALLOWED', message: STATUS_MESSAGES.refused }],
      [
        403,
        { code: 'ACTION_NOT_ALLOWED', reason: 'inbox_permission_required' },
        { code: 'NOT_ALLOWED', message: INBOX_PERMISSION_LINE },
      ],
      [503, { code: 'SERVICE_UNAVAILABLE' }, { code: 'SESS_UNAVAILABLE' }],
    ];
    for (const [status, error, expected] of refusals) {
      inboxReply(status, { error: { message: 'x', request_id: 'req_1', ...error } });
      const at = runtime.requests.length;
      expect((await call('sess_response', ofInbox)).error).toMatchObject(expected);
      expect(since(at)).toEqual([INBOX_STATUS]);
    }
  });

  it('of a handle needs no inbox permission, and an inbox argument with it still does', async () => {
    expect(INBOX_SELECTOR_FIELDS).not.toContain('status');
    const call = await connection(NO_INBOX);
    const { handle } = (await call('sess_request', { interaction: ROUND_1 })).interaction;
    const mark = runtime.requests.length;
    expect((await call('sess_response', { handle, status: true, view: 'all' })).error).toMatchObject({
      code: 'NOT_ALLOWED',
      message: INBOX_PERMISSION_LINE,
    });
    const allowed = await connection(WITH_INBOX);
    for (const more of [{ revision: 1 }, { wait_ms: 0 }, { recent: true }, { view: 'all' }, { cursor: 'x' }])
      expect((await allowed('sess_response', { handle, status: true, ...more })).error.code).toBe(
        'INVALID_ARGUMENTS',
      );
    for (const args of [{ status: true }, { handle, status: false }, { handle, status: 'yes' }])
      expect((await call('sess_response', args)).error.code).toBe('INVALID_ARGUMENTS');
    expect(since(mark)).toEqual([]);
  });
});

describe('the tools where the SDK has status checks', () => {
  const ALL = ['sess:interact', 'sess:inboxes', 'sess:answer', 'sess:agents', 'sess:invoke', 'sess:receipts'];
  const listed = (scopes: string[], checkingStatus: boolean) =>
    hostedTools(scopes, { receipts: true, checkingStatus }) as readonly Record<string, any>[];
  it.each([
    ['every permission', ALL],
    ['no inbox permission', ALL.filter((s) => s !== 'sess:inboxes')],
  ])('add only their arguments and results: %s', (_, scopes) => {
    const added: Record<string, [fields: string[], results: string[]]> = {
      sess_response: [
        ['status', 'session_id'],
        ['progress', 'respondent'],
      ],
      sess_read_run: [['status'], ['progress']],
    };
    const before = listed(scopes, false);
    const after = listed(scopes, true);
    expect(after.map((t) => t.name)).toEqual(before.map((t) => t.name));
    const changed = after.filter((t, i) => JSON.stringify(t) !== JSON.stringify(before[i]));
    expect(changed.map((t) => t.name)).toEqual(['sess_response', 'sess_read_run']);
    for (const tool of changed) {
      const was = before.find((t) => t.name === tool.name)!;
      const [fields, results] = added[tool.name]!;
      const now = structuredClone(tool);
      expect(now.inputSchema.properties.status).toEqual({ const: true, description: expect.any(String) });
      for (const field of fields) {
        expect(now.inputSchema.properties[field]).toBeTruthy();
        delete now.inputSchema.properties[field];
      }
      expect(now.outputSchema.anyOf.splice(-results.length)).toEqual(results.map((r) => ({ required: [r] })));
      for (const result of results) {
        expect(now.outputSchema.properties[result]).toBeTruthy();
        delete now.outputSchema.properties[result];
      }
      // sess_response's rule for a group tells its status closed from interaction.state closed.
      if (tool.name === 'sess_response') {
        // An inbox is named in the additions only where the connection may use inboxes.
        const ofStatus = JSON.stringify([
          tool.inputSchema.properties.status,
          tool.outputSchema.properties.progress,
        ]);
        expect(ofStatus.includes('inbox')).toBe(scopes.includes('sess:inboxes'));
        expect(now.description).toContain(GROUP_READ_RULE);
        expect(now.description.length).toBeLessThanOrEqual(4096);
        now.description = now.description.replace(GROUP_READ_RULE, ASK_READ_RULE);
      }
      expect(now).toEqual(was);
    }
    // The catalog itself, which every generated listing derives from, has none of them.
    for (const { tool } of TOOL_CATALOG) expect(JSON.stringify(tool)).not.toMatch(/"progress"|"respondent"/);
  });
});

describe('sess_response with session_id: one respondent at one revision', () => {
  const FOLLOW_UP = {
    mode: 'interactive',
    title: 'Morning or afternoon?',
    source: {
      kind: 'sess_surface',
      components: [
        { type: 'field', name: 'time', label: 'Time', required: true, schema: { type: 'string' } },
      ],
    },
    actions: [{ id: 'submit', label: 'Send', intent: 'submit' }],
  };
  /**
   * A respondent who answered and was then sent a follow-up (publishRespondent). No group made by
   * sess_ask can have one: the synthetic Sess is asked here to keep answered respondents open, so that
   * an answer is never taken for another revision's, whatever Sess returns.
   */
  async function group(token = NO_INBOX) {
    const call = await connection(token);
    keepsOpen = true;
    const { handle } = (await call('sess_ask', { ...DAY, respondents: { max: 5 } })).interaction;
    const id = runtime.start();
    runtime.answerRespondent(id, { day: 'Tuesday' });
    runtime.publishRespondent(id, FOLLOW_UP);
    const at = (revision: number, session_id = id) => call('sess_response', { handle, session_id, revision });
    return { call, handle, id, at };
  }

  it('gives that revision’s verified answer and question, and says a newer request waits', async () => {
    const { id, handle, at } = await group();
    const saved = rows();
    expect(await at(1)).toEqual({
      respondent: {
        handle,
        session_id: id,
        revision: 1,
        state: 'answered',
        currentRevision: 2,
        answeredRevision: 1,
        currentAnswered: false,
        response: {
          eventId: expect.stringMatching(/^evt_/),
          session_id: id,
          actionId: 'submit',
          data: { day: 'Tuesday' },
          verified: true,
          actorAssurance: 'link_holder',
        },
        question: expect.objectContaining({ revision: 1, title: 'Which day?' }),
      },
    });
    const mark = runtime.requests.length;
    expect(await at(2)).toEqual({
      respondent: {
        handle,
        session_id: id,
        revision: 2,
        state: 'waiting',
        currentRevision: 2,
        answeredRevision: 1,
        currentAnswered: false,
      },
    });
    expect((await at(3)).respondent.state).toBe('not_published');
    expect(since(mark)).toEqual([ASK_STATUS, ASK_STATUS]);
    runtime.answerRespondent(id, { time: 'Morning' });
    expect((await at(2)).respondent).toMatchObject({
      state: 'answered',
      currentAnswered: true,
      response: { data: { time: 'Morning' } },
      question: { revision: 2, title: 'Morning or afternoon?' },
    });
    expect((await at(1)).respondent.response.data).toEqual({ day: 'Tuesday' });
    expect(rows()).toBe(saved);
  });

  it('without session_id a group’s read is unchanged: revision 1 alone', async () => {
    const { call, handle, id } = await group();
    const before = await call('sess_response', { handle, revision: 1 });
    // The whole result, byte for byte.
    const [respondent] = before.interaction.ask.respondents;
    expect(JSON.stringify(before)).toBe(
      `{"interaction":{"handle":"${handle}","revision":1,"state":"waiting","ask":{"id":"${FAKE_ASK_ID}","max":5,"status":"open","closedBy":null,` +
        '"counts":{"started":1,"answered":1,"completed":0,"refused":{"full":0,"closed":0,"deadline":0,"minimum_time":0,"burst":0,"paused":0,"network":0}},' +
        `"respondents":[{"status":"active","startedAt":"${respondent.startedAt}","response":{"eventId":"${respondent.response.eventId}","session_id":"${id}",` +
        '"actionId":"submit","data":{"day":"Tuesday"},"verified":true,"actorAssurance":"link_holder"}}]}}}',
    );
    // A later answer does not take its place.
    runtime.answerRespondent(id, { time: 'Morning' });
    const after = await call('sess_response', { handle, revision: 1 });
    expect(JSON.stringify(after.interaction.ask.respondents[0].response)).toBe(
      JSON.stringify(respondent.response),
    );
    expect((await call('sess_response', { handle, revision: 2 })).error.code).toBe('REVISION_MISMATCH');
  });

  it('refuses who the group does not list, and says what is purged, with nothing of theirs read', async () => {
    const { at, id } = await group();
    const other = runtime.start();
    runtime.answerRespondent(other, { day: 'Tuesday' });
    const mark = runtime.requests.length;
    expect((await at(1, 'ses_00000000000000000000000009')).error).toMatchObject({
      code: 'NOT_FOUND',
      message: STATUS_MESSAGES.respondentUnknown,
    });
    runtime.restrict(other);
    expect((await at(1, other)).error).toMatchObject({
      code: 'NOT_FOUND',
      message: STATUS_MESSAGES.respondentNotListed,
    });
    runtime.purge(id);
    expect((await at(1)).respondent).toMatchObject({ state: 'purged', currentAnswered: null });
    expect(since(mark)).toEqual([ASK_STATUS, ASK_STATUS, ASK_STATUS]);
  });

  it('gives no answer when the evidence is refused, newer than this server, or of another question', async () => {
    const { at, id } = await group();
    runtime.answerRespondent(id, { time: 'Morning' });
    const refusing = (path: string, status: number, code: string) =>
      runtime.setHook((call) =>
        call.path === path
          ? new Response(JSON.stringify({ error: { code, message: 'x', request_id: 'req_1' } }), {
              status,
              headers: { 'content-type': 'application/json' },
            })
          : undefined,
      );
    for (const [status, code, expected] of [
      [409, 'EVIDENCE_RESTRICTED', 'EVIDENCE_RESTRICTED'],
      [410, 'EVIDENCE_DELETED', 'EVIDENCE_DELETED'],
      [404, 'SESSION_NOT_FOUND', 'SESS_UNAVAILABLE'],
      [503, 'SERVICE_UNAVAILABLE', 'SESS_UNAVAILABLE'],
    ] as const) {
      refusing(`/v1/sessions/${id}`, status, code);
      const result = await at(2);
      expect(Object.keys(result)).toEqual(['error']);
      expect(result.error.code).toBe(expected);
    }
    // A server from before the status checks: the group's answers are not read instead.
    refusing(`/v1/asks/${FAKE_ASK_ID}/status`, 404, 'NOT_FOUND');
    const mark = runtime.requests.length;
    expect((await at(2)).error).toMatchObject({ code: 'NOT_FOUND', message: STATUS_MESSAGES.groupNotFound });
    expect(since(mark)).toEqual([ASK_STATUS]);
    runtime.setHook(undefined);
    runtime.tamper(id, (r) => (r.interaction.title = 'Shall I pay?'));
    expect((await at(2)).error.code).toBe('VERIFICATION_FAILED');
    runtime.tamper(id, (r) => {
      const [, payload, signature] = r.responses[1].receipt.split('.');
      const header = Buffer.from('{"alg":"EdDSA","kid":"k","typ":"sess-receipt-9+jwt"}').toString(
        'base64url',
      );
      r.responses[1].receipt = [header, payload, signature].join('.');
    });
    expect((await at(2)).error.code).toBe('RECEIPT_NEWER');
  });

  // The name field's limit went from 80 to 40 on a new Ask; an issued page never changes.
  it('a named group is read by the page its saved record holds, 80 or 40, and by no other', async () => {
    /**
     * A group created while Sess issued the field at `issued`, whose record holds the page at
     * `recorded` (40 is what this release saves; 80 is what an earlier one saved), then read twice:
     * the group's read, and the one respondent's.
     */
    async function reads(issued: number, recorded: number, name: string) {
      runtime = createFakeRuntime({ nameLimit: issued });
      const call = await connection(NO_INBOX);
      const { handle } = (await call('sess_ask', { ...DAY, respondents: { max: 5, name: true } }))
        .interaction;
      const saved = JSON.parse(harness.backend.rows.get(handle)!);
      if (recorded !== 40) {
        const page = structuredClone(runtime.ask().interaction) as Record<string, any>;
        page.source.components[0].schema.maxLength = recorded;
        saved.askSurfaceDigest = createHash('sha256').update(canonical(page)).digest('hex');
        harness.backend.rows.set(handle, JSON.stringify(saved));
      }
      const id = runtime.start();
      runtime.answerRespondent(id, { name, day: 'Tuesday' });
      const group = await call('sess_response', { handle, revision: 1 });
      const one = await call('sess_response', { handle, session_id: id, revision: 1 });
      return [
        group.error?.code ?? group.interaction.ask.respondents[0].response.data,
        one.error?.code ?? one.respondent.response.data,
      ];
    }
    for (const [limit, name] of [
      [40, 'Ada'],
      [40, '🦉'.repeat(40)],
      [80, 'Ada'],
      [80, 'n'.repeat(41)],
      [80, '🦉'.repeat(80)],
    ] as const) {
      const answer = { name, day: 'Tuesday' };
      expect(await reads(limit, limit, name), `${limit}, ${name.length}`).toEqual([answer, answer]);
    }
    for (const [issued, recorded] of [
      [40, 80],
      [80, 40],
      [41, 40],
      [79, 80],
    ] as const)
      expect(await reads(issued, recorded, 'Ada'), `issued ${issued}, recorded ${recorded}`).toEqual([
        'VERIFICATION_FAILED',
        'VERIFICATION_FAILED',
      ]);
  });

  // Changed expectation: sess_ask took this option on an SDK with status checks; no release did.
  it('sess_ask takes no auto_complete: every respondent completes, and the option is refused as any unknown one', async () => {
    const call = await connection(NO_INBOX);
    await call('sess_ask', { ...DAY, respondents: { max: 5 } });
    const sent = JSON.parse(String(runtime.requests.findLast((r) => r.path === '/v1/asks')!.body));
    expect(sent).not.toHaveProperty('auto_complete');
    runtime.answerRespondent(runtime.start(), { day: 'Tuesday' });
    expect(runtime.respondents()[0]!.status).toBe('completed');
    const mark = runtime.requests.length;
    for (const member of ['auto_complete', 'anything_else'])
      for (const value of [false, true]) {
        const { error } = await call('sess_ask', { ...DAY, respondents: { max: 5, [member]: value } });
        // The words of 0.13.1.
        expect(error).toMatchObject({
          code: 'INVALID_ARGUMENTS',
          message: `respondents: unknown property "${member}"`,
        });
      }
    expect(since(mark)).toEqual([]);
    // Named in nothing a host, an agent or a reader of the package is given.
    const scopes = ['sess:interact', 'sess:inboxes', 'sess:answer', 'sess:agents', 'sess:invoke'];
    for (const checkingStatus of [false, true])
      expect(JSON.stringify(hostedTools(scopes, { checkingStatus }))).not.toContain('auto_complete');
    const here = at('adapters/mcp');
    const files = readdirSync(join(here, 'listings'), { recursive: true, withFileTypes: true })
      .filter((f) => f.isFile())
      .map((f) => join(f.parentPath, f.name));
    expect(files.length).toBeGreaterThan(20);
    for (const file of [...files, join(here, 'README.md')])
      expect(readFileSync(file, 'utf8'), file).not.toContain('auto_complete');
  });

  it('a group made here gives one respondent’s first answer and question, and reads no one else', async () => {
    const call = await connection(NO_INBOX);
    const { handle } = (await call('sess_ask', { ...DAY, respondents: { max: 5 } })).interaction;
    const [one, other] = [runtime.start(), runtime.start()];
    runtime.answerRespondent(one, { day: 'Tuesday' });
    runtime.answerRespondent(other, { day: 'Monday' });
    // Who they are comes from a check, which reads no answer.
    const { progress } = await call('sess_response', { handle, status: true });
    expect(progress.respondents.map((r: any) => [r.session_id, r.status, r.answeredRevision])).toEqual([
      [one, 'completed', 1],
      [other, 'completed', 1],
    ]);
    const mark = runtime.requests.length;
    const result = await call('sess_response', { handle, session_id: one, revision: 1 });
    expect(result.respondent).toMatchObject({
      session_id: one,
      revision: 1,
      state: 'answered',
      currentRevision: 1,
      currentAnswered: true,
      response: { session_id: one, data: { day: 'Tuesday' }, verified: true },
      question: { revision: 1, title: 'Which day?' },
    });
    expect(JSON.stringify(result)).not.toMatch(new RegExp(`Monday|${other}`));
    const asked = since(mark);
    expect(asked[0]).toBe(ASK_STATUS);
    expect(asked).toContain(`GET /v1/sessions/${one}`);
    expect(asked.filter((r) => r.includes(other) || r.startsWith(`GET /v1/asks/${FAKE_ASK_ID}?`))).toEqual(
      [],
    );
    expect(asked).not.toContain(`GET /v1/asks/${FAKE_ASK_ID}`);
  });

  it('a group made here has a second revision only if its first was replaced, by API key, before an answer', async () => {
    const call = await connection(NO_INBOX);
    const { handle } = (await call('sess_ask', { ...DAY, respondents: { max: 5 } })).interaction;
    const [answered, waiting] = [runtime.start(), runtime.start()];
    const at = async (session_id: string, revision: number) =>
      (await call('sess_response', { handle, session_id, revision })).respondent;
    // An accepted answer finishes that exchange: nothing can be asked after it.
    runtime.answerRespondent(answered, { day: 'Tuesday' });
    expect(() => runtime.publishRespondent(answered, FOLLOW_UP)).toThrow();
    // No tool publishes to a group or to one respondent of it.
    const mark = runtime.requests.length;
    const refused = await call('sess_publish', {
      handle,
      expected_revision: 1,
      response_event_id: 'evt_00000000000000000000000001',
      interaction: ROUND_2,
    });
    expect(refused.error.code).toBe('INVALID_STATE');
    expect(since(mark)).toEqual([]);
    // Sess lets the workspace's API key replace a question no one has answered yet.
    runtime.publishRespondent(waiting, FOLLOW_UP);
    runtime.answerRespondent(waiting, { time: 'Morning' });
    expect(await at(waiting, 1)).toMatchObject({ state: 'unanswered', answeredRevision: 2 });
    expect(await at(waiting, 2)).toMatchObject({
      state: 'answered',
      response: { data: { time: 'Morning' } },
      question: { revision: 2 },
    });
  });

  it('a default group is closed as before with a respondent left out: each completed as they answered', async () => {
    const call = await connection(NO_INBOX);
    const { handle } = (await call('sess_ask', { ...DAY, respondents: { max: 2 } })).interaction;
    const [first, second] = [runtime.start(), runtime.start()];
    const state = async () => (await call('sess_response', { handle, revision: 1 })).interaction.state;
    runtime.answerRespondent(first, { day: 'Tuesday' });
    runtime.restrict(first);
    expect(await state()).toBe('waiting');
    runtime.answerRespondent(second, { day: 'Monday' });
    expect(await state()).toBe('closed');
  });

  it('gives nothing from a Session older than the progress seen, and takes a newer one', async () => {
    const { at, id } = await group();
    const now = async () => await (await runtime.fetch(`https://api.sess.si/v1/sessions/${id}`)).text();
    const serving = (body: string) =>
      runtime.setHook(({ path }) =>
        path === `/v1/sessions/${id}`
          ? new Response(body, {
              headers: {
                'content-type': 'application/json',
                etag: '"earlier"',
                'sess-workspace-id': FAKE_WORKSPACE,
              },
            })
          : undefined,
      );
    // Revision 1's own Session: its answer is genuine, and it would hide the waiting revision 2.
    const second = JSON.parse(await now());
    serving(
      JSON.stringify({
        ...second,
        revision: 1,
        status: 'responded',
        interaction: runtime.respondents()[0]!.earlier[1],
      }),
    );
    const stale = await at(1);
    expect(Object.keys(stale)).toEqual(['error']);
    expect(stale.error).toMatchObject({ code: 'SESS_UNAVAILABLE', retryable: true });
    // Revision 2 is answered by now; the read is from before.
    runtime.setHook(undefined);
    const before = await now();
    runtime.answerRespondent(id, { time: 'Morning' });
    serving(before);
    for (const revision of [1, 2]) expect((await at(revision)).error.code).toBe('SESS_UNAVAILABLE');
    runtime.setHook(undefined);
    // The check is from before revision 3, the read from after it.
    runtime.setHook(({ path }) => {
      if (path === `/v1/sessions/${id}`) {
        runtime.setHook(undefined);
        runtime.publishRespondent(id, { ...FOLLOW_UP, title: 'And the place?' });
      }
      return undefined;
    });
    expect((await at(2)).respondent).toMatchObject({
      state: 'answered',
      currentRevision: 3,
      answeredRevision: 2,
      currentAnswered: false,
      response: { data: { time: 'Morning' } },
    });
  });

  it('goes with a group’s own handle and a revision alone', async () => {
    const { call, handle, id } = await group();
    const one = (await call('sess_request', { interaction: ROUND_1 })).interaction.handle;
    const mark = runtime.requests.length;
    expect((await call('sess_response', { handle: one, session_id: id, revision: 1 })).error).toMatchObject({
      code: 'INVALID_ARGUMENTS',
      message: STATUS_MESSAGES.respondentNeedsGroup,
    });
    for (const args of [
      { handle, session_id: id },
      { session_id: id, revision: 1 },
      { handle, session_id: 'ses_x', revision: 1 },
      { handle, session_id: id, revision: 1, wait_ms: 0 },
      { handle, session_id: id, revision: 1, status: true },
    ])
      expect((await call('sess_response', args)).error.code).toBe('INVALID_ARGUMENTS');
    const other = await connection(WITH_INBOX);
    expect((await other('sess_response', { handle, session_id: id, revision: 1 })).error.code).toBe(
      'HANDLE_NOT_FOUND',
    );
    expect(since(mark)).toEqual([]);
  });
});

describe('sess_read_run with status', () => {
  const RUN = `inv_${'0'.repeat(25)}1`;
  const AGENT = `tgt_${'0'.repeat(25)}1`;
  const OTHER_AGENT = `tgt_${'0'.repeat(25)}2`;
  const ORIGIN = 'https://mcp.sess.test';
  const START = 'start-status-check-01';
  const PARTICIPANT = `sess_pc_${'C'.repeat(43)}`;
  const HOUR = 3_600_000;

  async function runs() {
    const asked: string[] = [];
    const inv: InvocationApi = {
      id: RUN,
      status: 'dispatched',
      reason: null,
      target_version: 1,
      created_at: new Date().toISOString(),
      expires_at: new Date(Date.now() + HOUR).toISOString(),
      finished_at: null,
      result: null,
    };
    let restricted = false;
    let failure: SessError | undefined;
    let exchange: object | undefined;
    const ops: RunOperations = {
      runnable: async () => [],
      issueGrant: async () => {
        if (failure) throw failure;
        return {
          grant: {
            id: `tgr_${'0'.repeat(25)}1`,
            target_id: AGENT,
            target_version: 1,
            audience: ORIGIN,
            expires_at: new Date(Date.now() + HOUR).toISOString(),
            revoked_at: null,
          },
          secret: `sess_gr_${'A'.repeat(43)}`,
        };
      },
      revokeGrant: async () => {
        throw new Error('not used');
      },
      start: async () => ({
        invocation: structuredClone(inv),
        replayed: false,
        participantCredential: PARTICIPANT,
      }),
      retrieve: async () => {
        asked.push('retrieve');
        if (failure) throw failure;
        return structuredClone(inv);
      },
      status: async (run, participant) => {
        asked.push('status');
        expect([run, participant]).toEqual([RUN, PARTICIPANT]);
        if (failure) throw failure;
        return {
          id: RUN,
          status: inv.status,
          has_result: inv.result !== null && !restricted,
          ...(exchange ? { exchange } : {}),
        };
      },
      cancel: async () => {
        throw failure ?? new Error('not used');
      },
    };
    const dir = tempDir();
    closers.push(async () => dir.cleanup());
    const store = await ProfileHandleStore.open(
      dir.path,
      'default',
      'https://api.sess.test',
      'synthetic-owner-key-one',
    );
    const { connect } = createSessMcpServer({
      context: async () => ({
        client: { sessions: {} as never, receipts: {} as never, runs: ops },
        store,
        maxWaitMs: 0,
        startOrigin: ORIGIN,
      }),
      diagnostics: () => {},
      invoking: true,
    });
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    await connect(serverSide);
    const client = new Client({ name: 'status-test', version: '0.0.0' });
    await client.connect(clientSide);
    closers.push(() => client.close());
    const call = async (name: string, args: Record<string, unknown>) =>
      JSON.parse(((await client.callTool({ name, arguments: args })).content as { text: string }[])[0]!.text);
    await call('sess_invoke', { action: 'allow_start', agent: AGENT });
    await call('sess_invoke', { action: 'start', agent: AGENT, start_id: START, input: {} });
    const check = () => call('sess_read_run', { action: 'run', start_id: START, status: true });
    return {
      asked,
      call,
      check,
      set: (change: Partial<InvocationApi>, isRestricted = false) => {
        Object.assign(inv, change);
        restricted = isRestricted;
      },
      fail: (error: SessError | undefined) => (failure = error),
      exchanging: (next: typeof exchange) => (exchange = next),
      list: () => client.listTools(),
    };
  }

  // Changed expectation: `exchange` is of a run started at an agent's address, which this tool never
  // reads. It was listed and passed on; now it is neither.
  it('lists exactly what it returns: nothing listed is never returned, and nothing returned is unlisted', async () => {
    const r = await runs();
    const listed = (await r.list()).tools.find((t) => t.name === 'sess_read_run')!.outputSchema as any;
    const returned: Record<string, any[]> = {};
    const keep = (result: Record<string, any>) => {
      for (const [key, value] of Object.entries(result)) (returned[key] ??= []).push(value);
    };
    keep(await r.call('sess_read_run', { action: 'list' }));
    // Even if the SDK gave one, no exchange and no link is passed on.
    r.exchanging({ state: 'ready', surface_revision: 2, link: 'https://human.example/n/x' });
    const { progress, run } = listed.properties;
    // The list leaves a status open for clients that keep it (openResult); the exact schema names them.
    const exact = EXACT_STATUS_RESULT_SCHEMAS.sess_read_run as any;
    const statuses: string[] = exact.properties.progress.properties.status.enum;
    for (const status of statuses) {
      const one = await runs();
      one.exchanging({ state: 'pending' });
      const ended = ['completed', 'failed', 'cancelled', 'expired'].includes(status);
      one.set({
        status,
        ...(ended ? { finished_at: new Date().toISOString() } : {}),
        ...(status === 'completed' ? { result: { summary: 'done' } } : {}),
      });
      keep(await one.check());
      keep(await one.call('sess_read_run', { action: 'run', start_id: START }));
      // Once more: an ended run is now answered from this connection's own record.
      keep(await one.check());
    }
    keep(await r.check());
    const keys = (values: object[]) => [...new Set(values.flatMap((v) => Object.keys(v)))].sort();
    const always = (values: object[]) => keys(values).filter((key) => values.every((v) => key in v));
    for (const [name, schema] of Object.entries({ progress, run })) {
      expect(keys(returned[name]!), name).toEqual(Object.keys(schema.properties).sort());
      expect(always(returned[name]!), name).toEqual([...schema.required].sort());
      expect(Object.keys(schema.properties), name).toEqual(Object.keys(exact.properties[name].properties));
      expect(new Set(returned[name]!.map((v) => v.status)), name).toEqual(new Set(statuses));
    }
    expect(Object.keys(progress.properties)).toEqual(['startId', 'id', 'status', 'hasResult', 'note']);
    // `allowed` and `revoked` are sess_invoke's results. The published list shares that schema.
    expect(Object.keys(listed.properties).sort()).toEqual(
      [...Object.keys(returned), 'allowed', 'revoked'].sort(),
    );
    expect(JSON.stringify(returned)).not.toMatch(/exchange|surface|human\.example/);
  });

  it('says of a run Sess does not find only that, for a read and for a check, asked once', async () => {
    const line = 'This connection cannot find or read that run.';
    for (const [args, asked] of [
      [{}, 'retrieve'],
      [{ status: true }, 'status'],
    ] as const) {
      const r = await runs();
      r.fail(new SessError('api', 'x', { status: 404, code: 'NOT_FOUND' }));
      const { error } = await r.call('sess_read_run', { action: 'run', start_id: START, ...args });
      expect(error).toMatchObject({ code: 'NOT_FOUND', message: line, retryable: false });
      expect(r.asked).toEqual([asked]);
      // Nothing was kept of it: the same call is answered once Sess finds the run.
      r.fail(undefined);
      const again = await r.call('sess_read_run', { action: 'run', start_id: START, ...args });
      expect((again.run ?? again.progress).id).toBe(RUN);
      expect(r.asked).toEqual([asked, asked]);
    }
  });

  it('keeps the messages of a start unknown here and of an agent Sess does not find', async () => {
    const r = await runs();
    for (const args of [{}, { status: true }])
      expect(
        (await r.call('sess_read_run', { action: 'run', start_id: 'start-never-made-0001', ...args })).error,
      ).toMatchObject({ code: 'NOT_FOUND', message: AGENT_MESSAGES.runUnknownStart });
    r.fail(new SessError('api', 'x', { status: 404, code: 'NOT_FOUND' }));
    for (const args of [
      { action: 'allow_start', agent: OTHER_AGENT },
      { action: 'cancel', start_id: START },
    ])
      expect((await r.call('sess_invoke', args)).error).toMatchObject({
        code: 'NOT_FOUND',
        message: AGENT_MESSAGES.notFound,
      });
    expect(r.asked).toEqual([]);
  });

  it('says how far a run is, never its result, and leaves the result to be read', async () => {
    const r = await runs();
    expect(await r.check()).toEqual({
      progress: { startId: START, id: RUN, status: 'dispatched', hasResult: false },
    });
    r.set({
      status: 'completed',
      result: { summary: 'private words' },
      finished_at: new Date().toISOString(),
    });
    for (let i = 0; i < 2; i++)
      expect(await r.check()).toEqual({
        progress: { startId: START, id: RUN, status: 'completed', hasResult: true },
      });
    // A restricted result is not said to be none given: hasResult is what a read returns now.
    r.set({}, true);
    expect((await r.check()).progress).toMatchObject({ status: 'completed', hasResult: false });
    r.set({});
    expect(r.asked).toEqual(['status', 'status', 'status', 'status']);
    // The credential that reads the result was kept.
    const read = await r.call('sess_read_run', { action: 'run', start_id: START });
    expect(read.run.result).toEqual({ summary: 'private words' });
    // Ended and recorded here: answered from that record, as a read is.
    expect((await r.check()).progress).toMatchObject({ status: 'completed', hasResult: true });
    expect(r.asked).toEqual(['status', 'status', 'status', 'status', 'retrieve']);
  });

  it('on an older server, or for an unknown run, never reads the run instead', async () => {
    const r = await runs();
    r.fail(new SessError('api', 'x', { status: 401, code: 'STATUS_NOT_SERVED' }));
    expect((await r.check()).error).toMatchObject({
      code: 'NOT_CONFIGURED',
      message: STATUS_MESSAGES.notServed,
    });
    r.fail(new SessError('api', 'x', { status: 404, code: 'NOT_FOUND' }));
    expect((await r.check()).error).toMatchObject({ code: 'NOT_FOUND', message: RUN_NOT_READABLE });
    expect(r.asked).toEqual(['status', 'status']);
    for (const args of [
      { action: 'list', status: true },
      { action: 'run', start_id: START, status: false },
      { action: 'run', status: true },
    ])
      expect((await r.call('sess_read_run', args)).error.code).toBe('INVALID_ARGUMENTS');
    expect(r.asked).toEqual(['status', 'status']);
  });
});
