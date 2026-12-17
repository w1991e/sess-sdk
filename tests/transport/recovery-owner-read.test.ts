// Sess L-1059, field observation 13 (17 December, production): an owner's `sessions.retrieve`
// answered 504 three times in a row; the SDK retried and gave up with `kind: api, status: 504`, and
// the same read two minutes later succeeded. Reproduced here on isolated fixtures only (the
// synthetic runtime in tests/fixtures/fake-runtime.mjs and scripted fetches; nothing reaches a Sess
// deployment): the give-up is the typed error the docs promise and never a success or another
// Session, the recovered read is the same exchange with the same answer and event identifiers,
// only GETs are sent, the attempt count is the documented `maxRetries` bound, and the spacing is
// the implementation's backoff as it is today. Beside it, as it is today, a 504 is pinned for these
// writes only: Session create, Ask create, redelivery, complete, publish, inbox create, inbox update
// (share) and link answer (not inboxes.ack, inboxes.retire or asks.close).
// Timing: the budget, spacing, recovery and 504-504-200 cases run on vitest's fake clock; the
// others run on real timers, so each one that retries (the other-Session read, complete, publish,
// inbox create, inbox update, link answer) sleeps one real backoff (200 to 300 ms) before each
// resend; the other-Session read makes two calls, so two.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Sess, SessError, answerLink, newLinkGrant, type RequestEvent } from '../../src/index.js';
import { compileAsk } from '../../src/ask.js';
import { createFakeRuntime, FAKE_SESSION_ID, type FakeRuntime } from '../fixtures/fake-runtime.mjs';
import { API_KEY, INTERACTION, SESSION_ID, json, session } from '../fixtures/api.js';

afterEach(() => vi.useRealTimers());

/** A gateway's 504: an HTML page, no Sess error body (what a proxy in front of Sess answers). */
const gateway504 = () =>
  new Response('<html><body>504 Gateway Time-out</body></html>', {
    status: 504,
    headers: { 'content-type': 'text/html' },
  });

/**
 * The SDK's documented retry budget (docs/api.md: `maxRetries`, 2 extra attempts by default, 0 to
 * 10). docs/api.md documents only the count and that the backoff is exponential with jitter and
 * respects Retry-After; the millisecond values asserted below are the implementation's
 * (src/transport.ts, `200 * 2 ** (attempts - 1) + Math.random() * 100`), as it is today.
 */
const DEFAULT_MAX_RETRIES = 2;

async function failure(promise: Promise<unknown>): Promise<SessError> {
  try {
    await promise;
  } catch (e) {
    if (e instanceof SessError) return e;
    throw e;
  }
  throw new Error('expected a SessError');
}

/** Lets the SDK's backoff timers run on the fake clock until `promise` settles. */
async function settle<T>(
  promise: Promise<T>,
): Promise<{ ok: true; value: T } | { ok: false; error: unknown }> {
  const outcome = promise.then(
    (value) => ({ ok: true as const, value }),
    (error: unknown) => ({ ok: false as const, error }),
  );
  await vi.advanceTimersByTimeAsync(10_000);
  return outcome;
}

/** A Session on the synthetic runtime with one accepted, signed answer. */
async function answeredRuntime(): Promise<{ runtime: FakeRuntime; eventId: string }> {
  const runtime = createFakeRuntime();
  const sess = new Sess({ apiKey: API_KEY, fetch: runtime.fetch, maxRetries: 0 });
  await sess.sessions.create({ interaction: INTERACTION });
  const eventId = runtime.answer({ amount: 120 });
  return { runtime, eventId };
}

/** Records when (on the fake clock) each request to the Session left, and its method. */
function timed(runtime: FakeRuntime, fail: (attempt: number) => boolean) {
  const sent: { at: number; method: string; path: string }[] = [];
  runtime.setHook(({ method, path }) => {
    if (path !== `/v1/sessions/${FAKE_SESSION_ID}`) return undefined;
    sent.push({ at: Date.now(), method, path });
    return fail(sent.length) ? gateway504() : undefined;
  });
  return sent;
}

