import { describe, expect, it } from 'vitest';
import { inspect } from 'node:util';
import { Sess, SessError } from '../../src/index.js';
import { API_KEY } from '../fixtures/api.js';

/**
 * `sess.invocations`: a start with a grant (201 admitted, 200 the same start again, 409 a different
 * input), and a run read or cancelled with its participant credential. Three credential kinds stay
 * apart: the owner key is never read for these calls, and no credential reaches an error or event.
 */

const RUN = 'inv_00000000000000000000000001';
// Synthetic, low-entropy: the shapes of the two credentials only.
const GRANT = `sess_gr_${'A'.repeat(43)}`;
const PARTICIPANT = `sess_pc_${'C'.repeat(43)}`;
const ORIGIN = 'https://agent.example';
const REQUEST_ID = 'b7Qd1mX9pL2sV4tY6wZ8aC';
const INPUT = { url: 'https://example.com/page', depth: 1 };

const run = (overrides: Record<string, unknown> = {}) => ({
  id: RUN,
  status: 'admitted',
  reason: null,
  request_id: REQUEST_ID,
  target_version: 1,
  capability: { name: 'summarize', version: '1' },
  created_at: '2026-12-18T10:00:00.000Z',
  expires_at: '2026-12-18T10:15:00.000Z',
  finished_at: null,
  result: null,
  ...overrides,
});
const startBody = (overrides: Record<string, unknown> = {}) => ({
  invocation: run(),
  participant_credential: PARTICIPANT,
  ...overrides,
});

interface Sent {
  method: string;
  url: URL;
  headers: Record<string, string>;
  body: string | undefined;
}
type Reply = { status: number; body?: unknown; headers?: Record<string, string> } | 'network';

