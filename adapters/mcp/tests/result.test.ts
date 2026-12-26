// sess_complete's optional `result`: the agent's one short result,
// shown to the person on the finished page. Its shape and limits are Sess's contract's
// (CompleteSessionRequest); it is sent with the completion, replayed exactly, and a completion is
// confirmed only when the completed Session carries that result.
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { AdapterError } from '../src/errors.js';
import { SessMcpAdapter } from '../src/operations.js';
import { TOOLS } from '../src/tools.js';
import {
  AGENT_RESULT_LIMITS,
  parseCompleteArgs,
  parseCompleteToolArgs,
  parseRequestArgs,
} from '../src/validate.js';
import {
  ANSWER_1,
  FakeSess,
  ROUND_1,
  ROUND_1_QUESTION,
  SESSION_ID,
  acceptingVerifier,
  adapterWith,
  tempDir,
} from './helpers.js';

/**
 * Changed expectation (unreleased, after 0.13.0): the length messages end with the shorten rule's
 * signed approval exception.
 */
const APPROVE =
  'If it is something the person must approve, do not shorten it: put it unchanged in one or more text components.';

let dir: ReturnType<typeof tempDir>;
beforeEach(() => {
  dir = tempDir();
});
afterEach(() => dir.cleanup());

const HANDLE = `sh_${'a'.repeat(22)}`;
const EVENT = 'evt_00000000000000000000000001';
const ORDER = {
  title: 'Order placed',
  text: 'Northside Supply confirmed the order.',
  rows: [
    { label: 'Order', value: 'PO-2041' },
    { label: 'Total', value: '$1,204.00' },
  ],
};
const parse = (result: unknown) =>
  parseCompleteArgs({ handle: HANDLE, expected_revision: 1, response_event_id: EVENT, result });
function refusal(fn: () => unknown): AdapterError {
  try {
    fn();
  } catch (error) {
    expect(error).toBeInstanceOf(AdapterError);
    return error as AdapterError;
  }
  throw new Error('expected an AdapterError');
}
async function code(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(AdapterError);
    return (error as AdapterError).code;
  }
  throw new Error('expected an AdapterError');
}
function records(): any[] {
  const handles = join(dir.path, 'profiles', 'default', 'handles');
  return readdirSync(handles)
    .filter((n) => n.endsWith('.json'))
    .map((n) => JSON.parse(readFileSync(join(handles, n), 'utf8')));
}
async function answered(adapter: SessMcpAdapter, fake: FakeSess) {
  const created = await adapter.request(parseRequestArgs({ interaction: ROUND_1 }));
  const eventId = fake.answer(ANSWER_1.data, ANSWER_1.action_id);
  await adapter.response({ handle: created.interaction.handle, revision: 1, waitMs: 0 });
  return { handle: created.interaction.handle, eventId };
}
const completes = (fake: FakeSess) => fake.calls.filter((c) => c.path.endsWith('/complete'));