describe('observation 13: a transient owner read, on a fixture', () => {
  // 13: three 504s in a row exhaust the SDK's own budget; the result is the typed api/504 error.
  it('gives up after the documented budget with kind api, status 504, and never a success', async () => {
    vi.useFakeTimers();
    vi.spyOn(Math, 'random').mockReturnValue(0);
    const { runtime } = await answeredRuntime();
    const sent = timed(runtime, () => true);
    const events: RequestEvent[] = [];
    const sess = new Sess({
      apiKey: API_KEY,
      fetch: runtime.fetch,
      onRequestEvent: (e) => void events.push(e),
    });
    const result = await settle(sess.sessions.retrieve(FAKE_SESSION_ID));
    expect(result.ok).toBe(false);
    const error = (result as { error: unknown }).error;
    expect(error).toBeInstanceOf(SessError);
    expect(error).toMatchObject({
      kind: 'api',
      status: 504,
      operation: 'sessions.retrieve',
      attempts: DEFAULT_MAX_RETRIES + 1,
    });
    // A gateway page carries no Sess code; a read has no write outcome; the message is the fixed one.
    expect((error as SessError).code).toBeUndefined();
    expect((error as SessError).outcome).toBeUndefined();
    expect((error as SessError).message).toBe(
      'The Sess API returned an error. See the status and code fields.',
    );
    // No recovery result rides on a read's failure: there is nothing that could be taken for data.
    expect((error as SessError).getRecoveryResult()).toBeUndefined();
    expect(sent).toHaveLength(DEFAULT_MAX_RETRIES + 1);
    expect(events.map((e) => [e.attempt, e.status])).toEqual([
      [1, 504],
      [2, 504],
      [3, 504],
    ]);
  });

  // 13: the retry count follows `maxRetries` (the documented 0 to 10), not a fixed number.
  it.each([0, 1, 4])('makes exactly maxRetries + 1 attempts with maxRetries %i', async (maxRetries) => {
    vi.useFakeTimers();
    vi.spyOn(Math, 'random').mockReturnValue(0);
    const { runtime } = await answeredRuntime();
    const sent = timed(runtime, () => true);
    const sess = new Sess({ apiKey: API_KEY, fetch: runtime.fetch, maxRetries });
    const result = await settle(sess.sessions.retrieve(FAKE_SESSION_ID, { operationTimeoutMs: 60_000 }));
    expect(result.ok).toBe(false);
    expect((result as { error: SessError }).error).toMatchObject({
      kind: 'api',
      status: 504,
      attempts: maxRetries + 1,
    });
    expect(sent).toHaveLength(maxRetries + 1);
  });

  // 13: the spacing, as it is today: exponential with jitter (documented), with the implementation's
  // values (200 ms doubling, plus under 100 ms of jitter; not documented), read on the fake clock.
  it.each([
    ['no jitter', 0, [200, 400]],
    ['the most jitter', 0.999999, [300, 500]],
  ])('spaces the attempts by exponential backoff, as it is today (%s)', async (_label, random, gaps) => {
    vi.useFakeTimers();
    vi.spyOn(Math, 'random').mockReturnValue(random);
    const { runtime } = await answeredRuntime();
    const sent = timed(runtime, () => true);
    const sess = new Sess({ apiKey: API_KEY, fetch: runtime.fetch });
    await settle(sess.sessions.retrieve(FAKE_SESSION_ID));
    const spacing = sent.slice(1).map((s, i) => s.at - sent[i]!.at);
    expect(spacing).toEqual(gaps);
    // Bound for any jitter: attempt n+1 waits at least 200·2^(n-1) and less than that plus 100 ms.
    for (const [i, gap] of spacing.entries()) {
      expect(gap).toBeGreaterThanOrEqual(200 * 2 ** i);
      expect(gap).toBeLessThanOrEqual(200 * 2 ** i + 100);
    }
  });

  // 13: when the server recovers, the same call returns the same Session, the same answer and the
  // same event identifiers; the give-up changed nothing on the runtime and sent only GETs.
  it('recovers the same exchange when the server comes back, having sent only GETs', async () => {
    vi.useFakeTimers();
    const { runtime, eventId } = await answeredRuntime();
    const before = runtime.session();
    let down = true;
    const sent = timed(runtime, () => down);
    const sess = new Sess({ apiKey: API_KEY, fetch: runtime.fetch });
    const failed = await settle(sess.sessions.retrieve(FAKE_SESSION_ID));
    expect(failed.ok).toBe(false);
    expect((failed as { error: SessError }).error).toMatchObject({ kind: 'api', status: 504 });
    // "A retry two minutes later succeeded."
    await vi.advanceTimersByTimeAsync(120_000);
    down = false;
    const recovered = await settle(sess.sessions.retrieve(FAKE_SESSION_ID));
    expect(recovered.ok).toBe(true);
    const { data, meta } = (recovered as { value: Awaited<ReturnType<typeof sess.sessions.retrieve>> }).value;
    expect(meta.attempts).toBe(1);
    expect(data.id).toBe(FAKE_SESSION_ID);
    expect(data).toEqual(before);
    if (!('responses' in data)) throw new Error('expected an interactive Session');
    expect(data.responses.map((r) => r.event_id)).toEqual([eventId]);
    expect(data.responses[0]!.data).toEqual({ amount: 120 });
    // Every request the failing and the recovered reads made was a GET of the Session.
    expect(sent.map((s) => s.method)).toEqual(['GET', 'GET', 'GET', 'GET']);
    const afterCreate = runtime.requests.slice(1);
    expect(afterCreate.every((r) => r.method === 'GET' && r.body === undefined)).toBe(true);
    expect(afterCreate.some((r) => r.idempotencyKey !== undefined || r.ifMatch !== undefined)).toBe(false);
    // The runtime holds exactly the one answer it held before: nothing was repeated or added.
    expect(runtime.session()).toEqual(before);
    expect(runtime.counts.create).toBe(1);
    expect(runtime.counts.complete).toBe(0);
  });

  // 13: the recovered read's answer still verifies against the issuer's published keys.
  it('verifies the recovered answer’s receipt once the read succeeds', async () => {
    const { runtime, eventId } = await answeredRuntime();
    let down = true;
    timed(runtime, () => down);
    const sess = new Sess({ apiKey: API_KEY, fetch: runtime.fetch, maxRetries: 0 });
    await expect(sess.sessions.retrieve(FAKE_SESSION_ID)).rejects.toMatchObject({ kind: 'api', status: 504 });
    down = false;
    const { data } = await sess.sessions.retrieve(FAKE_SESSION_ID);
    if (!('responses' in data)) throw new Error('expected an interactive Session');
    const verified = await sess.receipts.verifyResponse({
      sessionId: FAKE_SESSION_ID,
      response: data.responses[0]!,
    });
    expect(verified.claims.event_id).toBe(eventId);
  });

  // 13: 504, 504, then 200 inside one call's budget returns the Session once.
  it('returns the Session once after 504, 504, 200 inside one call', async () => {
    vi.useFakeTimers();
    const { runtime, eventId } = await answeredRuntime();
    const sent = timed(runtime, (attempt) => attempt <= 2);
    const sess = new Sess({ apiKey: API_KEY, fetch: runtime.fetch });
    const result = await settle(sess.sessions.retrieve(FAKE_SESSION_ID));
    expect(result.ok).toBe(true);
    const { data, meta } = (result as { value: Awaited<ReturnType<typeof sess.sessions.retrieve>> }).value;
    expect(meta.attempts).toBe(3);
    expect(sent.map((s) => s.method)).toEqual(['GET', 'GET', 'GET']);
    if (!('responses' in data)) throw new Error('expected an interactive Session');
    expect(data.id).toBe(FAKE_SESSION_ID);
    expect(data.responses.map((r) => r.event_id)).toEqual([eventId]);
  });

  // 13: a 504 attempt followed by a reply naming another Session is never taken for this one.
  // The second reply is a well-formed Session that differs only in its id, so the only check that
  // can refuse it is the id check (src/internal/decode.ts decodeSession); the sibling call with the
  // same reply under the asked id succeeds, so nothing else in the reply is refused.
  it('never returns a different Session than the one asked for after a 504', async () => {
    const OTHER = 'ses_00000000000000000000000002';
    const reply = (id: string) => json(session({ id }), 200, { etag: '"x"' });
    const same = vi.fn().mockResolvedValueOnce(gateway504()).mockResolvedValueOnce(reply(SESSION_ID));
    const ok = await new Sess({ apiKey: API_KEY, fetch: same }).sessions.retrieve(SESSION_ID);
    expect([ok.data.id, ok.meta.attempts]).toEqual([SESSION_ID, 2]);
    const fetch = vi.fn().mockResolvedValueOnce(gateway504()).mockResolvedValueOnce(reply(OTHER));
    const error = await failure(new Sess({ apiKey: API_KEY, fetch }).sessions.retrieve(SESSION_ID));
    // The SDK's id refusal is its generic protocol refusal: the message does not name the id.
    expect(error).toMatchObject({
      kind: 'protocol',
      code: 'INVALID_RESPONSE',
      operation: 'sessions.retrieve',
      attempts: 2,
      message: 'The response does not match the Sess API this SDK supports.',
    });
    expect(fetch).toHaveBeenCalledTimes(2);
  });
});

