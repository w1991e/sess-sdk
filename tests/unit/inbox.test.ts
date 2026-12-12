import { describe, expect, it } from 'vitest';
import { readFile } from 'node:fs/promises';
import * as ts from 'typescript';
import { Sess, SessError, type Inbox } from '../../src/index.js';
import { compileAsk } from '../../src/ask.js';
import { API_KEY } from '../fixtures/api.js';

/** Sess Decision 0012 Amendment 5 §6: the SDK's parity for the inbox door (Sess L-588 car 2). */

const INBOX_ID = 'tgt_00000000000000000000000001';
const ASK_ID = 'ask_00000000000000000000000001';
const SESSION_A = 'ses_00000000000000000000000001';
const SESSION_B = 'ses_00000000000000000000000002';
const EVENT_A = 'evt_00000000000000000000000001';
const EVENT_B = 'evt_00000000000000000000000002';
const question = {
  question: 'What should we go over on Friday?',
  fields: [{ name: 'topic', label: 'Topic', type: 'text' }],
} as const;
const interaction = { ...compileAsk(question).interaction, response_policy: 'first' };

function inbox(overrides: Partial<Record<keyof Inbox, unknown>> = {}): Record<string, unknown> {
  return {
    id: INBOX_ID,
    type: 'inbox',
    ask_id: ASK_ID,
    name: 'chemistry-4b',
    address: 'https://sess.si/a/chemistry-4b',
    status: 'paused',
    interaction,
    started: 0,
    limits: { daily_starts: 100, active_children: 100 },
    created_at: '2026-12-12T10:00:00.000Z',
    retired_at: null,
    ...overrides,
  };
}
function answer(session: string, event: string, acknowledged: string | null = null) {
  return {
    session_id: session,
    status: 'completed',
    started_at: '2026-12-12T10:01:00.000Z',
    completed_at: '2026-12-12T10:02:00.000Z',
    response: {
      event_id: event,
      sequence: 1,
      revision: 1,
      action_id: 'submit',
      data: { topic: 'Moles' },
      actor: { assurance: 'link_holder' },
      accepted_at: '2026-12-12T10:02:00.000Z',
      receipt: null,
      acknowledged_at: acknowledged,
    },
  };
}

interface Sent {
  method: string;
  url: URL;
  headers: Record<string, string>;
  body: unknown;
}
type Reply = { status: number; body?: unknown; headers?: Record<string, string> } | 'network';

/** A scripted Sess: each request takes the next reply; every request is recorded. */
function runtime(...replies: Reply[]) {
  const sent: Sent[] = [];
  const fetch = async (input: string | URL | Request, init?: RequestInit) => {
    const headers = Object.fromEntries(
      Object.entries((init?.headers ?? {}) as Record<string, string>).map(([k, v]) => [k.toLowerCase(), v]),
    );
    sent.push({
      method: init?.method ?? 'GET',
      url: new URL(String(input)),
      headers,
      body: typeof init?.body === 'string' ? JSON.parse(init.body) : undefined,
    });
    const reply = replies.shift();
    if (reply === undefined) throw new Error('unexpected request');
    if (reply === 'network') throw new TypeError('fetch failed');
    return new Response(reply.body === undefined ? null : JSON.stringify(reply.body), {
      status: reply.status,
      headers: { 'content-type': 'application/json; charset=utf-8', ...reply.headers },
    });
  };
  const sess = new Sess({ apiKey: API_KEY, fetch: fetch as typeof globalThis.fetch, maxRetries: 2 });
  return { sess, sent };
}
const refusal = (status: number, code: string, message: string, extra: Record<string, unknown> = {}) => ({
  status,
  body: { error: { code, message, request_id: 'req_00000000-0000-4000-8000-000000000000', ...extra } },
});
async function failure(promise: Promise<unknown>): Promise<SessError> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof SessError) return error;
    throw error;
  }
  throw new Error('resolved');
}

