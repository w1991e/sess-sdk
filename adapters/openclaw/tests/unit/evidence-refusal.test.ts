// Sess's two refusals because of a receipt: 409 EVIDENCE_RESTRICTED while one is restricted, and 410
// EVIDENCE_DELETED for good. Each is a known refusal, returned as itself: never an unknown outcome,
// never unavailability, never an invitation to repeat, and with no answer data. Fake host, real SDK.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  API_KEY,
  API_KEY_ENV,
  FakeSess,
  call,
  conversation,
  fixtures,
  recordRow,
  registerPlugin,
} from './harness.js';

let sess: FakeSess;
beforeEach(() => {
  sess = new FakeSess();
  vi.stubGlobal('fetch', sess.fetch);
  vi.stubEnv(API_KEY_ENV, API_KEY);
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

const CASES = [
  [409, 'EVIDENCE_RESTRICTED'],
  [410, 'EVIDENCE_DELETED'],
] as const;
const CAUSE = {
  EVIDENCE_RESTRICTED: 'a receipt is restricted',
  EVIDENCE_DELETED: 'a receipt was deleted',
} as const;
const UNTIL = {
  EVIDENCE_RESTRICTED: 'Only Sess can end the restriction; it refuses this until then.',
  EVIDENCE_DELETED: 'The refusal is permanent.',
} as const;
const refusal = (status: number, code: string) =>
  new Response(JSON.stringify({ error: { code, message: 'Sess-side text' } }), {
    status,
    headers: { 'content-type': 'application/json' },
  });
const readLine = (code: keyof typeof CAUSE) =>
  `${code}: Sess refused this read: ${CAUSE[code]}. No answer was returned and nothing was changed. ${UNTIL[code]}`;

const base = () => `/v1/sessions/${sess.sessionId}`;
async function started() {
  const host = await registerPlugin();
  const conv = conversation();
  const created = await call(host, 'sess_request', conv, { interaction: fixtures('round-1.json') });
  const { handle } = created.details.interaction;
  const eventId = sess.answer(1, 'submit', { activity: 'museum', hours: 3 });
  const read = () => call(host, 'sess_response', conv, { handle, revision: 1, wait_ms: 0 });
  const change = (operation: 'publish' | 'complete') =>
    call(host, `sess_${operation}`, conv, {
      handle,
      expected_revision: 1,
      response_event_id: eventId,
      ...(operation === 'publish' ? { interaction: fixtures('round-2.json') } : {}),
    });
  const wait = () => call(host, 'sess_response', conv, { handle, revision: 1 });
  return { host, handle: handle as string, eventId, read, change, wait };
}
const message = async (promise: Promise<unknown>): Promise<string> => {
  try {
    await promise;
  } catch (error) {
    return (error as Error).message;
  }
  throw new Error('expected a refusal');
};
const isChange = (operation: 'publish' | 'complete', method: string, path: string) =>
  operation === 'publish' ? method === 'PATCH' : method === 'POST' && path === `${base()}/complete`;

describe('a read Sess refuses because of a receipt', () => {
  it.each(CASES)('%s %s: every read returns the refusal, no answer', async (status, code) => {
    const { read, wait } = await started();
    for (const [act, path] of [
      [read, base()],
      [wait, base()],
      [read, `${base()}/surfaces/1`],
    ] as const) {
      sess.intercept = (_method, at) => (at === path ? refusal(status, code) : undefined);
      const refused = await message(act());
      expect(refused).toBe(readLine(code));
      expect(refused).not.toMatch(/museum|try again|repeat|Sess-side/i);
    }
    // Nothing was recorded: once Sess answers, the same call returns the answer.
    sess.intercept = undefined;
    expect((await read()).details.interaction).toMatchObject({ state: 'answered' });
    // An answer already recorded is read from Sess again, and refused the same way.
    sess.intercept = (_method, at) => (at === base() ? refusal(status, code) : undefined);
    expect(await message(read())).toBe(readLine(code));
  });

  it('control: a 503 on the same read stays retryable unavailability', async () => {
    const { read } = await started();
    sess.intercept = (_method, at) => (at === base() ? refusal(503, 'SERVICE_UNAVAILABLE') : undefined);
    expect(await message(read())).toMatch(/^UNAVAILABLE: .*Try again later\.$/);
  });
});

describe('a publish or complete Sess refuses because of a receipt', () => {
  for (const operation of ['publish', 'complete'] as const) {
    it(`${operation}, restricted: the refusal, the saved request kept, and the same call goes through once lifted`, async () => {
      const { read, change } = await started();
      await read();
      sess.intercept = (method, path) =>
        isChange(operation, method, path) ? refusal(409, 'EVIDENCE_RESTRICTED') : undefined;
      expect(await message(change(operation))).toBe(
        `EVIDENCE_RESTRICTED: Sess refused the ${operation}: a receipt is restricted. This attempt changed nothing. Only Sess can end the restriction; it refuses this until then. The saved request is as it was before this attempt.`,
      );
      expect(await message(read())).toBe(
        'STATE_CONFLICT: A publish or complete of this exchange is pending: it is saved and not confirmed here. Only that same call can settle it. This call sent no request and returned no answer.',
      );
      sess.intercept = undefined;
      const done = await change(operation);
      expect(done.details.interaction.state).toBe(operation === 'publish' ? 'waiting' : 'completed');
      const sent = sess.requests.filter((r) => isChange(operation, r.method, r.path));
      expect(sent).toHaveLength(2);
      expect(new Set(sent.map((r) => r.headers['idempotency-key'])).size).toBe(1);
    });

    it(`${operation}, deleted: a permanent refusal; the exchange is blocked and nothing more is sent`, async () => {
      const { read, change } = await started();
      await read();
      sess.intercept = (method, path) =>
        isChange(operation, method, path) ? refusal(410, 'EVIDENCE_DELETED') : undefined;
      expect(await message(change(operation))).toBe(
        `EVIDENCE_DELETED: Sess refused the ${operation}: a receipt was deleted. This attempt changed nothing. The refusal is permanent. The exchange is blocked: this plugin releases no answer from it and sends nothing more for it.`,
      );
      const sent = sess.requests.length;
      expect(await message(change(operation))).toMatch(/^RECOVERY_BLOCKED: /);
      expect(await message(read())).toMatch(/^RECOVERY_BLOCKED: /);
      expect(sess.requests.length).toBe(sent);
    });

    it.each(CASES)(`${operation}, unknown and then %s %s: both are told`, async (status, code) => {
      const { read, change } = await started();
      await read();
      sess.intercept = (method, path) => {
        if (isChange(operation, method, path)) throw new TypeError('response lost');
        return undefined;
      };
      expect(await message(change(operation))).toMatch(/^MUTATION_OUTCOME_UNKNOWN: /);
      sess.intercept = (method, path) =>
        isChange(operation, method, path) ? refusal(status, code) : undefined;
      expect(await message(change(operation))).toContain(
        'This attempt changed nothing; it does not show whether an earlier attempt went through.',
      );
    });
  }

  for (const operation of ['publish', 'complete'] as const)
    it.each(CASES)(
      `the read before a first ${operation} %s %s: the refusal, nothing saved or sent; the same call then goes through`,
      async (status, code) => {
        const { read, change } = await started();
        await read();
        for (const path of [base(), `${base()}/surfaces/1`]) {
          sess.intercept = (method, at) =>
            method === 'GET' && at === path ? refusal(status, code) : undefined;
          expect(await message(change(operation)), path).toBe(readLine(code));
        }
        sess.intercept = undefined;
        expect(sess.requests.filter((r) => isChange(operation, r.method, r.path))).toHaveLength(0);
        // The verified answer is as it was: it is read again, and the change is a first one.
        expect((await read()).details.interaction.state).toBe('answered');
        const done = await change(operation);
        expect(done.details.interaction.state).toBe(operation === 'publish' ? 'waiting' : 'completed');
        expect(sess.requests.filter((r) => isChange(operation, r.method, r.path))).toHaveLength(1);
      },
    );

  // Changed expectation: after a deletion the read-back blocks, as the direct refusal does. It was
  // kept pending, for a call that could never settle it.
  it.each(CASES)('a completion’s read-back %s %s: pending, or blocked for good', async (status, code) => {
    const { host, handle, eventId, read, change } = await started();
    await read();
    let completed = false;
    sess.intercept = (method, path) => {
      if (isChange('complete', method, path)) {
        completed = true;
        return refusal(409, 'SESSION_COMPLETED');
      }
      return completed && path === base() ? refusal(status, code) : undefined;
    };
    expect(await message(change('complete'))).toBe(
      `${code}: Sess reports the exchange completed, but refused to read it back: ${CAUSE[code]}. The completion is not confirmed here, and its saved request is kept. ${UNTIL[code]}${
        code === 'EVIDENCE_DELETED'
          ? ' The exchange is blocked: this plugin releases no answer from it and sends nothing more for it.'
          : ''
      }`,
    );
    // The saved request is kept either way: with the active record, or with the archived one.
    const request = sess.requests.find((r) => isChange('complete', r.method, r.path))!;
    const key = `i:${handle}`;
    const record = recordRow(host, handle);
    expect(record.pending).toMatchObject({
      operation: 'complete',
      fromRevision: 1,
      responseEventId: eventId,
      idempotencyKey: request.headers['idempotency-key'],
    });
    expect([host.store.rows.has(key), host.archive.rows.has(key)]).toEqual(
      code === 'EVIDENCE_DELETED' ? [false, true] : [true, false],
    );
    if (code === 'EVIDENCE_DELETED') {
      expect(record).toMatchObject({
        state: 'blocked',
        blockedReason: 'complete_readback_refused_EVIDENCE_DELETED',
      });
      const sent = sess.requests.length;
      expect(await message(change('complete'))).toMatch(/^RECOVERY_BLOCKED: /);
      expect(await message(read())).toMatch(/^RECOVERY_BLOCKED: /);
      expect(sess.requests.length).toBe(sent);
      return;
    }
    expect(await message(read())).toMatch(/^STATE_CONFLICT: /);
    sess.intercept = undefined;
    expect((await change('complete')).details.interaction.state).toBe('completed');
  });
});
