import { describe, expect, it } from 'vitest';
import { inspect } from 'node:util';
import { Sess, SessError, type Target } from '../../src/index.js';
import { API_KEY } from '../fixtures/api.js';

/** The owner's agent methods: `sess.targets`, on a scripted Sess. */

const TARGET = 'tgt_00000000000000000000000001';
const OTHER_TARGET = 'tgt_00000000000000000000000002';
const GRANT = 'tgr_00000000000000000000000001';
// Synthetic, low-entropy: the shape of a start grant's secret only.
const SECRET = `sess_gr_${'A'.repeat(43)}`;
const AUDIENCE = 'https://agent.example';

function target(overrides: Partial<Record<keyof Target, unknown>> = {}): Record<string, unknown> {
  return {
    id: TARGET,
    type: 'http',
    endpoint: 'https://agent.example/run',
    version: 1,
    capability: { name: 'summarize', version: '1', input_schema: { type: 'object' } },
    grant: { audiences: [AUDIENCE], lifetime_seconds: 3600 },
    budget: { max_concurrent: 1, max_starts_per_day: 100 },
    enabled: true,
    verification: {
      status: 'pending',
      token: `sess_tv_${'B'.repeat(43)}`,
      well_known_url: `https://agent.example/.well-known/sess-target/${TARGET}.json`,
      verified_at: null,
      expires_at: null,
    },
    counts: { started: 0, completed: 0 },
    sharing: {
      name: null,
      shared: false,
      title: null,
      description: null,
      attribution: null,
      ask_again: false,
      can_start: false,
      missing: ['verified'],
    },
    default_expires_in: null,
    created_at: '2026-12-18T10:00:00.000Z',
    ...overrides,
  };
}
const grantBody = (overrides: Record<string, unknown> = {}) => ({
  id: GRANT,
  target_id: TARGET,
  target_version: 1,
  capability: { name: 'summarize', version: '1' },
  audience: AUDIENCE,
  expires_at: '2026-12-18T11:00:00.000Z',
  revoked_at: null,
  ...overrides,
});
const registerBody = {
  endpoint: 'https://agent.example/run',
  capability: { name: 'summarize', version: '1', input_schema: { type: 'object' } },
  grant: { audiences: [AUDIENCE], lifetime_seconds: 3600 },
  budget: { max_concurrent: 1, max_starts_per_day: 100 },
};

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

describe('sess.targets.register', () => {
  it('sends the body with type http and one Idempotency-Key, with the owner key', async () => {
    const { sess, sent } = runtime({ status: 201, body: target() });
    const { data, meta } = await sess.targets.register(registerBody);
    expect(data.id).toBe(TARGET);
    expect(meta.status).toBe(201);
    expect(sent).toHaveLength(1);
    expect(`${sent[0]!.method} ${sent[0]!.url.pathname}`).toBe('POST /v1/targets');
    expect(sent[0]!.body).toEqual({ ...registerBody, type: 'http' });
    expect(sent[0]!.headers['idempotency-key']).toMatch(/^[0-9a-f-]{36}$/);
    expect(meta.idempotencyKey).toBe(sent[0]!.headers['idempotency-key']);
    expect(sent[0]!.headers.authorization).toBe(`Bearer ${API_KEY}`);
    expect(sent[0]!.headers.origin).toBeUndefined();
  });

  it('retries an uncertain attempt with the same key and body, so Sess replays the first register', async () => {
    const { sess, sent } = runtime('network', { status: 503 }, { status: 201, body: target() });
    await sess.targets.register(registerBody, { idempotencyKey: 'register-1' });
    expect(sent).toHaveLength(3);
    expect(new Set(sent.map((s) => s.headers['idempotency-key']))).toEqual(new Set(['register-1']));
    expect(new Set(sent.map((s) => JSON.stringify(s.body))).size).toBe(1);
  });

  it('never claims a register it could not confirm: unknown_outcome with the key to repeat it', async () => {
    const { sess } = runtime('network', 'network', 'network');
    const error = await failure(sess.targets.register(registerBody, { idempotencyKey: 'register-1' }));
    expect(error.kind).toBe('unknown_outcome');
    expect(error.outcome).toBe('unknown');
    expect(error.idempotencyKey).toBe('register-1');
    expect(error.message).toContain('same idempotencyKey and body');
  });

  it('surfaces a changed body under one key as a definite 409 IDEMPOTENCY_CONFLICT', async () => {
    const { sess, sent } = runtime(refusal(409, 'IDEMPOTENCY_CONFLICT'));
    const error = await failure(sess.targets.register(registerBody, { idempotencyKey: 'register-1' }));
    expect(error).toMatchObject({
      kind: 'api',
      status: 409,
      code: 'IDEMPOTENCY_CONFLICT',
      outcome: 'rejected',
    });
    expect(sent).toHaveLength(1);
  });

  it('a refused endpoint is rejected, not retried, with its reason', async () => {
    const { sess, sent } = runtime(refusal(400, 'TARGET_INVALID_URL', { reason: 'not_https' }));
    const error = await failure(sess.targets.register(registerBody));
    expect(error).toMatchObject({
      status: 400,
      code: 'TARGET_INVALID_URL',
      reason: 'not_https',
      outcome: 'rejected',
    });
    expect(sent).toHaveLength(1);
  });

  it('refuses another type before sending', async () => {
    const { sess, sent } = runtime();
    const error = await failure(sess.targets.register({ ...registerBody, type: 'grpc' } as never));
    expect(error).toMatchObject({ kind: 'configuration', outcome: 'not_sent' });
    expect(sent).toHaveLength(0);
  });
});

