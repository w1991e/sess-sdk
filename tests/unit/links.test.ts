// Reading, answering and keeping a person's private Sess link,
// against a mocked fetch. The link is a bearer secret: no request carries a cookie or an
// Authorization header, and no error, request event or printed value carries the link.
import { createHash } from 'node:crypto';
import { inspect } from 'node:util';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import {
  answerLink,
  keepLink,
  linkGrant,
  linkStatus,
  newLinkGrant,
  readLink,
  repeatLinkAnswer,
  SessError,
  waitLink,
  type LinkRead,
  type RequestEvent,
} from '../../src/index.js';
import { ANSWERING, INTERACTION, json, LINK_HELP, LINK_READ } from '../fixtures/api.js';

const CODE = 'SyntheticLinkCode00001';
const LINK = `https://sess.example/n/${CODE}`;
const ACTIVE = {
  ...LINK_READ,
  state: 'active',
  surface_revision: 1,
  action_expires_at: '2026-12-14T09:00:00.000Z',
  interaction: { ...INTERACTION, response_policy: 'first' },
  response_schema: { type: 'object', properties: { amount: { type: 'number' } } },
  answering: ANSWERING,
  help: LINK_HELP,
};
const KEPT = `{"type":"sess.kept-conversation","version":4,"rounds":[]}`;

interface Call {
  url: string;
  init: RequestInit;
  headers: Record<string, string>;
  body: unknown;
}
function mockFetch(...responses: (Response | Error)[]) {
  const calls: Call[] = [];
  const fetch = vi.fn(async (url: string | URL | Request, init: RequestInit = {}) => {
    const headers = Object.fromEntries(
      Object.entries((init.headers ?? {}) as Record<string, string>).map(([k, v]) => [k.toLowerCase(), v]),
    );
    calls.push({
      url: String(url),
      init,
      headers,
      body: typeof init.body === 'string' ? JSON.parse(init.body) : undefined,
    });
    const next = responses.shift();
    if (next === undefined) throw new Error('no more responses');
    if (next instanceof Error) throw next;
    return next;
  });
  return { fetch: fetch as unknown as typeof globalThis.fetch, calls };
}
const refusal = (status: number, code: string, extra: Record<string, unknown> = {}, headers = {}) =>
  json({ error: { code, message: 'Refused.', request_id: 'req_1', ...extra } }, status, headers);
const ack = (revision = 1) => json({ status: 'accepted', surface_revision: revision });

async function refusedWith(promise: Promise<unknown>): Promise<SessError> {
  try {
    await promise;
  } catch (e) {
    expect(e).toBeInstanceOf(SessError);
    return e as SessError;
  }
  throw new Error('expected a refusal');
}
/** Nothing the caller can see carries the link's code. */
function expectNoLink(value: unknown) {
  const text = `${JSON.stringify(value)} ${inspect(value)} ${value instanceof Error ? value.message : ''}`;
  expect(text).not.toContain(CODE);
}
function noCredentials(call: Call) {
  expect(call.headers.authorization).toBeUndefined();
  expect(call.headers.cookie).toBeUndefined();
  expect(call.init.credentials).toBe('omit');
  expect(call.init.redirect).toBe('manual');
}