describe('sess.inbox(...): create', () => {
  it('sends the name and the question as sess.ask compiles it, with one Idempotency-Key', async () => {
    const { sess, sent } = runtime({ status: 201, body: inbox({ status: 'active' }) });
    const created = await sess.inbox({ name: 'chemistry-4b', ...question, shared: true });
    expect(created.address).toBe('https://sess.si/a/chemistry-4b');
    expect(created.status).toBe('active');
    expect(sent).toHaveLength(1);
    const [request] = sent;
    expect(`${request!.method} ${request!.url.pathname}`).toBe('POST /v1/inboxes');
    expect(request!.body).toEqual({
      name: 'chemistry-4b',
      interaction: compileAsk(question).interaction,
      shared: true,
    });
    expect(request!.headers['idempotency-key']).toMatch(/^[0-9a-f-]{36}$/);
    expect(request!.headers['if-match']).toBeUndefined();
    // The credential travels in the Authorization header only, never in a URL.
    expect(request!.headers.authorization).toBe(`Bearer ${API_KEY}`);
    expect(request!.url.href).not.toContain(API_KEY);
  });

  it('leaves shared out when it is not given (Sess starts the inbox paused)', async () => {
    const { sess, sent } = runtime({ status: 201, body: inbox() });
    await sess.inbox({ name: 'chemistry-4b', ...question });
    expect(sent[0]!.body).not.toHaveProperty('shared');
  });

  it('retries an uncertain attempt with the same key, so Sess replays the first create', async () => {
    const { sess, sent } = runtime('network', { status: 503 }, { status: 201, body: inbox() });
    const created = await sess.inbox({ name: 'chemistry-4b', ...question });
    expect(created.id).toBe(INBOX_ID);
    expect(sent).toHaveLength(3);
    const keys = new Set(sent.map((s) => s.headers['idempotency-key']));
    expect(keys.size).toBe(1);
  });

  it('never claims a create it could not confirm: unknown_outcome with the key to repeat it', async () => {
    const { sess, sent } = runtime('network', 'network', 'network');
    const error = await failure(sess.inbox({ name: 'chemistry-4b', ...question }));
    expect(error.kind).toBe('unknown_outcome');
    expect(error.outcome).toBe('unknown');
    expect(error.idempotencyKey).toBe(sent[0]!.headers['idempotency-key']);
    expect(error.message).toBe(
      'Inbox creation may have succeeded. Send it again with the same idempotencyKey and body: you get the inbox it created, not a second one.',
    );
  });

  it('repeats a create with the caller’s own key', async () => {
    const { sess, sent } = runtime({ status: 201, body: inbox() });
    await sess.inbox({ name: 'chemistry-4b', ...question }, { idempotencyKey: 'create-chemistry-4b' });
    expect(sent[0]!.headers['idempotency-key']).toBe('create-chemistry-4b');
  });

  it('relays Sess’s own message for a definite refusal, once, with nothing created', async () => {
    const cases = [
      refusal(409, 'TARGET_NAME_TAKEN', 'That name is already in use. Choose another.'),
      refusal(
        429,
        'PLAN_LIMIT_REACHED',
        "This workspace has reached its plan's limit of one address. Stop sharing the agent or retire the inbox, or change plan.",
        { reason: 'inbox_limit', limit: 1 },
      ),
      {
        ...refusal(
          429,
          'RATE_LIMITED',
          'Too many new inboxes in 10 minutes. Retry after the time in Retry-After.',
          {
            reason: 'inbox_creations',
          },
        ),
        headers: { 'retry-after': '600' },
      },
      refusal(
        400,
        'VALIDATION_FAILED',
        'A 5-character name needs a paid plan. Choose a longer name, or change plan and call again.',
        { reason: 'plan_required', field: '/name' },
      ),
      refusal(
        403,
        'ACTION_NOT_ALLOWED',
        'This connection was made without access to inboxes. Connect again and allow access to inboxes.',
        { reason: 'inbox_permission_required' },
      ),
    ];
    for (const reply of cases) {
      const { sess, sent } = runtime(reply);
      const error = await failure(sess.inbox({ name: 'chemistry-4b', ...question }));
      const remote = (reply.body as { error: { code: string; message: string; reason?: string } }).error;
      expect(sent).toHaveLength(1);
      expect(error.kind).toBe('api');
      expect(error.outcome).toBe('rejected');
      expect(error.code).toBe(remote.code);
      expect(error.reason).toBe(remote.reason);
      expect(error.message).toBe(remote.message);
      expect(error.apiMessage).toBe(remote.message);
      expect(JSON.parse(JSON.stringify(error)).apiMessage).toBe(remote.message);
    }
  });

  it('checks the question and the name before anything is sent', async () => {
    const tooLong = { name: 'chemistry-4b', ...question, question: 'x'.repeat(61) };
    const cases: unknown[] = [
      tooLong,
      { name: 'chemistry 4b', ...question },
      { name: '', ...question },
      { name: 'chemistry-4b', ...question, fields: [] },
      { name: 'chemistry-4b', ...question, shared: 'yes' },
      { name: 'chemistry-4b', ...question, expires_in: 60 },
      { name: 'chemistry-4b', ...question, respondents: { max: 2 } },
      null,
    ];
    for (const input of cases) {
      const { sess, sent } = runtime();
      const error = await failure(sess.inbox(input as never));
      expect(error.kind).toBe('configuration');
      expect(error.outcome).toBe('not_sent');
      expect(sent).toHaveLength(0);
    }
    const { sess } = runtime();
    const error = await failure(sess.inbox(tooLong));
    expect(error.field).toBe('/question');
    expect(error.limit).toBe(60);
  });
});

