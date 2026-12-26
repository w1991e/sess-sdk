// Sess's two refusals because of a receipt, on every read of a private exchange: 409
// EVIDENCE_RESTRICTED while a receipt is restricted, and 410 EVIDENCE_DELETED for good. Each is a known
// refusal, never unavailability: returned as itself, not retryable, with no answer, saved or not, in
// the text or the structured result, and with the saved record as it was. A completion Sess confirmed
// stays completed, without its answer. An ordinary failure of the same read keeps its own behaviour,
// tested beside each. Through the MCP client, over the real SDK. Synthetic data only.
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createSessMcpServer } from '../src/server.js';
import {
  ANSWER_1,
  FakeSess,
  ROUND_1,
  ROUND_1_QUESTION,
  SESSION_ID,
  acceptingVerifier,
  clientFor,
  env,
  tempDir,
} from './helpers.js';

let dir: ReturnType<typeof tempDir>;
beforeEach(() => {
  dir = tempDir();
});
afterEach(() => dir.cleanup());

const CASES = [
  [409, 'EVIDENCE_RESTRICTED', 'restricted'],
  [410, 'EVIDENCE_DELETED', 'deleted'],
] as const;
type Code = (typeof CASES)[number][1];
const CAUSE = {
  EVIDENCE_RESTRICTED: 'a receipt is restricted',
  EVIDENCE_DELETED: 'a receipt was deleted',
} as const;
const UNTIL = {
  EVIDENCE_RESTRICTED: 'Only Sess can end the restriction; it refuses this read until then.',
  EVIDENCE_DELETED: 'The refusal is permanent.',
} as const;
const refusedRead = (code: Code) => ({
  code,
  message: `Sess refused this read: ${CAUSE[code]}. No answer was returned and nothing was changed. ${UNTIL[code]}`,
  retryable: false,
});

/** `real`: the SDK's own receipt check over a signed answer, which reads the Session and revision. */
async function setup(real = false) {
  const fake = new FakeSess();
  /** Answers in the runtime's place while set: a status and a code, by method and path. */
  const over: {
    refuse?: ((method: string, path: string) => [number, string] | undefined) | undefined;
    /** Runs while a request that has reached the runtime waits for its answer. */
    during?: ((method: string, path: string) => Promise<void>) | undefined;
  } = {};
  const route = fake.fetch;
  fake.fetch = (async (input: string | URL | Request, init: RequestInit = {}) => {
    const at = [
      init.method ?? 'GET',
      new URL(input instanceof Request ? input.url : input).pathname,
    ] as const;
    if (over.during) {
      const answered = await route(input, init);
      await over.during(...at);
      return answered;
    }
    const refused = over.refuse?.(...at);
    if (!refused) return route(input, init);
    return new Response(JSON.stringify({ error: { code: refused[1], message: 'synthetic' } }), {
      status: refused[0],
      headers: { 'content-type': 'application/json' },
    });
  }) as typeof route;
  const created = createSessMcpServer({
    env: env(dir.path),
    createClient: clientFor(fake, real ? undefined : acceptingVerifier(fake)),
    diagnostics: () => {},
  });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await created.connect(serverTransport);
  const client = new Client({ name: 'test-client', version: '0.0.0' });
  await client.connect(clientTransport);
  const call = async (name: string, args: Record<string, unknown>): Promise<any> =>
    client.callTool({ name, arguments: args });
  const asked = await call('sess_request', { interaction: ROUND_1 });
  const { handle } = asked.structuredContent.interaction;
  const answer = () =>
    real
      ? fake.answerSigned(ANSWER_1.data, ANSWER_1.action_id)
      : fake.answer(ANSWER_1.data, ANSWER_1.action_id);
  const read = (wait_ms = 0) => call('sess_response', { handle, revision: 1, wait_ms });
  const complete = (eventId: string) =>
    call('sess_complete', { handle, expected_revision: 1, response_event_id: eventId });
  /** The next GET whose path ends so is refused once. */
  const refuse = (pathSuffix: string, status: number, code: string) => {
    fake.rejectNext = { method: 'GET', pathSuffix, status, code };
  };
  const writes = () => fake.calls.filter((c) => c.method !== 'GET').map((c) => `${c.method} ${c.path}`);
  return { fake, over, handle, answer, read, complete, refuse, writes };
}
const errorOf = (result: any) => JSON.parse(result.content[0].text).error;
const savedFiles = () => {
  const handles = join(dir.path, 'profiles', 'default', 'handles');
  return readdirSync(handles)
    .filter((name) => name.endsWith('.json'))
    .map((name) => readFileSync(join(handles, name), 'utf8'));
};
/** Nothing of the answer or the question, in any representation of the result. */
function expectNothingProtected(result: any, eventId: string) {
  const all = JSON.stringify(result);
  expect(all).not.toContain(eventId);
  expect(all).not.toContain(SESSION_ID);
  expect(all).not.toContain(ROUND_1.title);
  expect(all).not.toMatch(/actionId|session_id|"data"|\\"data\\"/);
  for (const value of Object.values(ANSWER_1.data).filter((v) => typeof v === 'string'))
    expect(all).not.toContain(value);
}
const SESSION = `/sessions/${SESSION_ID}`;
const QUESTION = '/surfaces/1';