describe('readLink', () => {
  it('reads the link as JSON with no credential', async () => {
    const { fetch, calls } = mockFetch(json(ACTIVE));
    const read = await readLink(LINK, { fetch });
    expect(read.data).toEqual(ACTIVE);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe(LINK);
    expect(calls[0]!.init.method).toBe('GET');
    expect(calls[0]!.headers.accept).toBe('application/json');
    noCredentials(calls[0]!);
  });

  it('takes the waiting view', async () => {
    const waiting = {
      ...LINK_READ,
      state: 'waiting',
      surface_revision: 1,
      can_receive_next: true,
      help: LINK_HELP,
    };
    const { fetch } = mockFetch(json(waiting));
    expect((await readLink(LINK, { fetch })).data).toEqual(waiting);
  });

  it.each([
    [
      'a question while waiting',
      {
        ...LINK_READ,
        state: 'waiting',
        surface_revision: 1,
        interaction: ACTIVE.interaction,
        help: LINK_HELP,
      },
    ],
    ['no help', { ...ACTIVE, help: undefined }],
    ['a help without its known members', { ...ACTIVE, help: { what: 'w' } }],
  ])('refuses a read that does not match the contract: %s', async (_why, body) => {
    const { fetch } = mockFetch(json(body));
    expect((await refusedWith(readLink(LINK, { fetch }))).code).toBe('INVALID_RESPONSE');
  });

  // Six string members and an optional `skill`; an unknown member is ignored.
  describe('help', () => {
    const HELP = LINK_HELP;

    it('takes the six members, with or without skill', async () => {
      const { fetch } = mockFetch(
        json({ ...ACTIVE, help: HELP }),
        json({ ...ACTIVE, help: { ...HELP, skill: 's' } }),
      );
      expect((await readLink(LINK, { fetch })).data.help).toEqual(HELP);
      expect((await readLink(LINK, { fetch })).data.help).toEqual({ ...HELP, skill: 's' });
    });

    // Signed 2026-12-14: the one named optional member, and no other.
    it('returns sess_uses as served, and still ignores every other unknown string', async () => {
      const sess_uses = 'Sess supports private questions. https://sess.example/llms.txt';
      const { fetch } = mockFetch(
        json({ ...ACTIVE, help: { ...HELP, sess_uses } }),
        json({ ...ACTIVE, help: { ...HELP, sess_uses, also: 'other words' } }),
      );
      expect((await readLink(LINK, { fetch })).data.help).toEqual({ ...HELP, sess_uses });
      expect((await readLink(LINK, { fetch })).data.help).toEqual({ ...HELP, sess_uses });
    });

    it('ignores an unknown member, whatever it is: the read is the same as without it', async () => {
      for (const a_later_member of ['later words', 1, null, { text: 'x' }]) {
        const { fetch } = mockFetch(json({ ...ACTIVE, help: { ...HELP, a_later_member } }));
        expect((await readLink(LINK, { fetch })).data).toEqual({
          ...ACTIVE,
          answering: ANSWERING,
          help: HELP,
        });
      }
    });

    it.each([
      ['a skill that is not a string', { ...HELP, skill: 1 }],
      ['a sess_uses that is a list', { ...HELP, sess_uses: ['private questions'] }],
      ['a sess_uses that is null', { ...HELP, sess_uses: null }],
      ['a known member that is not a string', { ...HELP, guide: 1 }],
      ['help that is not an object', 'words'],
    ])('refuses %s', async (_why, help) => {
      const { fetch } = mockFetch(json({ ...ACTIVE, help }));
      const e = await refusedWith(readLink(LINK, { fetch }));
      expect([e.kind, e.code]).toEqual(['protocol', 'INVALID_RESPONSE']);
      expectNoLink(e);
    });
  });

  it('a page in place of JSON is LINK_PAGE_ONLY: answered on its page, not here', async () => {
    const { fetch } = mockFetch(
      new Response('<!doctype html>', { headers: { 'content-type': 'text/html; charset=utf-8' } }),
    );
    const e = await refusedWith(readLink(LINK, { fetch }));
    expect(e.kind).toBe('api');
    expect(e.code).toBe('LINK_PAGE_ONLY');
    expect(e.message).toBe('This link is answered on its page, not here.');
    expectNoLink(e);
  });

  it('an unknown or closed link is the API’s 404 NOT_FOUND, not retried', async () => {
    const { fetch, calls } = mockFetch(refusal(404, 'NOT_FOUND'));
    const e = await refusedWith(readLink(LINK, { fetch }));
    expect([e.kind, e.status, e.code]).toEqual(['api', 404, 'NOT_FOUND']);
    expect(calls).toHaveLength(1);
    expectNoLink(e);
  });

  it.each([
    ['http', `http://sess.example/n/${CODE}`],
    ['a query', `${LINK}?x=1`],
    ['a fragment', `${LINK}#x`],
    ['credentials', `https://u:p@sess.example/n/${CODE}`],
    ['a short code', 'https://sess.example/n/short'],
    ['a sub-path', `${LINK}/keep`],
    // Changed expectation (the public start): `/a/` and an inbox's name is now a public link that
    // reads; an `/a/` path that is not an inbox's name is still refused.
    ['an /a/ path that is not an inbox’s name', `https://sess.example/a/${CODE}_x`],
    ['spaces', ` ${LINK}`],
  ])('refuses a link with %s before sending, without echoing it', async (_why, link) => {
    const { fetch, calls } = mockFetch();
    const e = await refusedWith(readLink(link, { fetch }));
    expect([e.kind, e.code, e.outcome]).toEqual(['configuration', 'INVALID_LINK', 'not_sent']);
    expect(calls).toHaveLength(0);
    expectNoLink(e);
  });

  it('takes a legacy /s/ link and a URL object', async () => {
    const legacy = `https://sess.example/s/${'L'.repeat(43)}`;
    const { fetch, calls } = mockFetch(json(ACTIVE), json(ACTIVE));
    await readLink(legacy, { fetch });
    await readLink(new URL(LINK), { fetch });
    expect(calls.map((c) => c.url)).toEqual([legacy, LINK]);
  });

  it('request events and request ids never carry the link', async () => {
    const events: RequestEvent[] = [];
    const { fetch } = mockFetch(refusal(404, 'NOT_FOUND', { request_id: CODE }, { 'x-request-id': CODE }));
    const e = await refusedWith(
      readLink(LINK, { fetch, onRequestEvent: (event) => void events.push(event) }),
    );
    expect(e.requestId).toBeUndefined();
    expect(events).toHaveLength(1);
    expect(events[0]!.operation).toBe('links.read');
    expectNoLink(events);
    expectNoLink(e);
  });
});