describe('sess.targets: read and change', () => {
  it('lists and retrieves with the owner key', async () => {
    const { sess, sent } = runtime(
      { status: 200, body: { targets: [target(), target({ id: OTHER_TARGET })] } },
      { status: 200, body: target() },
    );
    const list = await sess.targets.list();
    expect(list.data.targets.map((t) => t.id)).toEqual([TARGET, OTHER_TARGET]);
    const one = await sess.targets.retrieve(TARGET);
    expect(one.data.verification.status).toBe('pending');
    expect(sent.map((s) => `${s.method} ${s.url.pathname}`)).toEqual([
      'GET /v1/targets',
      `GET /v1/targets/${TARGET}`,
    ]);
  });

  it('refuses a list that names one agent twice, and a read of another agent', async () => {
    const { sess } = runtime(
      { status: 200, body: { targets: [target(), target()] } },
      { status: 200, body: target({ id: OTHER_TARGET }) },
    );
    expect((await failure(sess.targets.list())).code).toBe('INVALID_RESPONSE');
    expect((await failure(sess.targets.retrieve(TARGET))).code).toBe('INVALID_RESPONSE');
  });

  it('refuses an ID that is not an agent ID before sending', async () => {
    const { sess, sent } = runtime();
    for (const id of ['', '../x', 'inv_00000000000000000000000001', 'tgt_1'])
      expect((await failure(sess.targets.retrieve(id))).outcome).toBe('not_sent');
    expect(sent).toHaveLength(0);
  });

  it('sends an update once; an uncertain update is unknown, never retried', async () => {
    const { sess, sent } = runtime({ status: 200, body: target({ enabled: false }) }, 'network');
    const { data } = await sess.targets.update(TARGET, { enabled: false });
    expect(data.enabled).toBe(false);
    expect(sent[0]!.method).toBe('PATCH');
    expect(sent[0]!.body).toEqual({ enabled: false });
    const error = await failure(
      sess.targets.update(TARGET, { budget: { max_concurrent: 2, max_starts_per_day: 10 } }),
    );
    expect(error).toMatchObject({ outcome: 'unknown', attempts: 1 });
    expect(sent).toHaveLength(2);
  });

  it('verifies once; a failed verification is a definite 422 with its reason', async () => {
    const verified = target({
      verification: {
        status: 'verified',
        token: `sess_tv_${'B'.repeat(43)}`,
        well_known_url: `https://agent.example/.well-known/sess-target/${TARGET}.json`,
        verified_at: '2026-12-18T10:05:00.000Z',
        expires_at: '2027-01-17T10:05:00.000Z',
      },
    });
    const { sess, sent } = runtime(refusal(422, 'TARGET_VERIFICATION_FAILED', { reason: 'bad_answer' }), {
      status: 200,
      body: verified,
    });
    const error = await failure(sess.targets.verify(TARGET));
    expect(error).toMatchObject({
      status: 422,
      code: 'TARGET_VERIFICATION_FAILED',
      reason: 'bad_answer',
      outcome: 'rejected',
    });
    const { data } = await sess.targets.verify(TARGET);
    expect(data.verification.expires_at).toBe('2027-01-17T10:05:00.000Z');
    expect(sent.map((s) => `${s.method} ${s.url.pathname}`)).toEqual([
      `POST /v1/targets/${TARGET}/verify`,
      `POST /v1/targets/${TARGET}/verify`,
    ]);
  });

  it('a transient verify failure is not retried: each verification counts toward the calls out', async () => {
    const { sess, sent } = runtime({ status: 503 });
    const error = await failure(sess.targets.verify(TARGET));
    expect(error.outcome).toBe('unknown');
    expect(sent).toHaveLength(1);
  });
});