describe('sess_response, refused because of a receipt', () => {
  for (const [status, code] of CASES) {
    for (const [name, path, wait] of [
      ['the first read', SESSION, 0],
      ['a wait', SESSION, 1_000],
      ['the receipt check’s read of the revision', QUESTION, 0],
    ] as const)
      it(`${name}, ${status}: the refusal, nothing released or saved; the same call then answers`, async () => {
        const t = await setup(true);
        const eventId = t.answer();
        const before = savedFiles();
        t.refuse(path, status, code);
        const result = await t.read(wait);
        expect(t.fake.rejectNext).toBeUndefined();
        expect(result.isError).toBe(true);
        expect(errorOf(result)).toEqual(refusedRead(code));
        expect(result.structuredContent).toBeUndefined();
        expectNothingProtected(result, eventId);
        expect(savedFiles()).toEqual(before);
        expect((await t.read()).structuredContent.interaction).toMatchObject({
          state: 'answered',
          response: { eventId, data: ANSWER_1.data },
          question: ROUND_1_QUESTION,
        });
        expect(t.writes()).toEqual(['POST /v1/sessions']);
      });

    for (const [name, path] of [
      ['the read before a saved answer is released', SESSION],
      ['the final question read of a saved answer', QUESTION],
    ] as const)
      it(`${name}, ${status}: the refusal, and the saved answer is not used`, async () => {
        const t = await setup();
        const eventId = t.answer();
        expect((await t.read()).structuredContent.interaction.state).toBe('answered');
        const before = savedFiles();
        t.refuse(path, status, code);
        const result = await t.read();
        expect(t.fake.rejectNext).toBeUndefined();
        expect(result.isError).toBe(true);
        expect(errorOf(result)).toEqual(refusedRead(code));
        expect(result.structuredContent).toBeUndefined();
        expectNothingProtected(result, eventId);
        // The record is as it was, so the same call reads normally once Sess answers it.
        expect(savedFiles()).toEqual(before);
        expect((await t.read()).structuredContent.interaction).toMatchObject({
          state: 'answered',
          response: { eventId },
          question: ROUND_1_QUESTION,
        });
        expect(t.writes()).toEqual(['POST /v1/sessions']);
      });
  }

  it('control: a network failure and a 503 of the final question read still return the answer', async () => {
    const t = await setup();
    const eventId = t.answer();
    await t.read();
    for (const failure of ['network', '503'] as const) {
      if (failure === 'network') t.fake.failNext = { method: 'GET', pathSuffix: QUESTION, apply: false };
      else t.refuse(QUESTION, 503, 'SERVICE_UNAVAILABLE');
      expect((await t.read()).structuredContent.interaction, failure).toMatchObject({
        state: 'answered',
        response: { eventId, data: ANSWER_1.data },
        question: null,
        question_unavailable: 'unreadable_now',
      });
    }
  });

  it('control: any other answer to the Session read stays retryable, whatever its status', async () => {
    const t = await setup();
    t.answer();
    for (const [status, code] of [
      [503, 'SERVICE_UNAVAILABLE'],
      [409, 'EVIDENCE_DELETED'],
      [410, 'EVIDENCE_RESTRICTED'],
      [409, 'OTHER_CODE'],
    ] as const) {
      t.refuse(SESSION, status, code);
      expect(errorOf(await t.read()), `${status} ${code}`).toMatchObject({
        code: 'SESS_UNAVAILABLE',
        retryable: true,
      });
    }
  });
});