describe('newLinkGrant and linkGrant', () => {
  it('make the Keep commitment: kg- and the base64url SHA-256 of the secret under sess.keep-grant/v1', () => {
    const grant = newLinkGrant();
    expect(grant.secret).toMatch(/^[A-Za-z0-9_-]{43}$/);
    const expected = createHash('sha256')
      .update(`sess.keep-grant/v1\u0000${grant.secret}`, 'utf8')
      .digest('base64url');
    expect(grant.clientEventId).toBe(`kg-${expected}`);
    expect(linkGrant(grant.secret).clientEventId).toBe(grant.clientEventId);
    expect(newLinkGrant().secret).not.toBe(grant.secret);
  });

  it('keep the secret out of JSON and inspection', () => {
    const grant = newLinkGrant();
    expect(JSON.stringify(grant)).not.toContain(grant.secret);
    expect(inspect(grant)).not.toContain(grant.secret);
    expect(JSON.stringify({ grant })).toContain(grant.clientEventId);
  });

  it('refuse a secret that is not one', () => {
    expect(() => linkGrant('short')).toThrow(SessError);
  });
});

describe('answerLink', () => {
  // The read the answer was decided on: with it, one request is made.
  let read: LinkRead;
  beforeAll(async () => {
    read = (await readLink(LINK, { fetch: mockFetch(json(ACTIVE)).fetch })).data;
  });
  const answerOf = (grant = newLinkGrant()) => ({
    surface_revision: 1,
    action_id: 'submit',
    data: { amount: 120 },
    grant,
  });

  it('sends exactly the four members to the link, with no cookie or Authorization', async () => {
    const { fetch, calls } = mockFetch(ack());
    const input = answerOf();
    const result = await answerLink(LINK, input, { read, fetch });
    expect(result.data).toEqual({ status: 'accepted', surface_revision: 1 });
    expect(calls).toHaveLength(1);
    const call = calls[0]!;
    expect(call.url).toBe(LINK);
    expect(call.init.method).toBe('POST');
    expect(call.headers['content-type']).toBe('application/json');
    expect(call.headers.accept).toBe('application/json');
    noCredentials(call);
    expect(call.body).toEqual({
      surface_revision: 1,
      action_id: 'submit',
      data: { amount: 120 },
      client_event_id: input.grant.clientEventId,
    });
    // The secret never leaves with the answer.
    expect(JSON.stringify(call.body)).not.toContain(input.grant.secret);
  });

  it('resends a transient failure with the same body and the same client event ID', async () => {
    const { fetch, calls } = mockFetch(refusal(503, 'SERVICE_UNAVAILABLE'), new TypeError('network'), ack());
    const input = answerOf();
    const result = await answerLink(LINK, input, { read, fetch, maxRetries: 2 });
    expect(result.meta.attempts).toBe(3);
    expect(calls).toHaveLength(3);
    expect(calls[1]!.body).toEqual(calls[0]!.body);
    expect(calls[2]!.body).toEqual(calls[0]!.body);
  });

  it('a send whose outcome is not known is unknown_outcome, never success; a later call with the same grant resends the same body', async () => {
    const input = answerOf();
    const first = mockFetch(new TypeError('network'), new TypeError('network'));
    const e = await refusedWith(answerLink(LINK, input, { read, fetch: first.fetch, maxRetries: 1 }));
    expect([e.kind, e.outcome, e.operation]).toEqual(['unknown_outcome', 'unknown', 'links.answer']);
    expect(e.message).toMatch(/same grant/);
    expectNoLink(e);
    const second = mockFetch(ack());
    await repeatLinkAnswer(LINK, { ...input, grant: linkGrant(input.grant.secret) }, { fetch: second.fetch });
    expect(second.calls[0]!.body).toEqual(first.calls[0]!.body);
  });

  it('a definite refusal after an uncertain attempt stays uncertain', async () => {
    const { fetch } = mockFetch(new TypeError('network'), refusal(409, 'SESSION_REVISION_CONFLICT'));
    const e = await refusedWith(answerLink(LINK, answerOf(), { read, fetch, maxRetries: 1 }));
    expect([e.kind, e.outcome]).toEqual(['unknown_outcome', 'unknown']);
  });

  it.each([
    [409, 'SESSION_REVISION_CONFLICT', {}],
    [409, 'IDEMPOTENCY_CONFLICT', {}],
    [409, 'SESSION_COMPLETED', {}],
    [409, 'RESPONSE_LIMIT_REACHED', {}],
    [403, 'ACTION_NOT_ALLOWED', {}],
    [404, 'NOT_FOUND', {}],
    [413, 'PAYLOAD_TOO_LARGE', {}],
    [415, 'INVALID_SCHEMA', {}],
    [400, 'ACTION_NOT_FOUND', {}],
    [400, 'INVALID_SCHEMA', { field: '/data/amount', expected: 'a number' }],
    [422, 'VALIDATION_FAILED', { field: '/data/amount' }],
  ])('a %i %s is a typed refusal: rejected, not retried', async (status, code, extra) => {
    const { fetch, calls } = mockFetch(refusal(status, code, extra));
    const e = await refusedWith(answerLink(LINK, answerOf(), { read, fetch }));
    expect([e.kind, e.status, e.code, e.outcome, e.attempts]).toEqual(['api', status, code, 'rejected', 1]);
    if ('field' in extra) expect(e.field).toBe('/data/amount');
    else expect(e.field).toBeUndefined();
    expect(e.limit).toBeUndefined();
    expect(calls).toHaveLength(1);
    expectNoLink(e);
  });

  it('a redirect, or an acknowledgment of another revision, is unknown_outcome', async () => {
    for (const response of [
      new Response(null, { status: 302, headers: { location: 'https://elsewhere.example/' } }),
      ack(2),
    ]) {
      const { fetch, calls } = mockFetch(response);
      const e = await refusedWith(answerLink(LINK, answerOf(), { read, fetch }));
      expect([e.kind, e.outcome]).toEqual(['unknown_outcome', 'unknown']);
      expect(calls).toHaveLength(1);
      expectNoLink(e);
    }
  });

  it('http is refused without the flag, and on any host but this computer with it; nothing is sent', async () => {
    const path = `/n/${CODE}`;
    const { fetch, calls } = mockFetch(ack());
    for (const [link, options] of [
      [`http://localhost:3000${path}`, {}],
      [`http://127.0.0.1:3000${path}`, {}],
      [`http://sess.example${path}`, { allowInsecureLocalhost: true }],
      [`http://localhost.sess.example${path}`, { allowInsecureLocalhost: true }],
    ] as const) {
      const e = await refusedWith(answerLink(link, answerOf(), { read, fetch, ...options }));
      expect([e.kind, e.code, e.outcome]).toEqual(['configuration', 'INVALID_LINK', 'not_sent']);
      expectNoLink(e);
    }
    expect(calls).toHaveLength(0);
    const local = { allowInsecureLocalhost: true };
    const own = await readLink(`http://localhost:3000${path}`, {
      fetch: mockFetch(json(ACTIVE)).fetch,
      ...local,
    });
    await answerLink(`http://localhost:3000${path}`, answerOf(), { read: own.data, fetch, ...local });
    expect(calls).toHaveLength(1);
  });

  it('checks its input before anything is sent', async () => {
    const { fetch, calls } = mockFetch();
    const good = answerOf();
    for (const bad of [
      { ...good, surface_revision: 0 },
      { ...good, action_id: 'Submit' },
      { ...good, data: [] as unknown as Record<string, unknown> },
      { ...good, grant: { secret: good.grant.secret, clientEventId: good.grant.clientEventId } },
    ]) {
      const e = await refusedWith(answerLink(LINK, bad, { read, fetch }));
      expect([e.kind, e.outcome]).toEqual(['configuration', 'not_sent']);
    }
    expect(calls).toHaveLength(0);
  });
});