describe('sess.inbox: list, retrieve, share, pause and retire', () => {
  it('lists a page, passing the cursor and limit', async () => {
    const { sess, sent } = runtime({ status: 200, body: { inboxes: [inbox()], next_cursor: 'next' } });
    const page = await sess.inbox.list({ cursor: 'abc', limit: 10 });
    expect(page.inboxes[0]!.name).toBe('chemistry-4b');
    expect(page.next_cursor).toBe('next');
    expect(sent[0]!.url.pathname).toBe('/v1/inboxes');
    expect(Object.fromEntries(sent[0]!.url.searchParams)).toEqual({ cursor: 'abc', limit: '10' });
  });

  it('refuses a list that names one inbox twice or an address that is not its name', async () => {
    for (const body of [
      { inboxes: [inbox(), inbox()], next_cursor: null },
      { inboxes: [inbox({ address: 'https://sess.si/a/another-name' })], next_cursor: null },
      { inboxes: [inbox({ address: 'https://sess.si/a/chemistry-4b?x=1' })], next_cursor: null },
      { inboxes: [inbox({ status: 'retired' })], next_cursor: null },
    ]) {
      const { sess } = runtime({ status: 200, body });
      expect((await failure(sess.inbox.list())).kind).toBe('protocol');
    }
  });

  it('retrieves by ID or by name, and refuses another inbox in the answer', async () => {
    const byName = runtime({ status: 200, body: inbox() });
    expect((await byName.sess.inbox.retrieve('Chemistry4B')).id).toBe(INBOX_ID);
    expect(byName.sent[0]!.url.pathname).toBe('/v1/inboxes/Chemistry4B');
    const byId = runtime({ status: 200, body: inbox() });
    expect((await byId.sess.inbox.retrieve(INBOX_ID)).name).toBe('chemistry-4b');
    const other = runtime({
      status: 200,
      body: inbox({ name: 'biology-5a', address: 'https://sess.si/a/biology-5a' }),
    });
    expect((await failure(other.sess.inbox.retrieve('chemistry-4b'))).kind).toBe('protocol');
    const otherId = runtime({ status: 200, body: inbox({ id: 'tgt_00000000000000000000000002' }) });
    expect((await failure(otherId.sess.inbox.retrieve(INBOX_ID))).kind).toBe('protocol');
  });

  it('shares and pauses with PATCH {shared}', async () => {
    const { sess, sent } = runtime(
      { status: 200, body: inbox({ status: 'active' }) },
      { status: 200, body: inbox() },
    );
    expect((await sess.inbox.share('chemistry-4b')).status).toBe('active');
    expect((await sess.inbox.pause('chemistry-4b')).status).toBe('paused');
    expect(sent.map((s) => [s.method, s.url.pathname, s.body])).toEqual([
      ['PATCH', '/v1/inboxes/chemistry-4b', { shared: true }],
      ['PATCH', '/v1/inboxes/chemistry-4b', { shared: false }],
    ]);
  });

  it('relays a refusal to share a retired inbox, with its reason', async () => {
    const { sess, sent } = runtime(
      refusal(409, 'ACTION_NOT_ALLOWED', 'The request could not be completed.', { reason: 'inbox_retired' }),
    );
    const error = await failure(sess.inbox.share('chemistry-4b'));
    expect(sent).toHaveLength(1);
    expect(error.outcome).toBe('rejected');
    expect(error.reason).toBe('inbox_retired');
  });

  it('retires with an empty POST and returns the retired inbox; retired is terminal', async () => {
    const retired = inbox({ status: 'retired', retired_at: '2026-12-12T11:00:00.000Z' });
    const { sess, sent } = runtime({ status: 200, body: retired });
    expect((await sess.inbox.retire('chemistry-4b')).status).toBe('retired');
    expect(sent[0]!.method).toBe('POST');
    expect(sent[0]!.url.pathname).toBe('/v1/inboxes/chemistry-4b/retire');
    expect(sent[0]!.body).toBeUndefined();
    const notRetired = runtime({ status: 200, body: inbox() });
    expect((await failure(notRetired.sess.inbox.retire('chemistry-4b'))).kind).toBe('protocol');
  });

  it('refuses a selector that is not one path segment of an ID or a name', async () => {
    for (const bad of ['', '../asks', 'a/b', 'name?x=1', 'x'.repeat(65), 'two words']) {
      const { sess, sent } = runtime();
      expect((await failure(sess.inbox.retrieve(bad))).outcome).toBe('not_sent');
      expect(sent).toHaveLength(0);
    }
  });
});