describe('sess.targets: share and unshare', () => {
  const shared = target({
    sharing: {
      name: 'summarizer',
      shared: true,
      title: 'Summarize a page',
      description: null,
      attribution: null,
      ask_again: false,
      can_start: true,
      missing: [],
    },
  });

  it('share sends shared true with the settings; unshare sends shared false', async () => {
    const { sess, sent } = runtime({ status: 200, body: shared }, { status: 200, body: target() });
    const on = await sess.targets.share(TARGET, { name: 'summarizer', title: 'Summarize a page' });
    expect(on.data.sharing.can_start).toBe(true);
    const off = await sess.targets.unshare(TARGET);
    expect(off.data.sharing.shared).toBe(false);
    expect(sent.map((s) => [s.method, s.url.pathname, s.body])).toEqual([
      [
        'PATCH',
        `/v1/targets/${TARGET}/sharing`,
        { name: 'summarizer', title: 'Summarize a page', shared: true },
      ],
      ['PATCH', `/v1/targets/${TARGET}/sharing`, { shared: false }],
    ]);
  });

  it('refuses `shared` among the settings, and a response that does not hold the change', async () => {
    const { sess, sent } = runtime({ status: 200, body: target() });
    expect((await failure(sess.targets.share(TARGET, { shared: false } as never))).outcome).toBe('not_sent');
    expect(sent).toHaveLength(0);
    expect((await failure(sess.targets.share(TARGET, { name: 'summarizer' }))).code).toBe('INVALID_RESPONSE');
  });

  it('relays Sess’s own line for a name it cannot give, and never retries it', async () => {
    const { sess, sent } = runtime(
      refusal(409, 'TARGET_NAME_TAKEN', { message: 'That name is taken. Choose another.' }),
    );
    const error = await failure(sess.targets.share(TARGET, { name: 'summarizer', title: 'Summarize' }));
    expect(error).toMatchObject({
      code: 'TARGET_NAME_TAKEN',
      outcome: 'rejected',
      apiMessage: 'That name is taken. Choose another.',
    });
    expect(sent).toHaveLength(1);
  });

  it('a share is reported missing what it needs, without being refused', async () => {
    const waiting = target({
      sharing: {
        name: 'summarizer',
        shared: true,
        title: 'Summarize a page',
        description: null,
        attribution: null,
        ask_again: false,
        can_start: false,
        missing: ['verified', 'sess_site_audience'],
      },
    });
    const { sess } = runtime({ status: 200, body: waiting });
    const { data } = await sess.targets.share(TARGET);
    expect(data.sharing.missing).toEqual(['verified', 'sess_site_audience']);
  });

  it('refuses a response whose can_start contradicts what is missing', async () => {
    const wrong = target({
      sharing: { ...(target().sharing as object), shared: true, can_start: true, missing: ['verified'] },
    });
    const { sess } = runtime({ status: 200, body: wrong });
    expect((await failure(sess.targets.share(TARGET))).code).toBe('INVALID_RESPONSE');
  });
});