describe('keepLink', () => {
  it('posts the secret to LINK/keep and returns the file exactly as sent', async () => {
    const { fetch, calls } = mockFetch(
      new Response(KEPT, { headers: { 'content-type': 'application/json; charset=utf-8' } }),
    );
    const grant = newLinkGrant();
    const kept = await keepLink(LINK, grant, { fetch });
    expect(kept.data.text).toBe(KEPT);
    expect(kept.data.file.type).toBe('sess.kept-conversation');
    expect(calls[0]!.url).toBe(`${LINK}/keep`);
    expect(calls[0]!.body).toEqual({ grants: [grant.secret] });
    noCredentials(calls[0]!);
  });

  it('no accepted answer for the grant is 404 NOT_FOUND with its reason', async () => {
    const { fetch } = mockFetch(refusal(404, 'NOT_FOUND', { reason: 'no_authorized_rounds' }));
    const e = await refusedWith(keepLink(LINK, newLinkGrant(), { fetch }));
    expect([e.status, e.code, e.reason]).toEqual([404, 'NOT_FOUND', 'no_authorized_rounds']);
    expectNoLink(e);
  });

  it('refuses a file that is not a kept file', async () => {
    const { fetch } = mockFetch(json({ type: 'other' }));
    expect((await refusedWith(keepLink(LINK, newLinkGrant(), { fetch }))).code).toBe('INVALID_RESPONSE');
  });
});