describe('sess.inbox.read and sess.inbox.ack', () => {
  it('reads the unread view by default, a page at a time, consuming nothing', async () => {
    const { sess, sent } = runtime({
      status: 200,
      body: {
        inbox_id: INBOX_ID,
        view: 'unacknowledged',
        submissions: [answer(SESSION_A, EVENT_A)],
        next_cursor: 'c2',
      },
    });
    const page = await sess.inbox.read('chemistry-4b', { cursor: 'c1', limit: 20 });
    expect(page.submissions[0]!.response!.data).toEqual({ topic: 'Moles' });
    expect(sent[0]!.method).toBe('GET');
    expect(sent[0]!.url.pathname).toBe('/v1/inboxes/chemistry-4b/submissions');
    expect(Object.fromEntries(sent[0]!.url.searchParams)).toEqual({
      view: 'unacknowledged',
      cursor: 'c1',
      limit: '20',
    });
  });

  it('reads every answer still held with view all', async () => {
    const { sess, sent } = runtime({
      status: 200,
      body: {
        inbox_id: INBOX_ID,
        view: 'all',
        submissions: [
          answer(SESSION_A, EVENT_A, '2026-12-12T12:00:00.000Z'),
          { ...answer(SESSION_B, EVENT_B), status: 'purged', response: null },
        ],
        next_cursor: null,
      },
    });
    const page = await sess.inbox.read(INBOX_ID, { view: 'all' });
    expect(page.submissions).toHaveLength(2);
    expect(sent[0]!.url.searchParams.get('view')).toBe('all');
  });

  it('refuses a page that does not answer what was asked', async () => {
    const bodies = [
      // A read answer in the unread view.
      {
        inbox_id: INBOX_ID,
        view: 'unacknowledged',
        submissions: [answer(SESSION_A, EVENT_A, '2026-12-12T12:00:00.000Z')],
        next_cursor: null,
      },
      // Another view.
      { inbox_id: INBOX_ID, view: 'all', submissions: [], next_cursor: null },
      // A purged answer that still holds one.
      {
        inbox_id: INBOX_ID,
        view: 'unacknowledged',
        submissions: [{ ...answer(SESSION_A, EVENT_A), status: 'purged' }],
        next_cursor: null,
      },
      // One Session twice.
      {
        inbox_id: INBOX_ID,
        view: 'unacknowledged',
        submissions: [answer(SESSION_A, EVENT_A), answer(SESSION_A, EVENT_B)],
        next_cursor: null,
      },
    ];
    for (const body of bodies) {
      const { sess } = runtime({ status: 200, body });
      expect((await failure(sess.inbox.read('chemistry-4b'))).kind).toBe('protocol');
    }
    const other = runtime({
      status: 200,
      body: {
        inbox_id: 'tgt_00000000000000000000000002',
        view: 'unacknowledged',
        submissions: [],
        next_cursor: null,
      },
    });
    expect((await failure(other.sess.inbox.read(INBOX_ID))).kind).toBe('protocol');
  });

  it('acknowledges exact event IDs, and every ID comes back marked or unavailable', async () => {
    const { sess, sent } = runtime({
      status: 200,
      body: {
        acknowledged: [{ event_id: EVENT_A, acknowledged_at: '2026-12-12T12:00:00.000Z' }],
        unavailable: [EVENT_B],
      },
    });
    const done = await sess.inbox.ack('chemistry-4b', [EVENT_A, EVENT_B]);
    expect(done.unavailable).toEqual([EVENT_B]);
    expect(sent[0]!.method).toBe('POST');
    expect(sent[0]!.url.pathname).toBe('/v1/inboxes/chemistry-4b/acknowledgments');
    expect(sent[0]!.body).toEqual({ event_ids: [EVENT_A, EVENT_B] });
  });

  it('retries a lost acknowledgment, which is safe to repeat', async () => {
    const body = {
      acknowledged: [{ event_id: EVENT_A, acknowledged_at: '2026-12-12T12:00:00.000Z' }],
      unavailable: [],
    };
    const { sess, sent } = runtime('network', { status: 200, body });
    await sess.inbox.ack('chemistry-4b', [EVENT_A]);
    expect(sent).toHaveLength(2);
    expect(sent[1]!.body).toEqual(sent[0]!.body);
  });

  it('names exact event IDs only: never empty, over 100, repeated, or anything else', async () => {
    const many = Array.from({ length: 101 }, (_, i) => `evt_${String(i).padStart(26, '0')}`);
    for (const ids of [
      [],
      many,
      [EVENT_A, EVENT_A],
      ['after:evt_00000000000000000000000001'],
      ['*'],
      'evt',
    ]) {
      const { sess, sent } = runtime();
      const error = await failure(sess.inbox.ack('chemistry-4b', ids as never));
      expect(error.outcome).toBe('not_sent');
      expect(sent).toHaveLength(0);
    }
  });

  it('refuses an acknowledgment answer that names an ID not sent or leaves one out', async () => {
    for (const body of [
      { acknowledged: [], unavailable: [] },
      {
        acknowledged: [{ event_id: EVENT_B, acknowledged_at: '2026-12-12T12:00:00.000Z' }],
        unavailable: [EVENT_A],
      },
      {
        acknowledged: [{ event_id: EVENT_A, acknowledged_at: '2026-12-12T12:00:00.000Z' }],
        unavailable: [EVENT_A],
      },
    ]) {
      const { sess } = runtime({ status: 200, body });
      expect((await failure(sess.inbox.ack('chemistry-4b', [EVENT_A]))).kind).toBe('protocol');
    }
  });
});