function runtime(...replies: Reply[]) {
  const sent: Sent[] = [];
  const events: unknown[] = [];
  let keyReads = 0;
  const fetch = async (input: string | URL | Request, init?: RequestInit) => {
    const headers = Object.fromEntries(
      Object.entries((init?.headers ?? {}) as Record<string, string>).map(([k, v]) => [k.toLowerCase(), v]),
    );
    sent.push({
      method: init?.method ?? 'GET',
      url: new URL(String(input)),
      headers,
      body: typeof init?.body === 'string' ? init.body : undefined,
    });
    const reply = replies.shift();
    if (reply === undefined) throw new Error('unexpected request');
    if (reply === 'network') throw new TypeError('fetch failed');
    return new Response(reply.body === undefined ? null : JSON.stringify(reply.body), {
      status: reply.status,
      headers: { 'content-type': 'application/json; charset=utf-8', ...reply.headers },
    });
  };
  const sess = new Sess({
    apiKey: () => {
      keyReads++;
      return API_KEY;
    },
    fetch: fetch as typeof globalThis.fetch,
    maxRetries: 2,
    onRequestEvent: (event) => events.push(event),
  });
  return { sess, sent, events, keyReads: () => keyReads };
}
const refusal = (status: number, code: string, extra: Record<string, unknown> = {}) => ({
  status,
  body: {
    error: { code, message: 'Refused.', request_id: 'req_00000000-0000-4000-8000-000000000000', ...extra },
  },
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
const start = { grant: GRANT, origin: ORIGIN, requestId: REQUEST_ID, input: INPUT };
/** Nothing a test printed or serialized holds a credential. */
function clean(...values: unknown[]) {
  for (const value of values) {
    const text = `${JSON.stringify(value)} ${inspect(value, { depth: 8 })}`;
    for (const secret of [GRANT, PARTICIPANT, API_KEY]) expect(text).not.toContain(secret);
  }
}

describe('sess.invocations.start', () => {
  it('201 is a new run: sent with the grant from its origin, never the owner key', async () => {
    const { sess, sent, events, keyReads } = runtime({ status: 201, body: startBody() });
    const { data, meta } = await sess.invocations.start(start);
    expect(meta.status).toBe(201);
    expect(data.replayed).toBe(false);
    expect(data.invocation.id).toBe(RUN);
    expect(data.participantCredential).toBe(PARTICIPANT);
    expect(sent).toHaveLength(1);
    expect(`${sent[0]!.method} ${sent[0]!.url.href}`).toBe('POST https://api.sess.si/v1/invocations');
    expect(sent[0]!.headers.authorization).toBe(`Bearer ${GRANT}`);
    expect(sent[0]!.headers.origin).toBe(ORIGIN);
    expect(sent[0]!.headers['idempotency-key']).toBeUndefined();
    expect(JSON.parse(sent[0]!.body!)).toEqual({ request_id: REQUEST_ID, input: INPUT });
    expect(keyReads()).toBe(0);
    clean(data, meta, events);
    expect(Object.keys(data).sort()).toEqual(['invocation', 'replayed']);
  });

  it('200 is the same start again: the same run, replayed', async () => {
    const { sess } = runtime({ status: 200, body: startBody({ invocation: run({ status: 'dispatched' }) }) });
    const { data, meta } = await sess.invocations.start(start);
    expect(meta.status).toBe(200);
    expect(data.replayed).toBe(true);
    expect(data.invocation.status).toBe('dispatched');
  });

  it('any other success status is a protocol fault, the outcome unknown', async () => {
    const { sess } = runtime({ status: 202, body: startBody() });
    const error = await failure(sess.invocations.start(start));
    expect(error).toMatchObject({ kind: 'unknown_outcome', code: 'INVALID_RESPONSE', outcome: 'unknown' });
  });

  it('retries a lost answer with the identical request: the same bytes, grant, origin and request ID', async () => {
    const { sess, sent } = runtime('network', { status: 503 }, { status: 200, body: startBody() });
    const { data } = await sess.invocations.start(start);
    expect(data.replayed).toBe(true);
    expect(sent).toHaveLength(3);
    expect(new Set(sent.map((s) => s.body)).size).toBe(1);
    expect(new Set(sent.map((s) => s.headers.authorization)).size).toBe(1);
    expect(new Set(sent.map((s) => s.headers.origin)).size).toBe(1);
  });

  it('an outcome it cannot tell is unknown_outcome, never success; the resend is the same call', async () => {
    const { sess, sent } = runtime('network', 'network', 'network', { status: 200, body: startBody() });
    const error = await failure(sess.invocations.start(start));
    expect(error).toMatchObject({
      kind: 'unknown_outcome',
      outcome: 'unknown',
      operation: 'invocations.start',
    });
    expect(error.message).toContain('same grant, origin, requestId and input');
    clean(error);
    const resent = await sess.invocations.start(start);
    expect(resent.data.replayed).toBe(true);
    expect(new Set(sent.map((s) => JSON.parse(s.body!).request_id))).toEqual(new Set([REQUEST_ID]));
  });

  it('captures the input when called: a change made while it is in flight is never sent', async () => {
    const { sess, sent } = runtime('network', { status: 201, body: startBody() });
    const input: Record<string, unknown> = { ...INPUT };
    const pending = sess.invocations.start({ ...start, input });
    input.depth = 9;
    await pending;
    expect(sent.map((s) => JSON.parse(s.body!).input)).toEqual([INPUT, INPUT]);
  });

  it('409 IDEMPOTENCY_CONFLICT is a typed refusal: nothing started, never resent', async () => {
    const { sess, sent } = runtime(refusal(409, 'IDEMPOTENCY_CONFLICT'));
    const error = await failure(sess.invocations.start({ ...start, input: { other: true } }));
    expect(error).toMatchObject({
      kind: 'api',
      status: 409,
      code: 'IDEMPOTENCY_CONFLICT',
      outcome: 'rejected',
    });
    expect(error.message).toContain('already used with a different input');
    expect(sent).toHaveLength(1);
    clean(error);
  });

  it('a conflict after an attempt that may have landed stays uncertain, never a refusal', async () => {
    const { sess } = runtime('network', refusal(409, 'IDEMPOTENCY_CONFLICT'));
    const error = await failure(sess.invocations.start(start));
    expect(error).toMatchObject({
      kind: 'unknown_outcome',
      outcome: 'unknown',
      code: 'IDEMPOTENCY_CONFLICT',
    });
  });

  it('a grant that ended while an attempt was uncertain is reported uncertain, not refused', async () => {
    const { sess } = runtime('network', refusal(404, 'NOT_FOUND'));
    const error = await failure(sess.invocations.start(start));
    expect(error).toMatchObject({ kind: 'unknown_outcome', outcome: 'unknown', status: 404 });
  });

  it('definite refusals start nothing and are not retried', async () => {
    for (const [reply, code] of [
      [refusal(404, 'NOT_FOUND'), 'NOT_FOUND'],
      [refusal(409, 'TARGET_VERSION_CONFLICT'), 'TARGET_VERSION_CONFLICT'],
      [refusal(422, 'VALIDATION_FAILED'), 'VALIDATION_FAILED'],
      [refusal(413, 'PAYLOAD_TOO_LARGE'), 'PAYLOAD_TOO_LARGE'],
      [
        { ...refusal(429, 'RATE_LIMITED', { reason: 'client_daily' }), headers: { 'retry-after': '3600' } },
        'RATE_LIMITED',
      ],
    ] as const) {
      const { sess, sent } = runtime(reply);
      const error = await failure(sess.invocations.start(start));
      expect(error).toMatchObject({ kind: 'api', code, outcome: 'rejected' });
      expect(sent).toHaveLength(1);
      clean(error);
    }
  });

  it('a rate limit keeps its reason and wait', async () => {
    const { sess } = runtime({
      ...refusal(429, 'RATE_LIMITED', { reason: 'client_daily' }),
      headers: { 'retry-after': '3600' },
    });
    const error = await failure(sess.invocations.start(start));
    expect(error).toMatchObject({ reason: 'client_daily', retryAfterMs: 3_600_000 });
  });

  it('refuses a run that names another start, or no participant credential', async () => {
    for (const body of [
      startBody({ invocation: run({ request_id: 'another-request-id-0001' }) }),
      startBody({ participant_credential: GRANT }),
    ]) {
      const { sess } = runtime({ status: 201, body });
      const error = await failure(sess.invocations.start(start));
      expect(error).toMatchObject({ kind: 'unknown_outcome', code: 'INVALID_RESPONSE' });
      clean(error);
    }
  });

  it('keeps the credential kinds apart: a wrong kind is refused before anything is read or sent', async () => {
    const { sess, sent, keyReads } = runtime();
    for (const grant of [API_KEY, PARTICIPANT, `sess_sk_${'A'.repeat(43)}`, ''])
      expect((await failure(sess.invocations.start({ ...start, grant }))).outcome).toBe('not_sent');
    for (const origin of ['http://agent.example', 'https://agent.example/', 'null'])
      expect((await failure(sess.invocations.start({ ...start, origin }))).outcome).toBe('not_sent');
    for (const requestId of ['short', 'has space in it 00000', 'x'.repeat(65)])
      expect((await failure(sess.invocations.start({ ...start, requestId }))).outcome).toBe('not_sent');
    for (const input of [null, [], 'text'])
      expect((await failure(sess.invocations.start({ ...start, input: input as never }))).outcome).toBe(
        'not_sent',
      );
    expect(sent).toHaveLength(0);
    expect(keyReads()).toBe(0);
  });

  it('a message that would carry a credential is never relayed', async () => {
    const { sess } = runtime(
      refusal(404, 'NOT_FOUND', { message: `Unknown grant ${GRANT}`, request_id: GRANT }),
    );
    const error = await failure(sess.invocations.start(start));
    clean(error);
    expect(error.requestId).toBeUndefined();
  });

  it('newRequestId makes a fresh 22-character request ID each time', () => {
    const { sess } = runtime();
    const a = sess.invocations.newRequestId();
    const b = sess.invocations.newRequestId();
    expect(a).toMatch(/^[A-Za-z0-9_-]{22}$/);
    expect(a).not.toBe(b);
  });
});

describe('sess.invocations: read and cancel with the participant credential', () => {
  it('reads the run with its participant credential, never the owner key or the grant', async () => {
    const done = run({
      status: 'completed',
      finished_at: '2026-12-18T10:02:00.000Z',
      result: { summary: 'ok' },
    });
    const { sess, sent, keyReads } = runtime({ status: 200, body: done });
    const { data } = await sess.invocations.retrieve(RUN, PARTICIPANT);
    expect(data.result).toEqual({ summary: 'ok' });
    expect(`${sent[0]!.method} ${sent[0]!.url.pathname}`).toBe(`GET /v1/invocations/${RUN}`);
    expect(sent[0]!.headers.authorization).toBe(`Bearer ${PARTICIPANT}`);
    expect(sent[0]!.headers.origin).toBeUndefined();
    expect(sent[0]!.url.href).not.toContain(PARTICIPANT);
    expect(keyReads()).toBe(0);
  });

  it('cancels, retrying safely; a run that already ended is a definite 409', async () => {
    const cancelled = run({
      status: 'cancelled',
      reason: 'cancelled',
      finished_at: '2026-12-18T10:01:00.000Z',
    });
    const { sess, sent } = runtime(
      'network',
      { status: 200, body: cancelled },
      refusal(409, 'INVOCATION_TERMINAL'),
    );
    const { data } = await sess.invocations.cancel(RUN, PARTICIPANT);
    expect(data.status).toBe('cancelled');
    expect(sent.map((s) => `${s.method} ${s.url.pathname}`)).toEqual([
      `POST /v1/invocations/${RUN}/cancel`,
      `POST /v1/invocations/${RUN}/cancel`,
    ]);
    const error = await failure(sess.invocations.cancel(RUN, PARTICIPANT));
    expect(error).toMatchObject({ code: 'INVOCATION_TERMINAL', outcome: 'rejected' });
  });

  it('refuses another run in the answer, and a wrong credential kind before sending', async () => {
    const { sess, sent } = runtime({ status: 200, body: run({ id: 'inv_00000000000000000000000002' }) });
    expect((await failure(sess.invocations.retrieve(RUN, PARTICIPANT))).code).toBe('INVALID_RESPONSE');
    for (const credential of [GRANT, API_KEY, ''])
      expect((await failure(sess.invocations.cancel(RUN, credential))).outcome).toBe('not_sent');
    expect(
      (await failure(sess.invocations.retrieve('tgt_00000000000000000000000001', PARTICIPANT))).outcome,
    ).toBe('not_sent');
    expect(sent).toHaveLength(1);
  });

  it('a 401 for a participant credential never speaks of the API key', async () => {
    const { sess } = runtime(refusal(401, 'UNAUTHORIZED'));
    const error = await failure(sess.invocations.retrieve(RUN, PARTICIPANT));
    expect(error.message).not.toContain('API key');
  });
});