/** A read of an exchange whose completion is saved and not confirmed. */
const PENDING_COMPLETE = {
  code: 'MUTATION_PENDING',
  message:
    'A complete for this exchange is pending: it is saved and not confirmed here. Only the same sess_complete call can settle it. This read returned no answer.',
  retryable: false,
};

// The line says nothing of requests: these reads had sent theirs when another call saved its completion.
describe('sess_response, overlapped by a completion that is saved and not confirmed', () => {
  for (const [name, path, first] of [
    ['a first read', SESSION, true],
    ['the read before a saved answer is released', SESSION, false],
    ['the final question read of a saved answer', QUESTION, false],
  ] as const)
    it(`${name}: pending, no answer, after the read reached Sess`, async () => {
      const t = await setup();
      const eventId = t.answer();
      if (!first) await t.read();
      let reached = 0;
      t.over.during = async (method, at) => {
        if (method !== 'GET' || !at.endsWith(path) || reached > 0) return;
        reached += 1;
        t.over.during = undefined;
        if (first) await t.read();
        t.fake.failNext = { method: 'POST', pathSuffix: '/complete', apply: false };
        expect(errorOf(await t.complete(eventId)).code).toBe('OUTCOME_UNKNOWN');
      };
      const result = await t.read();
      expect(reached).toBe(1);
      expect(result.isError).toBe(true);
      expect(errorOf(result)).toEqual(PENDING_COMPLETE);
      expectNothingProtected(result, eventId);
      expect((await t.complete(eventId)).structuredContent.interaction.state).toBe('completed');
    });
});