describe('sess.inbox.checkNames', () => {
  it('checks up to five names in one call, in order, and claims nothing', async () => {
    const { sess, sent } = runtime({
      status: 200,
      body: {
        names: [
          { name: 'chemistry-4b', free: true },
          { name: 'abcde', free: false, reason: 'plan_required' },
          { name: 'taken-name', free: false },
        ],
      },
    });
    const checked = await sess.inbox.checkNames(['Chemistry-4B', 'abcde', 'taken-name']);
    expect(checked.names.map((n) => n.free)).toEqual([true, false, false]);
    expect(sent[0]!.method).toBe('GET');
    expect(sent[0]!.url.pathname).toBe('/v1/address-names');
    expect(sent[0]!.url.searchParams.get('names')).toBe('Chemistry-4B,abcde,taken-name');
  });

  it('refuses a comma, a space, no names or more than five before sending', async () => {
    for (const names of [[], ['a,b'], ['a b'], ['a', 'b', 'c', 'd', 'e', 'f'], ['x'.repeat(65)]]) {
      const { sess, sent } = runtime();
      expect((await failure(sess.inbox.checkNames(names))).kind).toBe('configuration');
      expect(sent).toHaveLength(0);
    }
  });

  it('never retries a refused check (each call counts toward the minute) and relays its line', async () => {
    const { sess, sent } = runtime({
      ...refusal(
        429,
        'RATE_LIMITED',
        'Too many name checks this minute. Retry after the time in Retry-After.',
        {
          reason: 'address_name_checks',
        },
      ),
      headers: { 'retry-after': '1' },
    });
    const error = await failure(sess.inbox.checkNames(['chemistry-4b']));
    expect(sent).toHaveLength(1);
    expect(error.reason).toBe('address_name_checks');
    expect(error.retryAfterMs).toBe(1000);
    expect(error.message).toBe('Too many name checks this minute. Retry after the time in Retry-After.');
  });

  it('refuses an answer for other names, out of order or with a reason on a free name', async () => {
    for (const names of [
      [{ name: 'other-name', free: true }],
      [{ name: 'chemistry-4b', free: true, reason: 'reserved' }],
      [],
    ]) {
      const { sess } = runtime({ status: 200, body: { names } });
      expect((await failure(sess.inbox.checkNames(['chemistry-4b']))).kind).toBe('protocol');
    }
  });
});