describe('the sess_complete result schema', () => {
  const schema = (TOOLS.find((t) => t.name === 'sess_complete')!.inputSchema as any).properties.result;

  it("takes the contract's CompleteSessionRequest result: its shape and limits", () => {
    const contract = JSON.parse(
      readFileSync(join(import.meta.dirname, '..', '..', '..', 'contract', 'openapi.json'), 'utf8'),
    );
    const wire = contract.components.schemas.CompleteSessionRequest.properties.result;
    const row = wire.properties.rows.items;
    expect(AGENT_RESULT_LIMITS).toEqual({
      title: wire.properties.title.maxLength,
      text: wire.properties.text.maxLength,
      rows: wire.properties.rows.maxItems,
      rowLabel: row.properties.label.maxLength,
      rowValue: row.properties.value.maxLength,
    });
    expect(schema.required).toEqual(wire.required);
    expect(schema.additionalProperties).toBe(false);
    expect(Object.keys(schema.properties)).toEqual(Object.keys(wire.properties));
    expect(schema.properties.title).toMatchObject({ minLength: 1, maxLength: 60, pattern: '\\S' });
    expect(schema.properties.text).toMatchObject({ minLength: 1, maxLength: 280, pattern: '\\S' });
    expect(schema.properties.rows).toMatchObject({ minItems: 1, maxItems: 8 });
    expect(schema.properties.rows.items).toMatchObject({
      additionalProperties: false,
      required: ['label', 'value'],
      properties: {
        label: { minLength: 1, maxLength: 24, pattern: '\\S' },
        value: { minLength: 1, maxLength: 200, pattern: '\\S' },
      },
    });
    // Optional: a private completion's required arguments are unchanged. Changed expectation
    // (close_group): the schema's `required` names only handle, since closing a group takes the
    // handle alone; the tool's parser still requires all three for a private completion and
    // refuses every mix (group-close.test.ts), before anything is read or sent.
    expect((TOOLS.find((t) => t.name === 'sess_complete')!.inputSchema as any).required).toEqual(['handle']);
    for (const key of ['expected_revision', 'response_event_id'] as const) {
      const args: Record<string, unknown> = {
        handle: HANDLE,
        expected_revision: 1,
        response_event_id: EVENT,
      };
      delete args[key];
      expect(() => parseCompleteToolArgs(args), key).toThrow(`missing required property "${key}"`);
    }
  });

  it("describes each part in Sess's signed words (copy RES-3 to RES-8)", () => {
    expect(schema.description).toBe(
      'Optional. One short result, shown to the person on the finished page under "From the agent": a title, and if you wish a text, rows or both. Plain text. Sess does not check it and never puts it in a receipt. Stored with the completion; it never changes.',
    );
    expect(schema.properties.title.description).toBe(
      `What happened, in a few words: "Order placed". The first line of the result's card on the person's finished page, in bold; at most 60. The page shows its spaces and line breaks as sent.`,
    );
    expect(schema.properties.text.description).toBe(
      'Optional. The detail under the title, one or two sentences; at most 280. Drawn a little dimmer than the title. The page shows its spaces and line breaks as sent.',
    );
    expect(schema.properties.rows.description).toBe(
      'Optional. Up to 8 label-and-value rows under the title and the text, in order: the facts, such as an order number, a date or a total.',
    );
    expect(schema.properties.rows.items.properties.label.description).toBe(
      "A row's name, shown verbatim: a word or two; at most 24. The page shows its spaces and line breaks as sent.",
    );
    expect(schema.properties.rows.items.properties.value.description).toBe(
      "A row's value, shown verbatim; at most 200. The page shows its spaces and line breaks as sent.",
    );
  });
});

describe('sess_complete arguments: the result', () => {
  it('takes no result, a title alone, or a title with a text and rows', () => {
    expect(
      parseCompleteArgs({ handle: HANDLE, expected_revision: 1, response_event_id: EVENT }),
    ).not.toHaveProperty('result');
    expect(parse({ title: 'Order placed' }).result).toEqual({ title: 'Order placed' });
    expect(parse(ORDER).result).toEqual(ORDER);
  });

  it('takes each value at its limit and refuses one over it, naming the field, the limit and the length', () => {
    const L = AGENT_RESULT_LIMITS;
    const at = {
      title: 't'.repeat(L.title),
      text: 'x'.repeat(L.text),
      rows: Array.from({ length: L.rows }, () => ({
        label: 'l'.repeat(L.rowLabel),
        value: 'v'.repeat(L.rowValue),
      })),
    };
    expect(parse(at).result).toEqual(at);
    // Counted in code points, as Sess counts them.
    expect(parse({ title: '😀'.repeat(L.title) }).result!.title).toBe('😀'.repeat(L.title));
    const cases: [unknown, string, number, string][] = [
      [
        { title: 't'.repeat(61) },
        '/result/title',
        60,
        `/result/title is 61 characters; the limit is 60. Shorten it to at most 60 characters. ${APPROVE}`,
      ],
      [
        { title: 'T', text: 'x'.repeat(281) },
        '/result/text',
        280,
        `/result/text is 281 characters; the limit is 280. Shorten it to at most 280 characters. ${APPROVE}`,
      ],
      [
        { title: 'T', rows: [{ label: 'l'.repeat(25), value: 'v' }] },
        '/result/rows/0/label',
        24,
        `/result/rows/0/label is 25 characters; the limit is 24. Shorten it to at most 24 characters. ${APPROVE}`,
      ],
      [
        {
          title: 'T',
          rows: [
            { label: 'l', value: 'v' },
            { label: 'l', value: 'v'.repeat(201) },
          ],
        },
        '/result/rows/1/value',
        200,
        `/result/rows/1/value is 201 characters; the limit is 200. Shorten it to at most 200 characters. ${APPROVE}`,
      ],
      // Sess copy RES-2: more rows than the limit.
      [
        { title: 'T', rows: Array.from({ length: 9 }, () => ({ label: 'l', value: 'v' })) },
        '/result/rows',
        8,
        '/result/rows has 9 rows; the limit is 8. Send at most 8.',
      ],
    ];
    for (const [result, field, limit, message] of cases) {
      const error = refusal(() => parse(result));
      expect(error.code).toBe('INVALID_ARGUMENTS');
      expect(error.message).toBe(message);
      expect(error.tooLong).toEqual({ field, limit, length: Number(/ (?:is|has) (\d+)/.exec(message)![1]) });
    }
  });

  it("refuses what Sess's contract refuses: no title, a blank string, an empty rows list, other keys", () => {
    for (const result of [
      {},
      { text: 'Only a text' },
      { title: '' },
      { title: '   ' },
      { title: 'T', text: '\n' },
      { title: 'T', rows: [] },
      { title: 'T', rows: [{ label: 'Order' }] },
      { title: 'T', rows: [{ label: 'Order', value: ' ' }] },
      { title: 'T', rows: [{ label: 'Order', value: 'PO-2041', note: 'x' }] },
      { title: 'T', link: 'x' },
      { title: 7 },
      'Order placed',
      null,
      [],
    ])
      expect(refusal(() => parse(result)).code).toBe('INVALID_ARGUMENTS');
  });

  it('refuses nothing else in the strings: spaces and line breaks are shown as sent', () => {
    const result = {
      title: '  Order\nplaced  ',
      text: 'Line one\n\nLine two\t.',
      rows: [{ label: ' A ', value: 'x\ny' }],
    };
    expect(parse(result).result).toEqual(result);
  });
});