describe('observation 13: what a 504 does to each write, as it is today', () => {
  const inbox = {
    id: 'tgt_00000000000000000000000001',
    type: 'inbox',
    ask_id: 'ask_00000000000000000000000001',
    name: 'chemistry-4b',
    address: 'https://sess.si/a/chemistry-4b',
    status: 'paused',
    interaction: {
      ...compileAsk({ question: 'What next?', fields: [{ name: 'topic', label: 'Topic', type: 'text' }] })
        .interaction,
      response_policy: 'first',
    },
    started: 0,
    limits: { daily_starts: 100, active_children: 100 },
    created_at: '2026-12-12T10:00:00.000Z',
    retired_at: null,
  };
  const headersOf = (init: RequestInit) => new Headers(init.headers);

  // 13: a Session create is attempted once; a 504 leaves it unknown and is never retried.
  it('never retries a Session create on 504', async () => {
    const fetch = vi.fn(async () => gateway504());
    const error = await failure(
      new Sess({ apiKey: API_KEY, fetch, maxRetries: 10 }).sessions.create({ interaction: INTERACTION }),
    );
    expect(error).toMatchObject({ kind: 'unknown_outcome', outcome: 'unknown', status: 504, attempts: 1 });
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  // 13: an Ask create is attempted once; a 504 leaves it unknown and is never retried.
  it('never retries an Ask create on 504', async () => {
    const fetch = vi.fn(async () => gateway504());
    const error = await failure(
      new Sess({ apiKey: API_KEY, fetch, maxRetries: 10 }).ask({
        question: 'What next?',
        fields: [{ name: 'topic', label: 'Topic', type: 'text' }],
        respondents: { max: 2 },
      }),
    );
    expect(error).toMatchObject({
      kind: 'unknown_outcome',
      outcome: 'unknown',
      operation: 'asks.create',
      attempts: 1,
    });
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  // 13: a redelivery request is attempted once.
  it('never retries a redelivery on 504', async () => {
    const fetch = vi.fn(async () => gateway504());
    const error = await failure(
      new Sess({ apiKey: API_KEY, fetch, maxRetries: 10 }).sessions.redeliverEvent(
        SESSION_ID,
        'evt_00000000000000000000000001',
      ),
    );
    expect(error).toMatchObject({ status: 504, outcome: 'unknown', attempts: 1 });
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  // 13: completing after a lost 504 reply replays the saved request (same If-Match, key and body):
  // the runtime completes once and answers the replay with the first result.
  it('retries a completion only as the same keyed request, which completes once', async () => {
    const runtime = createFakeRuntime();
    const sess = new Sess({ apiKey: API_KEY, fetch: runtime.fetch });
    const created = await sess.sessions.create({ interaction: INTERACTION });
    runtime.answer({ amount: 120 });
    const { meta } = await sess.sessions.retrieve(created.data.id);
    let lost = 0;
    runtime.setHook(async ({ method, path, url, init, route }) => {
      if (method !== 'POST' || !path.endsWith('/complete') || lost++ > 0) return undefined;
      await route(url, init); // Sess completes; the reply is lost at the gateway.
      return gateway504();
    });
    const result = await sess.sessions.complete(created.data.id, {
      ifMatch: meta.etag!,
      idempotencyKey: 'complete-once-1',
      result: { title: 'Done' },
    });
    expect(result.meta.attempts).toBe(2);
    expect(result.data.status).toBe('completed');
    const writes = runtime.requests.filter((r) => r.method === 'POST' && r.path.endsWith('/complete'));
    expect(writes).toHaveLength(2);
    expect(writes[1]).toEqual(writes[0]);
    expect(writes[0]).toMatchObject({ ifMatch: meta.etag, idempotencyKey: 'complete-once-1' });
    expect(runtime.session()?.result).toEqual({ title: 'Done' });
  });

  // 13: a publish is retried only with the same If-Match, Idempotency-Key and body.
  it('retries a publish only as the same keyed request', async () => {
    const requests: RequestInit[] = [];
    const urls: string[] = [];
    const fetch = vi.fn(async (url: unknown, init?: RequestInit) => {
      urls.push(String(url));
      requests.push(init!);
      return requests.length === 1 ? gateway504() : json({ id: SESSION_ID, revision: 2 }, 200);
    });
    await failure(
      new Sess({ apiKey: API_KEY, fetch }).sessions.publish(
        SESSION_ID,
        { interaction: INTERACTION },
        { ifMatch: '"one"', idempotencyKey: 'publish-once-1' },
      ),
    );
    // The second reply is not a valid Session, so the call fails there: two sends, one identity.
    expect(requests).toHaveLength(2);
    expect(urls).toEqual([`https://api.sess.si/v1/sessions/${SESSION_ID}`, urls[0]]);
    for (const r of requests) {
      expect(r.method).toBe('PATCH');
      expect(r.body).toBe(requests[0]!.body);
      expect(headersOf(r).get('if-match')).toBe('"one"');
      expect(headersOf(r).get('idempotency-key')).toBe('publish-once-1');
    }
  });

  // 13: an inbox create is retried on 504 only with the same Idempotency-Key and body.
  it('retries an inbox create only with the same Idempotency-Key and body', async () => {
    const requests: RequestInit[] = [];
    const urls: string[] = [];
    const fetch = vi.fn(async (url: unknown, init?: RequestInit) => {
      urls.push(String(url));
      requests.push(init!);
      return requests.length === 1 ? gateway504() : json(inbox, 201);
    });
    const created = await new Sess({ apiKey: API_KEY, fetch }).inbox({
      name: 'chemistry-4b',
      question: 'What next?',
      fields: [{ name: 'topic', label: 'Topic', type: 'text' }],
    });
    expect(created.id).toBe(inbox.id);
    expect(requests).toHaveLength(2);
    expect(urls).toEqual(['https://api.sess.si/v1/inboxes', 'https://api.sess.si/v1/inboxes']);
    expect(requests.map((r) => r.method)).toEqual(['POST', 'POST']);
    expect(requests[1]!.body).toBe(requests[0]!.body);
    const key = headersOf(requests[0]!).get('idempotency-key');
    expect(key).toMatch(/^[A-Za-z0-9_.:-]{1,128}$/);
    expect(headersOf(requests[1]!).get('idempotency-key')).toBe(key);
  });

  // 13: as it is today (Sess L-1062), an inbox update (share, a PATCH setting `shared`) is retried
  // on 504 as the identical request with no Idempotency-Key: it sets a value, so a repeat leaves
  // the same result. It is one of the retried writes without a replay key (with pause, ack,
  // retire and Ask close; none of those is pinned here).
  it('retries an inbox update (share) as the identical PATCH with no Idempotency-Key, as it is today', async () => {
    const requests: RequestInit[] = [];
    const urls: string[] = [];
    const fetch = vi.fn(async (url: unknown, init?: RequestInit) => {
      urls.push(String(url));
      requests.push(init!);
      return requests.length === 1 ? gateway504() : json({ ...inbox, status: 'active' }, 200);
    });
    const shared = await new Sess({ apiKey: API_KEY, fetch }).inbox.share(inbox.id);
    expect(shared.status).toBe('active');
    expect(requests).toHaveLength(2);
    const path = `https://api.sess.si/v1/inboxes/${inbox.id}`;
    expect(urls).toEqual([path, path]);
    expect(requests.map((r) => r.method)).toEqual(['PATCH', 'PATCH']);
    expect(JSON.parse(String(requests[0]!.body))).toEqual({ shared: true });
    expect(requests[1]!.body).toBe(requests[0]!.body);
    for (const r of requests) expect(headersOf(r).get('idempotency-key')).toBeNull();
  });

  // 13: answering a link after a lost 504 reply resends exactly the saved answer with its grant.
  it('retries a link answer only as the same answer with the same grant', async () => {
    const bodies: string[] = [];
    const urls: string[] = [];
    const fetch = vi.fn(async (url: unknown, init?: RequestInit) => {
      urls.push(String(url));
      bodies.push(String(init!.body));
      return bodies.length === 1 ? gateway504() : json({ status: 'accepted', surface_revision: 1 });
    });
    const grant = newLinkGrant();
    // A synthetic short link, built from its code as tests/unit/links.test.ts does.
    const code = 'SyntheticLinkCode00001';
    const result = await answerLink(
      `https://sess.example/n/${code}`,
      { surface_revision: 1, action_id: 'submit', data: { amount: 120 }, grant },
      { fetch },
    );
    expect(result.data).toEqual({ status: 'accepted', surface_revision: 1 });
    expect(result.meta.attempts).toBe(2);
    expect(bodies).toHaveLength(2);
    expect(urls).toEqual([`https://sess.example/n/${code}`, `https://sess.example/n/${code}`]);
    expect(bodies[1]).toBe(bodies[0]);
    expect(JSON.parse(bodies[0]!)).toEqual({
      surface_revision: 1,
      action_id: 'submit',
      data: { amount: 120 },
      client_event_id: grant.clientEventId,
    });
  });
});
