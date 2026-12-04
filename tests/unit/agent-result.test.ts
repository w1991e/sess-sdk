// The agent's result on completion (Sess Decision 0019, rule 6): sessions.complete(id, { result }),
// the one-call ask()'s result function, and `result` read back on the Session and on its
// session.completed Event. The limits and refusals are Sess's (the contract's
// CompleteSessionRequest); the SDK sends what it is given and reports Sess's refusal.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import * as ts from 'typescript';
import { describe, expect, it, vi } from 'vitest';
import { Sess, SessError, type AgentResult } from '../../src/index.js';
import { AGENT_RESULT_LIMITS } from '../../src/internal/decode.js';
import { createFakeRuntime, FAKE_SESSION_ID, type FakeRuntime } from '../fixtures/fake-runtime.mjs';
import { API_KEY, EVENT_ID, RESPONSE, SESSION_ID, apiError, json, session } from '../fixtures/api.js';

const ROOT = join(import.meta.dirname, '..', '..');
const contract = JSON.parse(readFileSync(join(ROOT, 'contract/openapi.json'), 'utf8'));

const ORDER: AgentResult = {
  title: 'Order placed',
  text: 'Northside Supply confirmed the order.',
  rows: [
    { label: 'Order', value: 'PO-2041' },
    { label: 'Total', value: '$1,204.00' },
  ],
};
const completed = (extra: Record<string, unknown> = {}) =>
  session({ status: 'completed', responses: [RESPONSE], ...extra } as never);

function recorder(reply: () => Response) {
  const calls: { headers: Headers; body: string | undefined }[] = [];
  const fetch = vi.fn(async (_url: Parameters<typeof globalThis.fetch>[0], init?: RequestInit) => {
    calls.push({
      headers: new Headers(init?.headers),
      body: init?.body === undefined || init?.body === null ? undefined : String(init.body),
    });
    return reply();
  });
  return { fetch, calls, sess: new Sess({ apiKey: API_KEY, fetch, maxRetries: 2 }) };
}

describe('the contract: CompleteSessionRequest result', () => {
  const schema = contract.components.schemas.CompleteSessionRequest;
  const result = schema.properties.result;

  it('is optional, closed, and a title alone is a result', () => {
    expect(schema.required ?? []).toEqual([]);
    expect(schema.additionalProperties).toBe(false);
    expect(result.additionalProperties).toBe(false);
    expect(result.required).toEqual(['title']);
    expect(Object.keys(result.properties).sort()).toEqual(['rows', 'text', 'title']);
    expect(result.properties.rows.items.required).toEqual(['label', 'value']);
    expect(result.properties.rows.items.additionalProperties).toBe(false);
  });

  it('the limits the SDK reads back with are the contract’s, and each string needs a non-space', () => {
    const { title, text, rows } = result.properties;
    const { label, value } = rows.items.properties;
    expect(AGENT_RESULT_LIMITS).toEqual({
      title: title.maxLength,
      text: text.maxLength,
      rows: rows.maxItems,
      rowLabel: label.maxLength,
      rowValue: value.maxLength,
    });
    expect(AGENT_RESULT_LIMITS).toEqual({ title: 60, text: 280, rows: 8, rowLabel: 24, rowValue: 200 });
    // An empty rows array is refused: a result with no rows leaves the field out.
    expect(rows.minItems).toBe(1);
    for (const field of [title, text, label, value]) {
      expect(field.minLength).toBe(1);
      expect(field.pattern).toBe('\\S');
    }
  });

  it('the Session and the session.completed Event read it back with the same shape', () => {
    const read = contract.components.schemas.InteractiveSessionResponse.properties.result;
    const event = contract.components.schemas.SessionEventsResponse.properties.events.items.properties.result;
    for (const shape of [read, event]) {
      expect(shape.required).toEqual(['title']);
      expect(shape.properties.title.maxLength).toBe(result.properties.title.maxLength);
      expect(shape.properties.rows.maxItems).toBe(result.properties.rows.maxItems);
    }
  });
});