describe('sess_complete with a result', () => {
  it('sends the result with the completion and confirms it on the completed Session', async () => {
    const fake = new FakeSess();
    const adapter = adapterWith(dir.path, fake, { verify: acceptingVerifier(fake) });
    const { handle, eventId } = await answered(adapter, fake);
    const done = await adapter.complete({
      handle,
      expectedRevision: 1,
      responseEventId: eventId,
      result: ORDER,
    });
    // Changed expectation (sess-mcp-tools/11): the answer and its question come back too.
    expect(done).toEqual({
      interaction: {
        handle,
        revision: 1,
        state: 'completed',
        response: {
          eventId,
          session_id: SESSION_ID,
          actionId: 'submit',
          data: ANSWER_1.data,
          verified: true,
          actorAssurance: 'link_holder',
        },
        question: ROUND_1_QUESTION,
      },
    });
    const [sent] = completes(fake);
    expect(JSON.parse(sent!.body!)).toEqual({ result: ORDER });
    expect(fake.session).toMatchObject({ status: 'completed', result: ORDER });
    const [saved] = records();
    expect(saved.state).toBe('completed');
    expect(saved.processed.at(-1)).toMatchObject({
      operation: 'complete',
      bodyDigest: expect.stringMatching(/^[0-9a-f]{64}$/),
    });
  });

  it('without a result sends no body, as before', async () => {
    const fake = new FakeSess();
    const adapter = adapterWith(dir.path, fake, { verify: acceptingVerifier(fake) });
    const { handle, eventId } = await answered(adapter, fake);
    await adapter.complete({ handle, expectedRevision: 1, responseEventId: eventId });
    expect(completes(fake)[0]!.body).toBeUndefined();
    expect(fake.session!.result).toBeUndefined();
    expect(records()[0].processed.at(-1)).not.toHaveProperty('bodyDigest');
  });

  it('answers only the identical call from the saved completion; a different or missing result is refused', async () => {
    const fake = new FakeSess();
    const adapter = adapterWith(dir.path, fake, { verify: acceptingVerifier(fake) });
    const { handle, eventId } = await answered(adapter, fake);
    const call = { handle, expectedRevision: 1, responseEventId: eventId };
    const done = await adapter.complete({ ...call, result: ORDER });
    const writes = completes(fake).length;
    // Key order does not matter: the same result, canonically.
    const reordered = { rows: ORDER.rows, text: ORDER.text, title: ORDER.title };
    expect(await adapter.complete({ ...call, result: reordered })).toEqual(done);
    expect(await code(adapter.complete({ ...call, result: { title: 'Order sent' } }))).toBe(
      'PENDING_MUTATION_DIFFERS',
    );
    expect(await code(adapter.complete(call))).toBe('PENDING_MUTATION_DIFFERS');
    expect(completes(fake)).toHaveLength(writes);
  });

  it('a completion without a result is not answered for a later call with one', async () => {
    const fake = new FakeSess();
    const adapter = adapterWith(dir.path, fake, { verify: acceptingVerifier(fake) });
    const { handle, eventId } = await answered(adapter, fake);
    const call = { handle, expectedRevision: 1, responseEventId: eventId };
    await adapter.complete(call);
    expect(await code(adapter.complete({ ...call, result: ORDER }))).toBe('PENDING_MUTATION_DIFFERS');
    expect(completes(fake)).toHaveLength(1);
  });

  it('after an unknown outcome, replays the same body, key and version; a changed result is refused while pending', async () => {
    const fake = new FakeSess();
    const adapter = adapterWith(dir.path, fake, { verify: acceptingVerifier(fake) });
    const { handle, eventId } = await answered(adapter, fake);
    const call = { handle, expectedRevision: 1, responseEventId: eventId };
    fake.failNext = { method: 'POST', pathSuffix: '/complete', apply: false };
    expect(await code(adapter.complete({ ...call, result: ORDER }))).toBe('OUTCOME_UNKNOWN');
    const [pending] = records();
    expect(pending.state).toBe('complete_pending');
    expect(pending.pending.body).toEqual({ result: ORDER });
    expect(await code(adapter.complete({ ...call, result: { title: 'Order sent' } }))).toBe(
      'PENDING_MUTATION_DIFFERS',
    );
    expect(await code(adapter.complete(call))).toBe('PENDING_MUTATION_DIFFERS');
    // A fresh adapter reads the saved request back from disk and sends exactly it.
    const again = adapterWith(dir.path, fake, { verify: acceptingVerifier(fake) });
    expect((await again.complete({ ...call, result: ORDER })).interaction.state).toBe('completed');
    const attempts = completes(fake);
    expect(attempts).toHaveLength(2);
    expect(attempts[1]!.idempotencyKey).toBe(attempts[0]!.idempotencyKey);
    expect(attempts[1]!.ifMatch).toBe(attempts[0]!.ifMatch);
    expect(attempts[1]!.body).toBe(attempts[0]!.body);
    expect(fake.session!.result).toEqual(ORDER);
  });

  it('a lost reply after Sess completed is confirmed by the replay with the same key', async () => {
    const fake = new FakeSess();
    const adapter = adapterWith(dir.path, fake, { verify: acceptingVerifier(fake) });
    const { handle, eventId } = await answered(adapter, fake);
    const call = { handle, expectedRevision: 1, responseEventId: eventId, result: ORDER };
    fake.failNext = { method: 'POST', pathSuffix: '/complete', apply: true };
    expect(await code(adapter.complete(call))).toBe('OUTCOME_UNKNOWN');
    expect(fake.session).toMatchObject({ status: 'completed', result: ORDER });
    expect((await adapter.complete(call)).interaction.state).toBe('completed');
  });

  it('a Session completed with another result is not confirmed: the interaction is blocked', async () => {
    const fake = new FakeSess();
    const adapter = adapterWith(dir.path, fake, { verify: acceptingVerifier(fake) });
    const { handle, eventId } = await answered(adapter, fake);
    // Completed elsewhere at the same revision, with a different result: Sess answers 409.
    fake.session!.status = 'completed';
    fake.session!.result = { title: 'Order cancelled' };
    expect(
      await code(adapter.complete({ handle, expectedRevision: 1, responseEventId: eventId, result: ORDER })),
    ).toBe('RECOVERY_BLOCKED');
    expect(records()[0]).toMatchObject({ state: 'blocked', blockedReason: 'COMPLETE_NOT_CONFIRMED' });
  });

  it("Sess's refusal of the result (409 ACTION_NOT_ALLOWED) blocks the interaction for review", async () => {
    const fake = new FakeSess();
    const adapter = adapterWith(dir.path, fake, { verify: acceptingVerifier(fake) });
    const { handle, eventId } = await answered(adapter, fake);
    fake.rejectNext = { method: 'POST', pathSuffix: '/complete', status: 409, code: 'ACTION_NOT_ALLOWED' };
    expect(
      await code(adapter.complete({ handle, expectedRevision: 1, responseEventId: eventId, result: ORDER })),
    ).toBe('MUTATION_REJECTED');
    expect(records()[0]).toMatchObject({ state: 'blocked', blockedReason: 'ACTION_NOT_ALLOWED' });
  });
});