describe('sess_complete, its reads refused because of a receipt', () => {
  for (const [status, code, reason] of CASES) {
    it(`the final question read, ${status}: completed, with neither the answer nor the question`, async () => {
      const t = await setup();
      const eventId = t.answer();
      await t.read();
      t.refuse(QUESTION, status, code);
      const result = await t.complete(eventId);
      expect(t.fake.rejectNext).toBeUndefined();
      expect(result.isError).toBeFalsy();
      const withheld = {
        interaction: {
          handle: t.handle,
          revision: 1,
          state: 'completed',
          response_unavailable: reason,
          question: null,
          question_unavailable: reason,
        },
      };
      expect(result.structuredContent).toEqual(withheld);
      expect(JSON.parse(result.content[0].text)).toEqual(withheld);
      expectNothingProtected(result, eventId);
      expect(JSON.parse(savedFiles()[0]!).state).toBe('completed');

      // A repeat sends no second completion, and returns the answer once Sess gives it.
      const again = await t.complete(eventId);
      expect(again.structuredContent.interaction).toMatchObject({
        state: 'completed',
        response: { eventId },
      });
      expect(t.writes()).toEqual(['POST /v1/sessions', `POST /v1${SESSION}/complete`]);
    });

    it(`a completed exchange read again, ${status} on the Session or the revision: completed, without its answer`, async () => {
      const t = await setup(true);
      const eventId = t.answer();
      await t.read();
      await t.complete(eventId);
      const before = savedFiles();
      for (const path of [SESSION, QUESTION])
        for (const act of [() => t.read(), () => t.complete(eventId)]) {
          t.refuse(path, status, code);
          const result = await act();
          expect(t.fake.rejectNext, path).toBeUndefined();
          expect(result.structuredContent.interaction, path).toEqual({
            handle: t.handle,
            revision: 1,
            state: 'completed',
            response_unavailable: reason,
            question: null,
            question_unavailable: reason,
          });
          expectNothingProtected(result, eventId);
        }
      expect(savedFiles()).toEqual(before);
      expect((await t.read()).structuredContent.interaction.response).toMatchObject({ eventId });
      expect(t.writes()).toEqual(['POST /v1/sessions', `POST /v1${SESSION}/complete`]);
    });

    // Changed expectation: after a deletion the read-back blocks, as the direct refusal does. It was
    // kept pending, for a call that could never settle it.
    it(`the read-back after SESSION_COMPLETED, ${status}: the refusal, the completion pending only while a lift can settle it`, async () => {
      const t = await setup();
      const eventId = t.answer();
      await t.read();
      // The completion lands and its answer is lost: an unknown outcome, as ever.
      t.fake.failNext = { method: 'POST', pathSuffix: '/complete', apply: true };
      expect(errorOf(await t.complete(eventId))).toMatchObject({ code: 'OUTCOME_UNKNOWN', retryable: true });
      const pending = savedFiles();
      t.over.refuse = (method) => (method === 'POST' ? [409, 'SESSION_COMPLETED'] : [status, code]);
      const result = await t.complete(eventId);
      expect(errorOf(result)).toEqual({
        code,
        message: `Sess reports the exchange completed, but refused to read it back: ${CAUSE[code]}. The completion is not confirmed here, and its saved request is kept. ${UNTIL[code]}${
          code === 'EVIDENCE_DELETED'
            ? ' The exchange is blocked: this server releases no answer from it and sends nothing more for it.'
            : ''
        }`,
        retryable: false,
      });
      expectNothingProtected(result, eventId);
      if (code === 'EVIDENCE_DELETED') {
        // Blocked with the saved request kept, and nothing more is sent, whatever Sess would answer.
        const [was, is] = [pending, savedFiles()].map((files) => JSON.parse(files[0]!));
        expect(is).toMatchObject({ state: 'blocked', blockedReason: code, pending: was.pending });
        t.over.refuse = undefined;
        const sent = t.fake.calls.length;
        for (const act of [() => t.complete(eventId), () => t.read()])
          expect(errorOf(await act())).toMatchObject({ code: 'RECOVERY_BLOCKED', retryable: false });
        expect(t.fake.calls.length).toBe(sent);
        return;
      }
      expect(savedFiles()).toEqual(pending);
      // A read meanwhile says what is so.
      expect(errorOf(await t.read())).toEqual(PENDING_COMPLETE);
      t.over.refuse = undefined;
      expect((await t.complete(eventId)).structuredContent.interaction.state).toBe('completed');
    });
  }

  it('control: a network failure and a 503 of the final question read still return the answer', async () => {
    for (const failure of ['network', '503'] as const) {
      dir.cleanup();
      dir = tempDir();
      const t = await setup();
      const eventId = t.answer();
      await t.read();
      if (failure === 'network') t.fake.failNext = { method: 'GET', pathSuffix: QUESTION, apply: false };
      else t.refuse(QUESTION, 503, 'SERVICE_UNAVAILABLE');
      expect((await t.complete(eventId)).structuredContent.interaction, failure).toMatchObject({
        state: 'completed',
        response: { eventId, data: ANSWER_1.data },
        question: null,
        question_unavailable: 'unreadable_now',
      });
    }
  });
});