describe('sessions.complete(id, { result })', () => {
  it('sends no body without a result, as before', async () => {
    const { sess, calls } = recorder(() => json(completed(), 200, { etag: '"done"' }));
    await sess.sessions.complete(SESSION_ID, { ifMatch: '"one"' });
    expect(calls[0]!.body).toBeUndefined();
    expect(calls[0]!.headers.get('content-type')).toBeNull();
    // An explicit undefined is no result.
    await sess.sessions.complete(SESSION_ID, { ifMatch: '"one"', result: undefined });
    expect(calls[1]!.body).toBeUndefined();
  });

  it('sends exactly { result } and returns the completed Session that carries it', async () => {
    const { sess, calls } = recorder(() => json(completed({ result: ORDER }), 200, { etag: '"done"' }));
    const done = await sess.sessions.complete(SESSION_ID, { ifMatch: '"one"', result: ORDER });
    expect(JSON.parse(calls[0]!.body!)).toEqual({ result: ORDER });
    expect(calls[0]!.headers.get('content-type')).toBe('application/json');
    expect(calls[0]!.headers.get('if-match')).toBe('"one"');
    expect(done.data.result).toEqual(ORDER);
    // A title alone is a result.
    await sess.sessions.complete(SESSION_ID, { ifMatch: '"one"', result: { title: 'Done' } });
    expect(JSON.parse(calls[1]!.body!)).toEqual({ result: { title: 'Done' } });
  });

  it('replays an uncertain completion with the same key and the same body', async () => {
    let first = true;
    const { sess, calls } = recorder(() => {
      if (first) {
        first = false;
        throw new TypeError('lost response');
      }
      return json(completed({ result: ORDER }), 200, { etag: '"done"' });
    });
    await sess.sessions.complete(SESSION_ID, {
      ifMatch: '"one"',
      idempotencyKey: 'fixed-key',
      result: ORDER,
    });
    expect(calls).toHaveLength(2);
    expect(calls[1]!.body).toBe(calls[0]!.body);
    expect(calls[1]!.headers.get('idempotency-key')).toBe('fixed-key');
  });

  it.each([
    [
      '/result/title',
      60,
      61,
      '/result/title is 61 characters; the limit is 60. Shorten it to at most 60 characters.',
    ],
    [
      '/result/text',
      280,
      300,
      '/result/text is 300 characters; the limit is 280. Shorten it to at most 280 characters.',
    ],
    [
      '/result/rows/2/value',
      200,
      201,
      '/result/rows/2/value is 201 characters; the limit is 200. Shorten it to at most 200 characters.',
    ],
    // RES-2, signed: a result's rows are counted in Sess's own sentence (not the items line).
    ['/result/rows', 8, 9, '/result/rows has 9 rows; the limit is 8. Send at most 8.'],
  ])('reports a value over its limit as Sess names it: %s', async (field, limit, length, message) => {
    const { sess, fetch } = recorder(() => apiError(400, 'INVALID_SCHEMA', { field, limit, length }));
    const error = await sess.sessions
      .complete(SESSION_ID, { ifMatch: '"one"', result: ORDER })
      .catch((e: unknown) => e as SessError);
    expect(error).toBeInstanceOf(SessError);
    expect(error).toMatchObject({
      kind: 'api',
      status: 400,
      code: 'INVALID_SCHEMA',
      field,
      limit,
      length,
      outcome: 'rejected',
      message,
    });
    // A definite refusal: nothing was completed, and it is never retried.
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('a result on a Session of an Ask is a definite 409 ACTION_NOT_ALLOWED, never retried', async () => {
    const { sess, fetch } = recorder(() => apiError(409, 'ACTION_NOT_ALLOWED'));
    await expect(
      sess.sessions.complete(SESSION_ID, { ifMatch: '"one"', result: ORDER }),
    ).rejects.toMatchObject({ status: 409, code: 'ACTION_NOT_ALLOWED', outcome: 'rejected' });
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('refuses a result given as an accessor or inherited, before anything is sent', async () => {
    const { sess, fetch } = recorder(() => json(completed(), 200, { etag: '"done"' }));
    const accessor = { ifMatch: '"one"' } as { ifMatch: string; result?: AgentResult };
    Object.defineProperty(accessor, 'result', { enumerable: true, get: () => ORDER });
    await expect(sess.sessions.complete(SESSION_ID, accessor)).rejects.toMatchObject({
      kind: 'configuration',
      code: 'INVALID_JSON',
      outcome: 'not_sent',
    });
    const inherited = Object.assign(Object.create({ result: ORDER }), { ifMatch: '"one"' });
    await expect(sess.sessions.complete(SESSION_ID, inherited)).rejects.toMatchObject({
      code: 'INVALID_JSON',
      outcome: 'not_sent',
    });
    expect(fetch).not.toHaveBeenCalled();
  });

  it('a result never changes how the replay identity is checked or read (ASTRA-SDK-99-1)', async () => {
    // A getter identity is refused, with or without a result, and the getter never runs.
    for (const extra of [{}, { result: ORDER }, { result: undefined }]) {
      const { sess, fetch } = recorder(() => json(completed(), 200, { etag: '"done"' }));
      const getter = vi.fn(() => 'from-a-getter');
      const options = { ifMatch: '"one"', ...extra } as { ifMatch: string; result?: AgentResult };
      Object.defineProperty(options, 'idempotencyKey', { enumerable: true, get: getter });
      await expect(sess.sessions.complete(SESSION_ID, options)).rejects.toMatchObject({
        kind: 'configuration',
        outcome: 'not_sent',
      });
      expect(getter).not.toHaveBeenCalled();
      expect(fetch).not.toHaveBeenCalled();
    }
    // A non-enumerable own key is the caller's key, with a result, with none and with undefined.
    for (const extra of [{}, { result: ORDER }, { result: undefined }]) {
      const { sess, calls } = recorder(() =>
        json(completed('result' in extra && extra.result ? { result: ORDER } : {}), 200, { etag: '"done"' }),
      );
      const options = { ifMatch: '"one"', ...extra } as { ifMatch: string; result?: AgentResult };
      Object.defineProperty(options, 'idempotencyKey', { enumerable: false, value: 'durable-id' });
      await sess.sessions.complete(SESSION_ID, options);
      expect(calls[0]!.headers.get('idempotency-key')).toBe('durable-id');
      expect(calls[0]!.body === undefined ? undefined : JSON.parse(calls[0]!.body)).toEqual(
        'result' in extra && extra.result ? { result: ORDER } : undefined,
      );
    }
  });

  it('sends what it is given: the limits are Sess’s to check (no client-side limit)', async () => {
    const long = { title: 'x'.repeat(61) };
    const { sess, calls } = recorder(() =>
      apiError(400, 'INVALID_SCHEMA', { field: '/result/title', limit: 60, length: 61 }),
    );
    await expect(
      sess.sessions.complete(SESSION_ID, { ifMatch: '"one"', result: long }),
    ).rejects.toMatchObject({
      field: '/result/title',
    });
    expect(JSON.parse(calls[0]!.body!)).toEqual({ result: long });
  });
});

describe('reading the result back', () => {
  it('a completed Session and its session.completed Event carry it, exactly as sent', async () => {
    const events = {
      id: SESSION_ID,
      events: [
        {
          event_id: EVENT_ID,
          sequence: 1,
          revision: 1,
          type: 'session.completed',
          created_at: '2026-12-04T00:00:00.000Z',
          actor: { assurance: 'owner' },
          result: ORDER,
        },
      ],
    };
    const fetch = vi.fn(async (url: Parameters<typeof globalThis.fetch>[0]) =>
      String(url).endsWith('/events')
        ? json(events)
        : json(completed({ result: ORDER }), 200, { etag: '"done"' }),
    );
    const sess = new Sess({ apiKey: API_KEY, fetch });
    expect((await sess.sessions.retrieve(SESSION_ID)).data).toMatchObject({ result: ORDER });
    expect((await sess.sessions.listEvents(SESSION_ID)).data.events[0]!.result).toEqual(ORDER);
  });

  it('a Session without a result reads as before', async () => {
    const fetch = vi.fn(async () => json(completed(), 200, { etag: '"done"' }));
    const read = (await new Sess({ apiKey: API_KEY, fetch }).sessions.retrieve(SESSION_ID)).data;
    expect('result' in read).toBe(false);
  });

  it.each([
    ['on a Session that is not completed', session({ result: ORDER } as never)],
    ['without a title', completed({ result: { text: 'No title' } })],
    ['with an empty rows array', completed({ result: { title: 'T', rows: [] } })],
    [
      'with nine rows',
      completed({ result: { title: 'T', rows: Array(9).fill({ label: 'L', value: 'V' }) } }),
    ],
    ['with a title over 60', completed({ result: { title: 'x'.repeat(61) } })],
    ['with a row without its value', completed({ result: { title: 'T', rows: [{ label: 'L' }] } })],
  ])('refuses a result read back %s as a protocol error', async (_label, body) => {
    const fetch = vi.fn(async () => json(body, 200, { etag: '"done"' }));
    await expect(new Sess({ apiKey: API_KEY, fetch }).sessions.retrieve(SESSION_ID)).rejects.toMatchObject({
      kind: 'protocol',
      code: 'INVALID_RESPONSE',
    });
  });

  it('refuses a result on an Event other than session.completed', async () => {
    const fetch = vi.fn(async () =>
      json({
        id: SESSION_ID,
        events: [
          {
            event_id: EVENT_ID,
            sequence: 1,
            revision: 1,
            type: 'revision.published',
            created_at: '2026-12-04T00:00:00.000Z',
            actor: { assurance: 'owner' },
            result: ORDER,
          },
        ],
      }),
    );
    await expect(new Sess({ apiKey: API_KEY, fetch }).sessions.listEvents(SESSION_ID)).rejects.toMatchObject({
      kind: 'protocol',
    });
  });
});

const question = {
  question: 'Approve the purchase order?',
  fields: [
    { name: 'approved', label: 'Approve it', type: 'boolean' },
    { name: 'boxes', label: 'Boxes', type: 'integer', minimum: 1 },
  ],
} as const;
const valid = { approved: true, boxes: 12 };
const client = (runtime: FakeRuntime) => new Sess({ apiKey: API_KEY, fetch: runtime.fetch, maxRetries: 0 });
const completes = (runtime: FakeRuntime) =>
  runtime.requests.filter((r) => r.method === 'POST' && r.path.endsWith('/complete'));

describe('ask(): answer({ result }), the work and the result the person sees', () => {
  it('without a result function it completes with no body, as before', async () => {
    const runtime = createFakeRuntime();
    const handle = await client(runtime).ask(question);
    runtime.answer(valid);
    await expect(handle.answer()).resolves.toEqual(valid);
    expect(completes(runtime)[0]!.body).toBeUndefined();
    expect(runtime.session()!.result).toBeUndefined();
  });

  it('runs the function with the verified, typed answer, then completes with its result', async () => {
    const runtime = createFakeRuntime();
    const handle = await client(runtime).ask(question);
    runtime.answer(valid);
    const seen: unknown[] = [];
    const answer = await handle.answer({
      result: async (verified) => {
        seen.push(verified);
        // The work happens before completion: the Session is still waiting for the agent.
        expect(runtime.session()!.status).toBe('responded');
        expect(completes(runtime)).toHaveLength(0);
        const boxes: number = verified.boxes;
        return { title: 'Order placed', rows: [{ label: 'Boxes', value: String(boxes) }] };
      },
    });
    expect(answer).toEqual(valid);
    expect(seen).toEqual([valid]);
    expect(Object.isFrozen(seen[0])).toBe(true);
    expect(JSON.parse(completes(runtime)[0]!.body!)).toEqual({
      result: { title: 'Order placed', rows: [{ label: 'Boxes', value: '12' }] },
    });
    expect(runtime.session()).toMatchObject({
      status: 'completed',
      result: { title: 'Order placed', rows: [{ label: 'Boxes', value: '12' }] },
    });
  });

  it('a function that returns undefined completes with no result', async () => {
    const runtime = createFakeRuntime();
    const handle = await client(runtime).ask(question);
    runtime.answer(valid);
    const work = vi.fn(() => undefined);
    await handle.answer({ result: work });
    expect(work).toHaveBeenCalledTimes(1);
    expect(completes(runtime)[0]!.body).toBeUndefined();
    expect(runtime.session()!.status).toBe('completed');
  });

  it('never runs the work for an answer that is no longer the current step', async () => {
    const runtime = createFakeRuntime();
    const handle = await client(runtime).ask(question);
    runtime.answer(valid);
    runtime.publish(runtime.session()!.interaction);
    const work = vi.fn(() => ({ title: 'Order placed' }));
    await expect(handle.answer({ result: work })).rejects.toMatchObject({ code: 'REVISION_SUPERSEDED' });
    expect(work).not.toHaveBeenCalled();
    expect(completes(runtime)).toHaveLength(0);
  });

  it('an uncertain completion replays the same result without running the work again', async () => {
    const runtime = createFakeRuntime();
    const handle = await client(runtime).ask(question);
    runtime.answer(valid);
    let lose = true;
    runtime.setHook(({ method, path }) => {
      if (method === 'POST' && path.endsWith('/complete') && lose) {
        lose = false;
        throw new TypeError('synthetic network failure');
      }
      return undefined;
    });
    const work = vi.fn(async () => ORDER);
    await expect(handle.answer({ result: work })).rejects.toMatchObject({ outcome: 'unknown' });
    expect(runtime.session()!.status).toBe('responded');
    // The later call's own function is not run: the first one's result is replayed.
    const other = vi.fn(async () => ({ title: 'Another result' }));
    await expect(handle.answer({ result: other })).resolves.toEqual(valid);
    expect(work).toHaveBeenCalledTimes(1);
    expect(other).not.toHaveBeenCalled();
    const [first, second] = completes(runtime);
    expect(second!.idempotencyKey).toBe(first!.idempotencyKey);
    expect(second!.body).toBe(first!.body);
    expect(JSON.parse(second!.body!)).toEqual({ result: ORDER });
    expect(runtime.session()!.result).toEqual(ORDER);
  });

  it('a lost reply is confirmed by readback only when the Session holds exactly the result', async () => {
    const runtime = createFakeRuntime();
    const handle = await client(runtime).ask(question);
    runtime.answer(valid);
    let lose = true;
    runtime.setHook(async ({ method, path, url, init, route }) => {
      if (method === 'POST' && path.endsWith('/complete') && lose) {
        lose = false;
        await route(url, init);
        throw new TypeError('synthetic lost reply');
      }
      return undefined;
    });
    const work = vi.fn(async () => ORDER);
    await expect(handle.answer({ result: work })).rejects.toMatchObject({ outcome: 'unknown' });
    expect(runtime.session()!.status).toBe('completed');
    await expect(handle.answer({ result: work })).resolves.toEqual(valid);
    expect(work).toHaveBeenCalledTimes(1);
    expect(completes(runtime)).toHaveLength(1);
  });

  it('a Session completed elsewhere without the result is not confirmed, and the work never ran', async () => {
    const runtime = createFakeRuntime();
    const handle = await client(runtime).ask(question);
    runtime.answer(valid);
    runtime.completeNow();
    const work = vi.fn(async () => ORDER);
    await expect(handle.answer({ result: work })).rejects.toMatchObject({
      kind: 'protocol',
      code: 'INVALID_RESPONSE',
    });
    expect(work).not.toHaveBeenCalled();
    expect(completes(runtime)).toHaveLength(0);
  });

  it('a completion reply that does not hold the result is an unknown outcome', async () => {
    const runtime = createFakeRuntime();
    const handle = await client(runtime).ask(question);
    runtime.answer(valid);
    runtime.setHook(async ({ method, path, url, init, route }) => {
      if (!(method === 'POST' && path.endsWith('/complete'))) return undefined;
      const reply = await (await route(url, init)).json();
      delete reply.result;
      return new Response(JSON.stringify(reply), {
        status: 200,
        headers: { 'content-type': 'application/json', etag: '"no-result"' },
      });
    });
    await expect(handle.answer({ result: async () => ORDER })).rejects.toMatchObject({
      kind: 'protocol',
      code: 'INVALID_RESPONSE',
      outcome: 'unknown',
    });
  });

  it('if the work throws, nothing is completed, and a later call runs it again', async () => {
    const runtime = createFakeRuntime();
    const handle = await client(runtime).ask(question);
    runtime.answer(valid);
    const failure = new Error('synthetic work failure');
    await expect(
      handle.answer({
        result: () => {
          throw failure;
        },
      }),
    ).rejects.toBe(failure);
    expect(completes(runtime)).toHaveLength(0);
    expect(runtime.session()!.status).toBe('responded');
    const work = vi.fn(async () => ({ title: 'Order placed' }));
    await expect(handle.answer({ result: work })).resolves.toEqual(valid);
    expect(work).toHaveBeenCalledTimes(1);
    expect(runtime.session()!.result).toEqual({ title: 'Order placed' });
  });

  it('a result Sess refuses leaves the Session open, with field, limit and length; the work is not re-run', async () => {
    const runtime = createFakeRuntime();
    const handle = await client(runtime).ask(question);
    runtime.answer(valid);
    const work = vi.fn(async () => ({ title: 'x'.repeat(61) }));
    await expect(handle.answer({ result: work })).rejects.toMatchObject({
      kind: 'api',
      code: 'INVALID_SCHEMA',
      field: '/result/title',
      limit: 60,
      length: 61,
      outcome: 'rejected',
    });
    expect(runtime.session()!.status).toBe('responded');
    // The work already ran; its result is kept, so answer() refuses again without running it.
    await expect(handle.answer({ result: work })).rejects.toMatchObject({ code: 'INVALID_SCHEMA' });
    expect(work).toHaveBeenCalledTimes(1);
    // An empty rows array is refused too (a result with no rows leaves the field out). It is not a
    // length, so the error carries no field, limit or length (as every non-length refusal).
    const empty = createFakeRuntime();
    const second = await client(empty).ask(question);
    empty.answer(valid);
    const refused = await second.answer({ result: () => ({ title: 'T', rows: [] }) }).then(
      () => undefined,
      (e: unknown) => e as SessError,
    );
    expect(refused).toMatchObject({ code: 'INVALID_SCHEMA', outcome: 'rejected' });
    expect(refused?.field).toBeUndefined();
    expect(empty.session()!.status).toBe('responded');
  });

  it('refuses a result option that is not a function before waiting', async () => {
    const runtime = createFakeRuntime();
    const handle = await client(runtime).ask(question);
    await expect(handle.answer({ result: ORDER as never })).rejects.toMatchObject({
      kind: 'configuration',
      outcome: 'not_sent',
    });
    expect(runtime.requests.map((r) => r.path)).toEqual(['/v1/sessions']);
    expect(FAKE_SESSION_ID).toMatch(/^ses_/);
  });
});

describe("the README's result example", () => {
  // The marked block runs after the question example's link line, with `sendRefund` as the
  // reader's own work; Sess receives the result it returns. It is a `js` fence, like the error
  // example, because it continues the question example and is not a program on its own.
  async function run(answer: Record<string, unknown>) {
    const readme = readFileSync(join(ROOT, 'README.md'), 'utf8').replace(/\r\n/g, '\n');
    const marked = (name: string, fence: string) =>
      new RegExp(
        `<!-- example:${name} -->\\s*\`\`\`${fence}\\n([\\s\\S]*?)\\n\`\`\`\\s*<!-- /example:${name} -->`,
      ).exec(readme)?.[1];
    const ask = marked('ask', 'ts');
    const result = marked('ask-result', 'js');
    expect(ask).toBeTruthy();
    expect(result).toBeTruthy();
    const lines = ask!.split('\n').filter((line) => !line.startsWith('import '));
    const opening = lines.slice(
      0,
      lines.findIndex((line) => line.startsWith('console.log(')),
    );
    const compiled = ts.transpileModule([...opening, result!].join('\n'), {
      compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext },
    }).outputText;
    const runtime = createFakeRuntime({ autoAnswer: answer });
    class ExampleSess extends Sess {
      constructor(options: ConstructorParameters<typeof Sess>[0]) {
        super({ ...options, fetch: runtime.fetch });
      }
    }
    const refunds: number[] = [];
    const sendRefund = async (amount: number) => {
      // The work runs before the Session completes.
      expect(runtime.session()!.status).toBe('responded');
      refunds.push(amount);
    };
    const execute = new Function(
      'Sess',
      'process',
      'sendRefund',
      `return (async () => { ${compiled}\n})()`,
    ) as (
      SDK: typeof Sess,
      context: { env: Record<string, string> },
      work: typeof sendRefund,
    ) => Promise<void>;
    await execute(ExampleSess, { env: { SESS_API_KEY: API_KEY } }, sendRefund);
    return { runtime, refunds };
  }

  it('does the work with the verified answer, then completes with its result', async () => {
    const { runtime, refunds } = await run({ approved: true, amount: 12.5 });
    expect(refunds).toEqual([12.5]);
    expect(runtime.session()).toMatchObject({
      status: 'completed',
      result: { title: 'Refund sent', rows: [{ label: 'Amount', value: '12.50' }] },
    });
  });

  it('a declined refund does no work and completes with its own result', async () => {
    const { runtime, refunds } = await run({ approved: false, amount: 12.5 });
    expect(refunds).toEqual([]);
    expect(runtime.session()).toMatchObject({ status: 'completed', result: { title: 'Refund declined' } });
  });
});