describe('sess.targets: start grants', () => {
  it('issues a grant once; its secret is returned but never shown by JSON or inspection', async () => {
    const { sess, sent } = runtime({ status: 201, body: { grant: grantBody(), secret: SECRET } });
    const { data } = await sess.targets.issueGrant(TARGET, { audience: AUDIENCE });
    expect(data.secret).toBe(SECRET);
    expect(data.grant.id).toBe(GRANT);
    expect(JSON.stringify(data)).not.toContain(SECRET);
    expect(inspect(data)).not.toContain(SECRET);
    expect(Object.keys(data)).toEqual(['grant']);
    expect(sent[0]!.body).toEqual({ audience: AUDIENCE });
    expect(sent[0]!.headers.authorization).toBe(`Bearer ${API_KEY}`);
  });

  it('never sends an issue twice: a lost answer is unknown_outcome, never a second grant', async () => {
    const { sess, sent } = runtime('network');
    const error = await failure(sess.targets.issueGrant(TARGET, { audience: AUDIENCE }));
    expect(error).toMatchObject({ kind: 'unknown_outcome', outcome: 'unknown', attempts: 1 });
    expect(error.message).toContain('not sent again');
    expect(sent).toHaveLength(1);
  });

  it('refuses a grant for another agent or audience, or one carrying no valid secret', async () => {
    for (const body of [
      { grant: grantBody({ target_id: OTHER_TARGET }), secret: SECRET },
      { grant: grantBody({ audience: 'https://other.example' }), secret: SECRET },
      { grant: grantBody(), secret: 'sess_sk_not-a-grant' },
    ]) {
      const { sess } = runtime({ status: 201, body });
      const error = await failure(sess.targets.issueGrant(TARGET, { audience: AUDIENCE }));
      expect(error).toMatchObject({ kind: 'unknown_outcome', code: 'INVALID_RESPONSE' });
      expect(JSON.stringify(error)).not.toContain(SECRET);
    }
  });

  it('refuses an audience that is not an exact https origin before sending', async () => {
    const { sess, sent } = runtime();
    for (const audience of ['http://agent.example', 'https://agent.example/', 'https://Agent.example', ''])
      expect((await failure(sess.targets.issueGrant(TARGET, { audience }))).outcome).toBe('not_sent');
    expect(sent).toHaveLength(0);
  });

  it('a target not ready for grants is a definite 409 with its reason', async () => {
    const { sess } = runtime(refusal(409, 'ACTION_NOT_ALLOWED', { reason: 'unverified' }));
    const error = await failure(sess.targets.issueGrant(TARGET, { audience: AUDIENCE }));
    expect(error).toMatchObject({
      kind: 'api',
      code: 'ACTION_NOT_ALLOWED',
      reason: 'unverified',
      outcome: 'rejected',
    });
  });

  it('revokes, retrying safely; the answer must name that grant, revoked', async () => {
    const revoked = { grant: grantBody({ revoked_at: '2026-12-18T10:30:00.000Z' }) };
    const { sess, sent } = runtime(
      'network',
      { status: 200, body: revoked },
      { status: 200, body: { grant: grantBody() } },
    );
    const { data } = await sess.targets.revokeGrant(TARGET, GRANT);
    expect(data.revoked_at).toBe('2026-12-18T10:30:00.000Z');
    expect(sent.map((s) => s.url.pathname)).toEqual([
      `/v1/targets/${TARGET}/grants/${GRANT}/revoke`,
      `/v1/targets/${TARGET}/grants/${GRANT}/revoke`,
    ]);
    expect((await failure(sess.targets.revokeGrant(TARGET, GRANT))).code).toBe('INVALID_RESPONSE');
  });
});