describe('linkStatus and waitLink', () => {
  it('reads LINK/status', async () => {
    const { fetch, calls } = mockFetch(json({ state: 'waiting', revision: 1 }));
    expect((await linkStatus(LINK, { fetch })).data).toEqual({ state: 'waiting', revision: 1 });
    expect(calls[0]!.url).toBe(`${LINK}/status`);
    noCredentials(calls[0]!);
  });

  it('waits while waiting, honours a 429’s Retry-After, and returns when the sender asks again', async () => {
    const { fetch, calls } = mockFetch(
      json({ state: 'waiting', revision: 1 }),
      refusal(429, 'RATE_LIMITED', {}, { 'retry-after': '1' }),
      json({ state: 'active', revision: 2 }),
    );
    const started = Date.now();
    const status = await waitLink(LINK, { fetch, revision: 1, intervalMs: 1000, waitMs: 8000 });
    expect(status).toEqual({ state: 'active', revision: 2 });
    expect(calls).toHaveLength(3);
    expect(Date.now() - started).toBeGreaterThanOrEqual(1900);
  });

  it('returns on completion and ends on a 404', async () => {
    const done = mockFetch(json({ state: 'completed', revision: 1 }));
    expect(await waitLink(LINK, { fetch: done.fetch, revision: 1 })).toEqual({
      state: 'completed',
      revision: 1,
    });
    const gone = mockFetch(
      new Response('<!doctype html>', { status: 404, headers: { 'content-type': 'text/html' } }),
    );
    const e = await refusedWith(waitLink(LINK, { fetch: gone.fetch, revision: 1 }));
    expect(e.status).toBe(404);
    expectNoLink(e);
  });

  it('ends at its deadline with wait_ended WAIT_TIMEOUT', async () => {
    const { fetch } = mockFetch(
      json({ state: 'waiting', revision: 1 }),
      json({ state: 'waiting', revision: 1 }),
    );
    const e = await refusedWith(waitLink(LINK, { fetch, revision: 1, intervalMs: 1000, waitMs: 1200 }));
    expect([e.kind, e.code]).toEqual(['wait_ended', 'WAIT_TIMEOUT']);
    // The wait read the link's status, and an answer was sent before it: it speaks of the wait alone.
    expect(e.message).toBe('The wait ended before the link moved on. This wait sent no answer.');
  });

  it('aborted after a status read, it says that the wait sent no answer', async () => {
    const stop = new AbortController();
    const { fetch, calls } = mockFetch(json({ state: 'waiting', revision: 1 }));
    const waiting = refusedWith(
      waitLink(LINK, { fetch, revision: 1, intervalMs: 1000, waitMs: 8000, signal: stop.signal }),
    );
    setTimeout(() => stop.abort(), 200);
    const e = await waiting;
    expect(calls).toHaveLength(1);
    expect([e.kind, e.message]).toEqual(['aborted', 'The wait was aborted. This wait sent no answer.']);
  });
});