describe('relaying Sess’s message', () => {
  it('relays only plain text: never a link, a token, a credential or a control character', async () => {
    const unsafe = [
      'Open https://sess.si/s/AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA to fix it.',
      'See www.example.com.',
      'Your page is /a/chemistry-4b.',
      'Token AAAAAAAAAAAAAAAAAAAAAAAAAAAA leaked.',
      `Key ${API_KEY} refused.`,
      'Bidi ‮ override.',
      'Line\nbreak.',
      'x'.repeat(401),
    ];
    for (const message of unsafe) {
      const { sess } = runtime(refusal(409, 'TARGET_NAME_TAKEN', message));
      const error = await failure(sess.inbox({ name: 'chemistry-4b', ...question }));
      expect(error.apiMessage).toBeUndefined();
      expect(error.message).toBe('The Sess API returned an error. See the status and code fields.');
    }
  });

  it('keeps the fixed message on every route that is not an inbox route', async () => {
    const { sess } = runtime(refusal(404, 'NOT_FOUND', 'The Session was not found.'));
    const error = await failure(sess.sessions.retrieve(SESSION_A));
    expect(error.apiMessage).toBeUndefined();
    expect(error.message).toBe('The Sess API returned an error. See the status and code fields.');
  });
});

describe('README: An inbox', () => {
  it('is at most twelve lines: create, read, then ack, and it runs as written', async () => {
    const readme = (await readFile(new URL('../../README.md', import.meta.url), 'utf8')).replace(
      /\r\n/g,
      '\n',
    );
    const block = /<!-- example:inbox -->\s*```ts\n([\s\S]*?)\n```\s*<!-- \/example:inbox -->/.exec(
      readme,
    )?.[1];
    expect(block).toBeTruthy();
    expect(block!.split('\n').length).toBeLessThanOrEqual(12);
    const order = ['sess.inbox(', 'sess.inbox.read(', 'sess.inbox.ack('].map((call) => block!.indexOf(call));
    expect(order.every((at, i) => at > (order[i - 1] ?? -1))).toBe(true);
    expect(block).not.toMatch(/mode|source|revision|ifMatch|idempotencyKey|cursor/);
    const { sess: scripted, sent } = runtime(
      { status: 201, body: inbox({ status: 'active' }) },
      {
        status: 200,
        body: {
          inbox_id: INBOX_ID,
          view: 'unacknowledged',
          submissions: [
            answer(SESSION_A, EVENT_A),
            { ...answer(SESSION_B, EVENT_B), status: 'purged', response: null },
          ],
          next_cursor: null,
        },
      },
      {
        status: 200,
        body: {
          acknowledged: [{ event_id: EVENT_A, acknowledged_at: '2026-12-12T12:00:00.000Z' }],
          unavailable: [],
        },
      },
    );
    const source = block!.replace(/^import \{ Sess \} from .@sess\.si\/sdk.;\n/m, '');
    const compiled = ts.transpileModule(source, {
      compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext },
    }).outputText;
    const lines: unknown[] = [];
    const execute = new Function('Sess', 'process', 'console', `return (async () => { ${compiled}\n})()`) as (
      SDK: unknown,
      context: { env: Record<string, string> },
      out: { log: (...args: unknown[]) => void },
    ) => Promise<void>;
    await execute(
      function ExampleSess() {
        return scripted;
      },
      { env: { SESS_API_KEY: API_KEY } },
      { log: (...args: unknown[]) => lines.push(args.join(' ')) },
    );
    expect(lines).toEqual(['Share this address: https://sess.si/a/chemistry-4b', 'Moles']);
    expect(sent.map((s) => `${s.method} ${s.url.pathname}`)).toEqual([
      'POST /v1/inboxes',
      'GET /v1/inboxes/chemistry-4b/submissions',
      'POST /v1/inboxes/chemistry-4b/acknowledgments',
    ]);
    expect(sent[2]!.body).toEqual({ event_ids: [EVENT_A] });
  });
});
