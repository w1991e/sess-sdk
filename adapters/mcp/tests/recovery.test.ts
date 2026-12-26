import { chmodSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Sess, SessError } from '@sess.si/sdk';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AdapterError } from '../src/errors.js';
import {
  COMPLETION_NOT_READABLE_LINES,
  EXCHANGE_CHANGE_UNCONFIRMED_LINES,
  EXCHANGE_NOT_READABLE_LINES,
  RECEIPT_CHECK_DEFERRED_LINE,
  SessMcpAdapter,
  type SessClient,
} from '../src/operations.js';
import { grantBinding } from '../src/store.js';
import { parseRequestArgs } from '../src/validate.js';
import {
  ANSWER_1,
  API_KEY,
  FakeSess,
  ORIGIN,
  ROUND_1,
  ROUND_2,
  SESSION_ID,
  acceptingVerifier,
  adapterWith,
  env,
  tempDir,
} from './helpers.js';
import { MemoryHandleBackend } from './memory-store.js';

/** The transient receipt-key line as signed (17 December 2026), written out. */
const DEFERRED_SIGNED =
  'An answer arrived, but Sess receipt keys were unavailable, so it is not verified and nothing was released or recorded. Call sess_response again shortly; the person does not need to answer again.';

let dir: ReturnType<typeof tempDir>;
beforeEach(() => {
  dir = tempDir();
});
afterEach(() => dir.cleanup());

const handles = () => join(dir.path, 'profiles', 'default', 'handles');
function record(handle: string): any {
  return JSON.parse(readFileSync(join(handles(), `${handle}.json`), 'utf8'));
}
async function failure(promise: Promise<unknown>): Promise<AdapterError> {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(AdapterError);
    return error as AdapterError;
  }
  throw new Error('expected an AdapterError');
}
const interaction = (value: unknown) => parseRequestArgs({ interaction: value }).interaction;

async function answered(adapter: SessMcpAdapter, fake: FakeSess) {
  const created = await adapter.request(parseRequestArgs({ interaction: ROUND_1 }));
  const eventId = fake.answer(ANSWER_1.data, ANSWER_1.action_id);
  await adapter.response({ handle: created.interaction.handle, revision: 1, waitMs: 0 });
  return { handle: created.interaction.handle, eventId };
}

describe('replay of a confirmed publish or complete', () => {
  it('an identical publish replay after success returns the confirmed state without a new write', async () => {
    const fake = new FakeSess();
    const adapter = adapterWith(dir.path, fake, { verify: acceptingVerifier(fake) });
    const { handle, eventId } = await answered(adapter, fake);
    const args = { handle, expectedRevision: 1, responseEventId: eventId, interaction: interaction(ROUND_2) };
    expect(await adapter.publish(args)).toEqual({ interaction: { handle, revision: 2, state: 'waiting' } });
    expect(await adapter.publish(args)).toEqual({ interaction: { handle, revision: 2, state: 'waiting' } });
    expect(fake.calls.filter((c) => c.method === 'PATCH')).toHaveLength(1);
    expect(record(handle).processed).toEqual([
      {
        eventId,
        operation: 'publish',
        expectedRevision: 1,
        bodyDigest: expect.stringMatching(/^[0-9a-f]{64}$/),
      },
    ]);
  });

  it('a publish replay with a different body or expected revision is refused and sends nothing', async () => {
    const fake = new FakeSess();
    const adapter = adapterWith(dir.path, fake, { verify: acceptingVerifier(fake) });
    const { handle, eventId } = await answered(adapter, fake);
    await adapter.publish({
      handle,
      expectedRevision: 1,
      responseEventId: eventId,
      interaction: interaction(ROUND_2),
    });
    const differentBody = { ...ROUND_2, title: 'A different next step' };
    expect(
      (
        await failure(
          adapter.publish({
            handle,
            expectedRevision: 1,
            responseEventId: eventId,
            interaction: interaction(differentBody),
          }),
        )
      ).code,
    ).toBe('PENDING_MUTATION_DIFFERS');
    expect(
      (
        await failure(
          adapter.publish({
            handle,
            expectedRevision: 2,
            responseEventId: eventId,
            interaction: interaction(ROUND_2),
          }),
        )
      ).code,
    ).toBe('PENDING_MUTATION_DIFFERS');
    expect(fake.calls.filter((c) => c.method === 'PATCH')).toHaveLength(1);
    expect(record(handle).state).toBe('waiting');
  });

  it('an exact publish replay after the interaction advanced further is refused', async () => {
    const fake = new FakeSess();
    const adapter = adapterWith(dir.path, fake, { verify: acceptingVerifier(fake) });
    const { handle, eventId } = await answered(adapter, fake);
    const args = { handle, expectedRevision: 1, responseEventId: eventId, interaction: interaction(ROUND_2) };
    await adapter.publish(args);
    fake.answer({ confirmed: true }, 'confirm');
    await adapter.response({ handle, revision: 2, waitMs: 0 });
    expect((await failure(adapter.publish(args))).code).toBe('RESPONSE_MISMATCH');
  });

  it('a complete replay with a different expected revision is refused after completion', async () => {
    const fake = new FakeSess();
    const adapter = adapterWith(dir.path, fake, { verify: acceptingVerifier(fake) });
    const { handle, eventId } = await answered(adapter, fake);
    await adapter.complete({ handle, expectedRevision: 1, responseEventId: eventId });
    expect(
      (await failure(adapter.complete({ handle, expectedRevision: 2, responseEventId: eventId }))).code,
    ).toBe('PENDING_MUTATION_DIFFERS');
  });

  it('a record written in another format version stops before any network call', async () => {
    const fake = new FakeSess();
    const adapter = adapterWith(dir.path, fake, { verify: acceptingVerifier(fake) });
    const { handle, eventId } = await answered(adapter, fake);
    const old = record(handle);
    old.schema = 1;
    old.processedEvents = [];
    delete old.processed;
    writeFileSync(join(handles(), `${handle}.json`), JSON.stringify(old));
    const before = fake.calls.length;
    const error = await failure(adapter.complete({ handle, expectedRevision: 1, responseEventId: eventId }));
    expect(error.code).toBe('STATE_STORE_ERROR');
    // Changed expectation: a record is loaded again after a request too, so the line says nothing of
    // what was sent.
    expect(error.message).toBe(
      'A saved exchange record uses an unsupported format version. It was left unchanged for manual inspection.',
    );
    expect(fake.calls).toHaveLength(before);
    expect(record(handle).schema).toBe(1);
  });
});

describe('compare-and-apply blocking', () => {
  it('a stale wait that observes later progress does not block the advanced record', async () => {
    const fake = new FakeSess();
    const adapter = adapterWith(dir.path, fake, { verify: acceptingVerifier(fake) });
    const created = await adapter.request(parseRequestArgs({ interaction: ROUND_1 }));
    const handle = created.interaction.handle;
    const eventId = fake.answer(ANSWER_1.data);
    // While the first read is in flight, a second call verifies the answer and publishes round 2.
    fake.beforeNextGet = async () => {
      await adapter.response({ handle, revision: 1, waitMs: 0 });
      await adapter.publish({
        handle,
        expectedRevision: 1,
        responseEventId: eventId,
        interaction: interaction(ROUND_2),
      });
    };
    const stale = await failure(adapter.response({ handle, revision: 1, waitMs: 0 }));
    expect(stale.code).toBe('INVALID_STATE');
    const saved = record(handle);
    expect(saved.state).toBe('waiting');
    expect(saved.revision).toBe(2);
    expect(saved.blockedReason).toBeUndefined();
  });
});

describe('deterministic rejection of a saved mutation', () => {
  it('400/422-style rejections block with a stable code instead of staying retryable', async () => {
    for (const [status, codeValue] of [
      [400, 'INVALID_SCHEMA'],
      [422, 'VALIDATION_FAILED'],
    ] as const) {
      const fake = new FakeSess();
      const adapter = adapterWith(dir.path, fake, { verify: acceptingVerifier(fake) });
      const { handle, eventId } = await answered(adapter, fake);
      fake.rejectNext = { method: 'PATCH', pathSuffix: fake.session!.id, status, code: codeValue };
      const error = await failure(
        adapter.publish({
          handle,
          expectedRevision: 1,
          responseEventId: eventId,
          interaction: interaction(ROUND_2),
        }),
      );
      expect(error.code).toBe('MUTATION_REJECTED');
      expect(error.retryable).toBe(false);
      expect(error.message).toContain(codeValue);
      expect(record(handle).state).toBe('blocked');
      expect(record(handle).blockedReason).toBe(codeValue);
    }
  });

  it('an unrecognized 4xx code is an unknown outcome (SDK rule) and never enters a message', async () => {
    const fake = new FakeSess();
    const adapter = adapterWith(dir.path, fake, { verify: acceptingVerifier(fake) });
    const { handle, eventId } = await answered(adapter, fake);
    fake.rejectNext = {
      method: 'POST',
      pathSuffix: '/complete',
      status: 400,
      code: 'bad code https://x.test/s/abc',
    };
    const error = await failure(adapter.complete({ handle, expectedRevision: 1, responseEventId: eventId }));
    // The SDK reports outcome "unknown" for codes outside its reviewed rejection table, so the
    // saved request stays pending for an identical replay.
    expect(error.code).toBe('OUTCOME_UNKNOWN');
    expect(error.message).not.toContain('x.test');
    expect(error.message).not.toContain('bad code');
    expect(record(handle).state).toBe('complete_pending');
  });

  it('a 409/412 conflict blocks and keeps the saved request as evidence', async () => {
    const fake = new FakeSess();
    const adapter = adapterWith(dir.path, fake, { verify: acceptingVerifier(fake) });
    const { handle, eventId } = await answered(adapter, fake);
    fake.rejectNext = {
      method: 'POST',
      pathSuffix: '/complete',
      status: 412,
      code: 'SESSION_REVISION_CONFLICT',
    };
    const error = await failure(adapter.complete({ handle, expectedRevision: 1, responseEventId: eventId }));
    expect(error.code).toBe('MUTATION_REJECTED');
    const saved = record(handle);
    expect(saved.state).toBe('blocked');
    expect(saved.blockedReason).toBe('SESSION_REVISION_CONFLICT');
    expect(saved.pending.operation).toBe('complete');
    // blocked is never auto-exited.
    expect(
      (await failure(adapter.complete({ handle, expectedRevision: 1, responseEventId: eventId }))).code,
    ).toBe('RECOVERY_BLOCKED');
  });

  it('a transient 503 keeps the saved request pending and replays the same identity', async () => {
    const fake = new FakeSess();
    const adapter = adapterWith(dir.path, fake, { verify: acceptingVerifier(fake) });
    const { handle, eventId } = await answered(adapter, fake);
    fake.rejectNext = { method: 'POST', pathSuffix: '/complete', status: 503, code: 'UNAVAILABLE' };
    const error = await failure(adapter.complete({ handle, expectedRevision: 1, responseEventId: eventId }));
    expect(error.code).toBe('OUTCOME_UNKNOWN');
    expect(error.retryable).toBe(true);
    expect(record(handle).state).toBe('complete_pending');
    expect(
      (await adapter.complete({ handle, expectedRevision: 1, responseEventId: eventId })).interaction.state,
    ).toBe('completed');
    const keys = fake.calls.filter((c) => c.path.endsWith('/complete')).map((c) => c.idempotencyKey);
    expect(new Set(keys).size).toBe(1);
  });
});

describe('create bookkeeping', () => {
  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
    'a save failure after a confirmed create is a non-retryable CREATED_NOT_SAVED',
    async () => {
      const fake = new FakeSess();
      const adapter = adapterWith(dir.path, fake);
      const original = fake.fetch;
      fake.fetch = async (input, init) => {
        const response = await original(input, init);
        if (init?.method === 'POST') chmodSync(handles(), 0o500);
        return response;
      };
      try {
        const error = await failure(adapter.request(parseRequestArgs({ interaction: ROUND_1 })));
        expect(error.code).toBe('CREATED_NOT_SAVED');
        expect(error.retryable).toBe(false);
        // Changed expectation (proposed): what another call does, as a fact.
        expect(error.message).toContain('Another sess_request would create a second form.');
      } finally {
        chmodSync(handles(), 0o700);
      }
      // The intent saved before dispatch remains; later calls report the unconfirmed create.
      const [name] = readdirSync(handles()).filter((n) => n.endsWith('.json'));
      const saved = JSON.parse(readFileSync(join(handles(), name!), 'utf8'));
      expect(saved.state).toBe('create_intent');
      expect((await failure(adapter.response({ handle: saved.handle, revision: 1 }))).code).toBe(
        'CREATE_OUTCOME_UNKNOWN',
      );
      expect(fake.calls.filter((c) => c.method === 'POST')).toHaveLength(1);
    },
  );
});

describe('unknown create outcome bookkeeping', () => {
  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
    'a save failure after an unknown create outcome is non-retryable and never re-creates',
    async () => {
      const fake = new FakeSess();
      fake.createFailure = 'network';
      const adapter = adapterWith(dir.path, fake);
      const original = fake.fetch;
      fake.fetch = async (input, init) => {
        if (init?.method === 'POST') chmodSync(handles(), 0o500);
        return original(input, init);
      };
      let error: AdapterError;
      try {
        error = await failure(adapter.request(parseRequestArgs({ interaction: ROUND_1 })));
      } finally {
        chmodSync(handles(), 0o700);
      }
      expect(error.code).toBe('CREATE_OUTCOME_UNKNOWN');
      expect(error.retryable).toBe(false);
      expect(error.message).toContain('another sess_request can create a second one');
      const [name] = readdirSync(handles()).filter((n) => n.endsWith('.json'));
      const saved = JSON.parse(readFileSync(join(handles(), name!), 'utf8'));
      expect(saved.state).toBe('create_intent');
      expect((await failure(adapter.response({ handle: saved.handle, revision: 1 }))).code).toBe(
        'CREATE_OUTCOME_UNKNOWN',
      );
      expect(fake.calls.filter((c) => c.method === 'POST')).toHaveLength(1);
    },
  );
});

describe('transient receipt-key failures', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('a genuinely signed answer verifies with the real SDK verifier (baseline)', async () => {
    const fake = new FakeSess();
    const adapter = adapterWith(dir.path, fake); // real client.receipts.verifyResponse
    const created = await adapter.request(parseRequestArgs({ interaction: ROUND_1 }));
    const eventId = fake.answerSigned(ANSWER_1.data, ANSWER_1.action_id);
    const result = await adapter.response({ handle: created.interaction.handle, revision: 1, waitMs: 0 });
    expect(result.interaction.state).toBe('answered');
    expect(result.interaction.response).toMatchObject({
      eventId,
      verified: true,
      actorAssurance: 'link_holder',
    });
  });

  it('a key endpoint 503 is retryable, records nothing, and a later call verifies the answer', async () => {
    // Both clocks are faked and move together: @sess.si/sdk 0.12.0 measures its key-refresh
    // cooldown on the wall clock (Date), and from 0.12.1 on elapsed time (performance.now), which
    // a step of the wall clock does not move.
    vi.useFakeTimers({ toFake: ['Date', 'performance'] });
    vi.setSystemTime(new Date('2026-10-14T12:00:00.000Z'));
    const fake = new FakeSess();
    const lines: string[] = [];
    const adapter = adapterWith(dir.path, fake, { lines }); // real verifier and key cache
    const created = await adapter.request(parseRequestArgs({ interaction: ROUND_1 }));
    const handle = created.interaction.handle;
    const eventId = fake.answerSigned(ANSWER_1.data, ANSWER_1.action_id);
    const before = JSON.stringify(record(handle));
    fake.rejectNext = {
      method: 'GET',
      pathSuffix: '/.well-known/sess-receipt-keys.json',
      status: 503,
      code: 'UNAVAILABLE',
    };
    const first = await failure(adapter.response({ handle, revision: 1, waitMs: 0 }));
    expect(first.code).toBe('SESS_UNAVAILABLE');
    expect(first.retryable).toBe(true);
    // Signed 17 December 2026: it says nothing about
    // whether Sess accepted the answer, and never asks the person to answer again.
    expect(first.message).toBe(DEFERRED_SIGNED);
    expect(RECEIPT_CHECK_DEFERRED_LINE).toBe(DEFERRED_SIGNED);
    expect(JSON.stringify(record(handle))).toBe(before);
    expect(record(handle).state).toBe('waiting');
    // Within the SDK's key-refresh cooldown the retry is still transient, never a block.
    const second = await failure(adapter.response({ handle, revision: 1, waitMs: 0 }));
    expect(second.code).toBe('SESS_UNAVAILABLE');
    expect(second.message).toBe(DEFERRED_SIGNED);
    expect(record(handle).state).toBe('waiting');
    expect(lines.join('\n')).toContain('verification_deferred');
    expect(lines.join('\n')).not.toContain('blocked');
    // After the cooldown the same handle re-reads and fully verifies the answer.
    vi.advanceTimersByTime(11_000);
    const third = await adapter.response({ handle, revision: 1, waitMs: 0 });
    expect(third.interaction.state).toBe('answered');
    expect(third.interaction.response).toMatchObject({ eventId, verified: true });
    expect(record(handle).state).toBe('answered');
  });

  it('a genuine verification failure still blocks', async () => {
    const fake = new FakeSess();
    const adapter = adapterWith(dir.path, fake);
    const created = await adapter.request(parseRequestArgs({ interaction: ROUND_1 }));
    fake.answerSigned(ANSWER_1.data, ANSWER_1.action_id);
    // Tamper with the accepted data after signing: the input hash no longer matches.
    fake.session!.responses[0].data = { activity: 'walk', hours: 3 };
    const error = await failure(
      adapter.response({ handle: created.interaction.handle, revision: 1, waitMs: 0 }),
    );
    expect(error.code).toBe('VERIFICATION_FAILED');
    expect(record(created.interaction.handle).state).toBe('blocked');
  });
});

/**
 * One of this connector's own exchanges that Sess answers 404 not found (SESSION_NOT_FOUND or
 * NOT_FOUND): Sess gives no reason. A read is NOT_FOUND, not retryable, and changes nothing; a first
 * send of a publish or a complete is NOT_FOUND, not retryable, and puts the record back as it was,
 * unblocked; the read-back of a completion Sess already accepted is NOT_FOUND and keeps the pending
 * completion. Every other failure keeps its earlier answer, and so does a replay of a change already
 * pending, since an earlier send of it may have landed.
 */
describe('an own exchange Sess answers not found', () => {
  // The lines, written out: a local server acts through its key, a hosted connector through the
  // person's connection.
  const READ = {
    // Changed expectation (proposed), here and below: each line says what happened, no longer whom to tell.
    key: 'This key cannot read that exchange. Nothing was changed.',
    connection: 'This connection cannot read that exchange. Nothing was changed.',
  };
  // One line for every change Sess answers not found, first send or repeat.
  const CHANGE = {
    key: 'This key cannot change that exchange now. An attempt to change it may already have gone through.',
    connection:
      'This connection cannot change that exchange now. An attempt to change it may already have gone through.',
  };
  const READBACK = {
    key: 'Sess accepted the completion, but this key cannot read that exchange now.',
    connection: 'Sess accepted the completion, but this connection cannot read that exchange now.',
  };
  const unavailableLine = (code?: string) =>
    `Sess could not be reached or returned an error${code ? ` (${code})` : ''}. Nothing was changed locally; the same call can be repeated.`;
  const unknownLine = (operation: string) =>
    `The ${operation} outcome is not confirmed. Repeat the same call to reconcile it with the saved request.`;
  // Changed expectation (proposed): what the server does from here, with no turn to the owner.
  const rejectedLine = (operation: string, reason: string) =>
    `Sess rejected the ${operation} (${reason}). The exchange is blocked: this server releases no answer from it and sends nothing more for it.`;
  const sessionPath = `/v1/sessions/${SESSION_ID}`;

  it('the exported lines are the words written out here', () => {
    expect(EXCHANGE_NOT_READABLE_LINES).toEqual(READ);
    expect(EXCHANGE_CHANGE_UNCONFIRMED_LINES).toEqual(CHANGE);
    expect(COMPLETION_NOT_READABLE_LINES).toEqual(READBACK);
  });

  /** A response Sess could give: a JSON error with this status and code (or none). */
  const answer = (status: number, code?: string) => () =>
    new Response(JSON.stringify({ error: { ...(code ? { code } : {}), message: 'synthetic' } }), {
      status,
      headers: { 'content-type': 'application/json' },
    });
  const networkFailure = () => {
    throw new TypeError('fetch failed');
  };
  /** Never answers: the SDK's own deadline ends the request (a timeout). */
  const noAnswer = (init: RequestInit) =>
    new Promise<Response>((_, reject) =>
      init.signal?.addEventListener('abort', () => reject(init.signal!.reason)),
    );

  type Respond = (init: RequestInit) => Response | undefined | Promise<Response | undefined>;
  /**
   * The fake runtime behind one-shot answers, matched in order by method and path ending; an answer
   * that returns undefined lets that request through. Every request sent is listed in `sent`.
   */
  function scripted(fake: FakeSess) {
    const rules: { method: string; suffix: string; respond: Respond }[] = [];
    const sent: string[] = [];
    /** The Idempotency-Key of every request sent, beside `sent` (null when none). */
    const keys: (string | null)[] = [];
    const fetch = async (input: string | URL | Request, init: RequestInit = {}) => {
      const url = new URL(typeof input === 'string' || input instanceof URL ? input : input.url);
      const method = init.method ?? 'GET';
      sent.push(`${method} ${url.pathname}`);
      keys.push(new Headers(init.headers).get('idempotency-key'));
      const i = rules.findIndex((r) => r.method === method && url.pathname.endsWith(r.suffix));
      if (i >= 0) {
        const [rule] = rules.splice(i, 1);
        const given = await rule!.respond(init);
        if (given) return given;
      }
      return fake.fetch(input, init);
    };
    return {
      fetch,
      sent,
      keys,
      on(method: string, suffix: string, respond: Respond) {
        rules.push({ method, suffix, respond });
      },
      pending: () => rules.length,
    };
  }
  type Script = ReturnType<typeof scripted>;
  interface ClientOptions {
    verify?: SessClient['receipts']['verifyResponse'];
    maxRetries?: number;
    timeoutMs?: number;
    /** Replaces the client's wait (a wait that ends as an SDK before link timing ends it). */
    wait?: SessClient['sessions']['waitForResponse'];
  }
  /** The real pinned SDK over the scripted fake runtime. */
  function client(script: Script, options: ClientOptions = {}): SessClient {
    const sess = new Sess({
      apiKey: API_KEY,
      baseUrl: ORIGIN,
      fetch: script.fetch as typeof fetch,
      maxRetries: options.maxRetries ?? 0,
      ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
    });
    const sessions = sess.sessions;
    return {
      sessions: options.wait
        ? ({
            create: sessions.create.bind(sessions),
            retrieve: sessions.retrieve.bind(sessions),
            publish: sessions.publish.bind(sessions),
            complete: sessions.complete.bind(sessions),
            waitForResponse: options.wait,
          } as SessClient['sessions'])
        : sessions,
      receipts: options.verify ? { verifyResponse: options.verify } : sess.receipts,
    };
  }
  /** Every file under the state directory, by path, byte for byte. */
  function savedFiles(root: string): Map<string, Buffer> {
    const files = new Map<string, Buffer>();
    for (const entry of readdirSync(root, { recursive: true, withFileTypes: true }))
      if (entry.isFile()) {
        const path = join(entry.parentPath, entry.name);
        files.set(path, readFileSync(path));
      }
    return files;
  }
  /** A local server: SESS_API_KEY and a profile state directory. */
  function local(script: Script, options: ClientOptions = {}) {
    const adapter = new SessMcpAdapter({
      env: env(dir.path),
      diagnostics: () => undefined,
      createClient: () => client(script, options),
    });
    return { adapter, saved: () => savedFiles(dir.path) };
  }
  /** A hosted connector: one connection's grant and a hosted-style store. */
  function hosted(script: Script, options: ClientOptions = {}) {
    const backend = new MemoryHandleBackend();
    const binding = grantBinding({
      origin: ORIGIN,
      workspaceId: 'wks_synthetic',
      principalId: 'usr_alice',
      clientId: 'https://host-one.test/client.json',
      grantId: 'grt_alice_one',
      grantGeneration: 'gen_1',
    });
    const adapter = new SessMcpAdapter({
      context: async () => ({
        client: client(script, options),
        store: backend.view(binding),
        maxWaitMs: 60_000,
      }),
      diagnostics: () => undefined,
    });
    return { adapter, saved: () => new Map(backend.rows) };
  }
  /** An exchange with a verified answer on revision 1 (state `answered`). */
  async function answeredWith(adapter: SessMcpAdapter, fake: FakeSess) {
    const created = await adapter.request(parseRequestArgs({ interaction: ROUND_1 }));
    const eventId = fake.answer(ANSWER_1.data, ANSWER_1.action_id);
    const read = await adapter.response({ handle: created.interaction.handle, revision: 1, waitMs: 0 });
    expect(read.interaction.state).toBe('answered');
    return { handle: created.interaction.handle, eventId };
  }
  async function created(adapter: SessMcpAdapter): Promise<string> {
    return (await adapter.request(parseRequestArgs({ interaction: ROUND_1 }))).interaction.handle;
  }
  function publishArgs(handle: string, eventId: string) {
    return { handle, expectedRevision: 1, responseEventId: eventId, interaction: interaction(ROUND_2) };
  }
  const shape = (error: AdapterError) => ({
    code: error.code,
    message: error.message,
    retryable: error.retryable,
  });
  const fresh = () => {
    dir.cleanup();
    dir = tempDir();
  };

  describe('reading it (sess_response)', () => {
    it('a read Sess answers 404 SESSION_NOT_FOUND or NOT_FOUND: NOT_FOUND, not retryable; only the read is sent, nothing changes, and a later read returns normally', async () => {
      for (const code of ['SESSION_NOT_FOUND', 'NOT_FOUND']) {
        fresh();
        const fake = new FakeSess();
        const script = scripted(fake);
        const { adapter, saved } = local(script, { verify: acceptingVerifier(fake) });
        const handle = await created(adapter);
        fake.answer(ANSWER_1.data, ANSWER_1.action_id);
        const before = saved();
        const sent = script.sent.length;
        script.on('GET', sessionPath, answer(404, code));

        const error = await failure(adapter.response({ handle, revision: 1, waitMs: 0 }));
        expect(shape(error), code).toEqual({ code: 'NOT_FOUND', message: READ.key, retryable: false });
        expect(script.sent.slice(sent), code).toEqual([`GET ${sessionPath}`]);
        expect(saved(), code).toEqual(before);
        expect(record(handle).state, code).toBe('waiting');

        const later = await adapter.response({ handle, revision: 1, waitMs: 0 });
        expect(later.interaction.state, code).toBe('answered');
        expect(later.interaction.response).toMatchObject({ data: ANSWER_1.data, verified: true });
      }
    });

    it('a wait whose polling Sess answers not found: the same refusal, the record not marked needs_resume', async () => {
      const fake = new FakeSess();
      const script = scripted(fake);
      const { adapter, saved } = local(script, { verify: acceptingVerifier(fake) });
      const handle = await created(adapter);
      const before = saved();
      const sent = script.sent.length;
      script.on('GET', sessionPath, answer(404, 'SESSION_NOT_FOUND'));
      const error = await failure(adapter.response({ handle, revision: 1, waitMs: 5000 }));
      expect(shape(error)).toEqual({ code: 'NOT_FOUND', message: READ.key, retryable: false });
      expect(script.sent.slice(sent)).toEqual([`GET ${sessionPath}`]);
      expect(saved()).toEqual(before);
    });

    it('the read after a wait that ended with the link expired: the same refusal, the record not blocked as expired', async () => {
      const fake = new FakeSess();
      const script = scripted(fake);
      const wait = (async (sessionId: string, options: { revision: number }) => {
        throw new SessError('wait_ended', 'The Sess link expired.', {
          code: 'LINK_EXPIRED',
          sessionId,
          revision: options.revision,
        });
      }) as unknown as SessClient['sessions']['waitForResponse'];
      const { adapter, saved } = local(script, { verify: acceptingVerifier(fake), wait });
      const handle = await created(adapter);
      const before = saved();
      const sent = script.sent.length;
      script.on('GET', sessionPath, answer(404, 'SESSION_NOT_FOUND'));
      const error = await failure(adapter.response({ handle, revision: 1, waitMs: 1000 }));
      expect(shape(error)).toEqual({ code: 'NOT_FOUND', message: READ.key, retryable: false });
      expect(script.sent.slice(sent)).toEqual([`GET ${sessionPath}`]);
      expect(saved()).toEqual(before);
    });

    it('the receipt check’s read of the Session or of the revision: the same refusal, not a verification failure, nothing released or recorded', async () => {
      for (const [name, suffix] of [
        ['the Session', sessionPath],
        ['the revision', '/surfaces/1'],
      ] as const) {
        fresh();
        const fake = new FakeSess();
        const script = scripted(fake);
        // The real SDK verifier, over the fake runtime's signed receipt.
        const { adapter, saved } = local(script);
        const handle = await created(adapter);
        fake.answerSigned(ANSWER_1.data, ANSWER_1.action_id);
        const before = saved();
        // The first read finds the answer; the check's own read is answered not found.
        if (suffix === sessionPath) script.on('GET', sessionPath, () => undefined);
        script.on('GET', suffix, answer(404, 'SESSION_NOT_FOUND'));
        const error = await failure(adapter.response({ handle, revision: 1, waitMs: 0 }));
        expect(shape(error), name).toEqual({ code: 'NOT_FOUND', message: READ.key, retryable: false });
        expect(script.pending(), name).toBe(0);
        expect(
          script.sent.filter((s) => !s.startsWith('GET ')),
          name,
        ).toEqual(['POST /v1/sessions']);
        expect(saved(), name).toEqual(before);

        const later = await adapter.response({ handle, revision: 1, waitMs: 0 });
        expect(later.interaction.state, name).toBe('answered');
      }
    });

    it('the currentness read before a release, first or cached: the same refusal, no answer released, the record as it was', async () => {
      const fake = new FakeSess();
      const script = scripted(fake);
      const { adapter, saved } = local(script, { verify: acceptingVerifier(fake) });
      const handle = await created(adapter);
      fake.answer(ANSWER_1.data, ANSWER_1.action_id);
      let before = saved();
      // The first read finds the answer; the currentness read after the check is not found.
      script.on('GET', sessionPath, () => undefined);
      script.on('GET', sessionPath, answer(404, 'NOT_FOUND'));
      let error = await failure(adapter.response({ handle, revision: 1, waitMs: 0 }));
      expect(shape(error)).toEqual({ code: 'NOT_FOUND', message: READ.key, retryable: false });
      expect(saved()).toEqual(before);
      expect(record(handle).state).toBe('waiting');

      // Now answered and saved; the cached release's fresh read is not found.
      expect((await adapter.response({ handle, revision: 1, waitMs: 0 })).interaction.state).toBe('answered');
      before = saved();
      const sent = script.sent.length;
      script.on('GET', sessionPath, answer(404, 'SESSION_NOT_FOUND'));
      error = await failure(adapter.response({ handle, revision: 1, waitMs: 0 }));
      expect(shape(error)).toEqual({ code: 'NOT_FOUND', message: READ.key, retryable: false });
      expect(script.sent.slice(sent)).toEqual([`GET ${sessionPath}`]);
      expect(saved()).toEqual(before);
      const later = await adapter.response({ handle, revision: 1, waitMs: 0 });
      expect(later.interaction.response).toMatchObject({ data: ANSWER_1.data });
    });

    it('every other failure of the read keeps its earlier answer, and nothing changes', async () => {
      const fake = new FakeSess();
      const script = scripted(fake);
      const { adapter, saved } = local(script, { verify: acceptingVerifier(fake), timeoutMs: 200 });
      const handle = await created(adapter);
      const before = saved();
      const cases: [string, Respond, string | undefined][] = [
        ['500', answer(500, 'INTERNAL_ERROR'), 'INTERNAL_ERROR'],
        ['401', answer(401, 'UNAUTHORIZED'), 'UNAUTHORIZED'],
        ['403', answer(403, 'ACTION_NOT_ALLOWED'), 'ACTION_NOT_ALLOWED'],
        ['a 404 with another code', answer(404, 'OTHER_CODE'), 'OTHER_CODE'],
        ['a 404 with no code', answer(404), undefined],
        ['a network failure', networkFailure, undefined],
        ['a timeout', noAnswer, undefined],
      ];
      for (const [name, respond, code] of cases) {
        script.on('GET', sessionPath, respond);
        const error = await failure(adapter.response({ handle, revision: 1, waitMs: 0 }));
        expect(shape(error), name).toEqual({
          code: 'SESS_UNAVAILABLE',
          message: unavailableLine(code),
          retryable: true,
        });
      }
      expect(saved()).toEqual(before);
    });

    it('through a client that raises the errors itself: only the not found of an exchange read is the refusal', async () => {
      const fake = new FakeSess();
      const script = scripted(fake);
      let next: unknown;
      const base = client(script, { verify: acceptingVerifier(fake) });
      const raising: SessClient = {
        ...base,
        sessions: {
          create: base.sessions.create.bind(base.sessions),
          waitForResponse: base.sessions.waitForResponse.bind(base.sessions),
          publish: base.sessions.publish.bind(base.sessions),
          complete: base.sessions.complete.bind(base.sessions),
          retrieve: (async (...args: Parameters<SessClient['sessions']['retrieve']>) => {
            if (next !== undefined) {
              const error = next;
              next = undefined;
              throw error;
            }
            return base.sessions.retrieve(...args);
          }) as SessClient['sessions']['retrieve'],
        } as SessClient['sessions'],
      };
      const adapter = new SessMcpAdapter({
        env: env(dir.path),
        diagnostics: () => undefined,
        createClient: () => raising,
      });
      const handle = await created(adapter);
      const before = savedFiles(dir.path);
      const read = 'sessions.retrieve';
      const cases: [string, SessError, { code: string; message: string; retryable: boolean }][] = [
        [
          'not found from the Session read',
          new SessError('api', 'x', { code: 'SESSION_NOT_FOUND', status: 404, operation: read }),
          { code: 'NOT_FOUND', message: READ.key, retryable: false },
        ],
        [
          'not found from another route (a public read)',
          new SessError('api', 'x', { code: 'NOT_FOUND', status: 404, operation: 'receipts.keys' }),
          { code: 'SESS_UNAVAILABLE', message: unavailableLine('NOT_FOUND'), retryable: true },
        ],
        [
          'an unknown outcome',
          new SessError('unknown_outcome', 'x', { code: 'SESSION_NOT_FOUND', status: 404, operation: read }),
          { code: 'SESS_UNAVAILABLE', message: unavailableLine('SESSION_NOT_FOUND'), retryable: true },
        ],
        [
          'SESSION_NOT_FOUND from the client itself',
          new SessError('configuration', 'x', { code: 'SESSION_NOT_FOUND', operation: read }),
          {
            code: 'NOT_CONFIGURED',
            message:
              'The Sess client rejected the request before sending it (SESSION_NOT_FOUND). Check the MCP server configuration. Nothing was changed.',
            retryable: false,
          },
        ],
        [
          'a protocol fault',
          new SessError('protocol', 'x', { code: 'INVALID_RESPONSE', status: 404, operation: read }),
          {
            code: 'SESS_PROTOCOL_ERROR',
            message:
              'Sess returned a response this client cannot accept (INVALID_RESPONSE). Check that SESS_API_ORIGIN is a compatible Sess API. Nothing was changed.',
            retryable: false,
          },
        ],
      ];
      for (const [name, error, expected] of cases) {
        next = error;
        const refused = await failure(adapter.response({ handle, revision: 1, waitMs: 0 }));
        expect(shape(refused), name).toEqual(expected);
      }
      expect(savedFiles(dir.path)).toEqual(before);
    });
  });

  describe('changing it (sess_publish, sess_complete)', () => {
    type Change = 'publish' | 'complete';
    const change = (adapter: SessMcpAdapter, operation: Change, handle: string, eventId: string) =>
      operation === 'publish'
        ? adapter.publish(publishArgs(handle, eventId))
        : adapter.complete({ handle, expectedRevision: 1, responseEventId: eventId });
    const route = (operation: Change) =>
      operation === 'publish'
        ? (['PATCH', sessionPath] as const)
        : (['POST', `${sessionPath}/complete`] as const);

    const reconciled = (operation: Change) =>
      operation === 'publish' ? { revision: 2, state: 'waiting' } : { revision: 1, state: 'completed' };
    /** The idempotency keys of every send of this change, in order. */
    const keysSent = (script: Script, operation: Change) => {
      const [method, path] = route(operation);
      return script.keys.filter((_, i) => script.sent[i] === `${method} ${path}`);
    };
    const until = async (condition: () => boolean) => {
      while (!condition()) await new Promise((resolve) => setTimeout(resolve, 2));
    };
    const gate = () => {
      let open!: () => void;
      const opened = new Promise<void>((resolve) => (open = resolve));
      return { opened, open };
    };

    it('a first send Sess answers not found: NOT_FOUND, not retryable; the pending change is kept with its key, nothing blocked, and the same call later goes through with that key', async () => {
      for (const operation of ['publish', 'complete'] as const)
        for (const code of ['SESSION_NOT_FOUND', 'NOT_FOUND']) {
          fresh();
          const label = `${operation} ${code}`;
          const fake = new FakeSess();
          const script = scripted(fake);
          const { adapter, saved } = local(script, { verify: acceptingVerifier(fake) });
          const { handle, eventId } = await answeredWith(adapter, fake);
          const sent = script.sent.length;
          const [method, path] = route(operation);
          let atSend: Map<string, Buffer> | undefined;
          script.on(method, path, () => {
            atSend = saved();
            return answer(404, code)();
          });

          const error = await failure(change(adapter, operation, handle, eventId));
          expect(shape(error), label).toEqual({ code: 'NOT_FOUND', message: CHANGE.key, retryable: false });
          // Only the one request was sent; the record is exactly as saved before the send.
          expect(script.sent.slice(sent), label).toEqual([`${method} ${path}`]);
          expect(saved(), label).toEqual(atSend);
          const kept = record(handle);
          expect(kept, label).toMatchObject({ state: `${operation}_pending`, pending: { operation } });
          expect(kept.blockedReason, label).toBeUndefined();
          const key = kept.pending.idempotencyKey;
          expect(keysSent(script, operation), label).toEqual([key]);

          // The same call, once Sess accepts it, goes through with the same saved identity.
          const done = await change(adapter, operation, handle, eventId);
          expect(done.interaction, label).toMatchObject(reconciled(operation));
          expect(keysSent(script, operation), label).toEqual([key, key]);
        }
    });

    it('two identical calls at once: one answered not found while the other lands; the saved identity survives and the other reconciles, not INVALID_STATE', async () => {
      for (const operation of ['publish', 'complete'] as const) {
        fresh();
        const fake = new FakeSess();
        const script = scripted(fake);
        const { adapter, saved } = local(script, { verify: acceptingVerifier(fake) });
        const { handle, eventId } = await answeredWith(adapter, fake);
        const [method, path] = route(operation);
        const refuseA = gate();
        const answerB = gate();
        let landed = false;
        // Call A's send waits, then is answered not found.
        script.on(method, path, async () => {
          await refuseA.opened;
          return answer(404, 'SESSION_NOT_FOUND')();
        });
        // Call B's send (the same saved request) lands at once; its answer waits.
        script.on(method, path, async (init) => {
          const response = await fake.fetch(`${ORIGIN}${path}`, init);
          landed = true;
          await answerB.opened;
          return response;
        });

        const callA = failure(change(adapter, operation, handle, eventId));
        await until(() => script.sent.filter((s) => s === `${method} ${path}`).length === 1);
        const pendingSaved = saved();
        const key = record(handle).pending.idempotencyKey;
        const callB = change(adapter, operation, handle, eventId);
        await until(() => landed);

        refuseA.open();
        const refused = await callA;
        expect(shape(refused), operation).toEqual({
          code: 'NOT_FOUND',
          message: CHANGE.key,
          retryable: false,
        });
        // The pending identity, key and saved request bytes, survives A's refusal.
        expect(saved(), operation).toEqual(pendingSaved);
        expect(record(handle).pending.idempotencyKey, operation).toBe(key);

        answerB.open();
        const done = await callB;
        expect(done.interaction, operation).toMatchObject(reconciled(operation));
        expect(keysSent(script, operation), operation).toEqual([key, key]);
      }
    });

    it('two identical calls at once, the other’s answer lost: a later identical call reuses the same key and recovers', async () => {
      for (const operation of ['publish', 'complete'] as const) {
        fresh();
        const fake = new FakeSess();
        const script = scripted(fake);
        const { adapter } = local(script, { verify: acceptingVerifier(fake) });
        const { handle, eventId } = await answeredWith(adapter, fake);
        const [method, path] = route(operation);
        const refuseA = gate();
        const answerB = gate();
        let landed = false;
        script.on(method, path, async () => {
          await refuseA.opened;
          return answer(404, 'SESSION_NOT_FOUND')();
        });
        // Call B's send lands, but its answer is lost.
        script.on(method, path, async (init) => {
          await fake.fetch(`${ORIGIN}${path}`, init);
          landed = true;
          await answerB.opened;
          throw new TypeError('fetch failed');
        });

        const callA = failure(change(adapter, operation, handle, eventId));
        await until(() => script.sent.filter((s) => s === `${method} ${path}`).length === 1);
        const key = record(handle).pending.idempotencyKey;
        const callB = failure(change(adapter, operation, handle, eventId));
        await until(() => landed);
        refuseA.open();
        expect((await callA).code, operation).toBe('NOT_FOUND');
        answerB.open();
        expect(shape(await callB), operation).toEqual({
          code: 'OUTCOME_UNKNOWN',
          message: unknownLine(operation),
          retryable: true,
        });
        expect(record(handle).pending.idempotencyKey, operation).toBe(key);

        // The later identical call sends the same key and Sess's replay of it reconciles.
        const done = await change(adapter, operation, handle, eventId);
        expect(done.interaction, operation).toMatchObject(reconciled(operation));
        expect(keysSent(script, operation), operation).toEqual([key, key, key]);
      }
    });

    it('a repeat of a change whose outcome was not confirmed, answered not found: NOT_FOUND, not retryable, the pending change kept byte for byte, nothing blocked; the same call later goes through', async () => {
      for (const operation of ['publish', 'complete'] as const)
        for (const code of ['SESSION_NOT_FOUND', 'NOT_FOUND']) {
          fresh();
          const label = `${operation} ${code}`;
          const fake = new FakeSess();
          const script = scripted(fake);
          const { adapter, saved } = local(script, { verify: acceptingVerifier(fake) });
          const { handle, eventId } = await answeredWith(adapter, fake);
          const [method, path] = route(operation);
          // The first send lands, but its answer is lost.
          fake.failNext = {
            method,
            pathSuffix: operation === 'complete' ? '/complete' : SESSION_ID,
            apply: true,
          };
          const first = await failure(change(adapter, operation, handle, eventId));
          expect(shape(first), label).toEqual({
            code: 'OUTCOME_UNKNOWN',
            message: unknownLine(operation),
            retryable: true,
          });
          const pendingSaved = saved();
          const sent = script.sent.length;
          // Sess now answers the repeat not found, which cannot show that nothing was written.
          script.on(method, path, answer(404, code));
          const repeat = await failure(change(adapter, operation, handle, eventId));
          expect(shape(repeat), label).toEqual({
            code: 'NOT_FOUND',
            message: CHANGE.key,
            retryable: false,
          });
          expect(script.sent.slice(sent), label).toEqual([`${method} ${path}`]);
          expect(saved(), label).toEqual(pendingSaved);
          expect(record(handle), label).toMatchObject({
            state: `${operation}_pending`,
            pending: { operation },
          });
          expect(record(handle).blockedReason, label).toBeUndefined();
          // Other calls answer as they do for any pending change.
          const read = await failure(adapter.response({ handle, revision: 1, waitMs: 0 }));
          expect(read.code, label).toBe('MUTATION_PENDING');
          // The same call, once Sess answers it, reconciles the change that landed.
          const done = await change(adapter, operation, handle, eventId);
          expect(done.interaction, label).toMatchObject(
            operation === 'publish' ? { revision: 2, state: 'waiting' } : { revision: 1, state: 'completed' },
          );
          const keys = script.sent.filter((s) => s === `${method} ${path}`);
          expect(keys, label).toHaveLength(3);
        }
    });

    // A refusal because of a restricted or deleted receipt of the exchange, written out (proposed).
    const EVIDENCE = [
      [409, 'EVIDENCE_RESTRICTED'],
      [410, 'EVIDENCE_DELETED'],
    ] as const;
    const evidenceLine = (code: string, operation: Change, earlier: boolean) => {
      const settles = earlier
        ? 'This attempt changed nothing; it does not show whether an earlier attempt went through.'
        : 'This attempt changed nothing.';
      return code === 'EVIDENCE_RESTRICTED'
        ? `Sess refused the ${operation}: a receipt of this exchange is restricted. ${settles} It left the saved request as it was. A restriction can be lifted; Sess refuses this request until then.`
        : `Sess refused the ${operation}: a receipt was deleted. ${settles} The refusal is permanent. The exchange is blocked: this server releases no answer from it and sends nothing more for it.`;
    };

    it('a first send Sess refuses for a restricted receipt: that refusal, not an unknown outcome and not retryable; the saved request is kept byte for byte and goes through with the same key once the restriction is lifted', async () => {
      for (const operation of ['publish', 'complete'] as const) {
        fresh();
        const fake = new FakeSess();
        const script = scripted(fake);
        // The SDK may retry; it does not retry this refusal.
        const { adapter, saved } = local(script, { verify: acceptingVerifier(fake), maxRetries: 2 });
        const { handle, eventId } = await answeredWith(adapter, fake);
        const [method, path] = route(operation);
        let atSend: Map<string, Buffer> | undefined;
        script.on(method, path, () => {
          atSend = saved();
          return answer(409, 'EVIDENCE_RESTRICTED')();
        });
        const error = await failure(change(adapter, operation, handle, eventId));
        expect(shape(error), operation).toEqual({
          code: 'EVIDENCE_RESTRICTED',
          message: evidenceLine('EVIDENCE_RESTRICTED', operation, false),
          retryable: false,
        });
        expect(error.message, operation).not.toMatch(/repeat|not confirmed/i);
        expect(saved(), operation).toEqual(atSend);
        const kept = record(handle);
        expect(kept, operation).toMatchObject({ state: `${operation}_pending`, pending: { operation } });
        expect(kept.blockedReason, operation).toBeUndefined();
        const key = kept.pending.idempotencyKey;
        expect(keysSent(script, operation), operation).toEqual([key]);

        const done = await change(adapter, operation, handle, eventId);
        expect(done.interaction, operation).toMatchObject(reconciled(operation));
        expect(keysSent(script, operation), operation).toEqual([key, key]);
      }
    });

    it('a first send Sess refuses for a deleted receipt: a permanent refusal; the exchange is blocked with its saved request kept, and nothing more is sent', async () => {
      for (const operation of ['publish', 'complete'] as const) {
        fresh();
        const fake = new FakeSess();
        const script = scripted(fake);
        const { adapter } = local(script, { verify: acceptingVerifier(fake), maxRetries: 2 });
        const { handle, eventId } = await answeredWith(adapter, fake);
        const [method, path] = route(operation);
        let pending: unknown;
        script.on(method, path, () => {
          pending = record(handle).pending;
          return answer(410, 'EVIDENCE_DELETED')();
        });
        const error = await failure(change(adapter, operation, handle, eventId));
        expect(shape(error), operation).toEqual({
          code: 'EVIDENCE_DELETED',
          message: evidenceLine('EVIDENCE_DELETED', operation, false),
          retryable: false,
        });
        expect(error.message, operation).not.toMatch(/repeat|can be lifted/i);
        expect(record(handle), operation).toMatchObject({
          state: 'blocked',
          blockedReason: 'EVIDENCE_DELETED',
        });
        expect(record(handle).pending, operation).toEqual(pending);

        // Neither the same call nor a read sends anything, and neither asks for a repeat.
        const sent = script.sent.length;
        for (const again of [
          await failure(change(adapter, operation, handle, eventId)),
          await failure(adapter.response({ handle, revision: 1, waitMs: 0 })),
        ]) {
          expect(again, operation).toMatchObject({ code: 'RECOVERY_BLOCKED', retryable: false });
          expect(again.message, operation).toContain('(EVIDENCE_DELETED)');
        }
        expect(script.sent.length, operation).toBe(sent);
      }
    });

    it('an unknown outcome, then either refusal: the refusal is told as this attempt’s, the earlier outcome as still open, and the saved request is unchanged', async () => {
      for (const operation of ['publish', 'complete'] as const)
        for (const [status, code] of EVIDENCE) {
          fresh();
          const label = `${operation} ${code}`;
          const fake = new FakeSess();
          const script = scripted(fake);
          const { adapter } = local(script, { verify: acceptingVerifier(fake) });
          const { handle, eventId } = await answeredWith(adapter, fake);
          const [method, path] = route(operation);
          // The first send lands, but its answer is lost: still an unknown outcome, as before.
          script.on(method, path, async (init) => {
            await fake.fetch(`${ORIGIN}${path}`, init);
            return networkFailure();
          });
          expect(shape(await failure(change(adapter, operation, handle, eventId))), label).toEqual({
            code: 'OUTCOME_UNKNOWN',
            message: unknownLine(operation),
            retryable: true,
          });
          const pending = record(handle).pending;

          script.on(method, path, answer(status, code));
          expect(shape(await failure(change(adapter, operation, handle, eventId))), label).toEqual({
            code,
            message: evidenceLine(code, operation, true),
            retryable: false,
          });
          expect(record(handle).pending, label).toEqual(pending);
          expect(keysSent(script, operation), label).toEqual([
            pending.idempotencyKey,
            pending.idempotencyKey,
          ]);
          if (code === 'EVIDENCE_DELETED') {
            expect(record(handle).state, label).toBe('blocked');
            continue;
          }
          // Once lifted, the identical call settles the change that had landed.
          const done = await change(adapter, operation, handle, eventId);
          expect(done.interaction, label).toMatchObject(reconciled(operation));
        }
    });

    it('a lost attempt and then either refusal inside one call: the earlier attempt is told as still open', async () => {
      for (const operation of ['publish', 'complete'] as const)
        for (const [status, code] of EVIDENCE) {
          fresh();
          const label = `${operation} ${code}`;
          const fake = new FakeSess();
          const script = scripted(fake);
          const { adapter } = local(script, { verify: acceptingVerifier(fake), maxRetries: 1 });
          const { handle, eventId } = await answeredWith(adapter, fake);
          const [method, path] = route(operation);
          script.on(method, path, networkFailure);
          script.on(method, path, answer(status, code));
          const error = await failure(change(adapter, operation, handle, eventId));
          expect(shape(error), label).toEqual({
            code,
            message: evidenceLine(code, operation, true),
            retryable: false,
          });
          expect(script.pending(), label).toBe(0);
        }
    });

    it('a hosted connection answers both refusals the same way', async () => {
      for (const operation of ['publish', 'complete'] as const)
        for (const [status, code] of EVIDENCE) {
          const label = `${operation} ${code}`;
          const fake = new FakeSess();
          const script = scripted(fake);
          const { adapter } = hosted(script, { verify: acceptingVerifier(fake) });
          const { handle, eventId } = await answeredWith(adapter, fake);
          const [method, path] = route(operation);
          script.on(method, path, answer(status, code));
          expect(shape(await failure(change(adapter, operation, handle, eventId))), label).toEqual({
            code,
            message: evidenceLine(code, operation, false),
            retryable: false,
          });
        }
    });

    it('control: a 409 or 410 that is not one of these two refusals stays an unknown outcome', async () => {
      for (const operation of ['publish', 'complete'] as const)
        for (const [status, code] of [
          [409, 'EVIDENCE_DELETED'],
          [410, 'EVIDENCE_RESTRICTED'],
          [409, 'OTHER_CODE'],
          [410, undefined],
        ] as const) {
          fresh();
          const label = `${operation} ${status} ${code}`;
          const fake = new FakeSess();
          const script = scripted(fake);
          const { adapter } = local(script, { verify: acceptingVerifier(fake) });
          const { handle, eventId } = await answeredWith(adapter, fake);
          const [method, path] = route(operation);
          script.on(method, path, answer(status, code));
          expect(shape(await failure(change(adapter, operation, handle, eventId))), label).toEqual({
            code: 'OUTCOME_UNKNOWN',
            message: unknownLine(operation),
            retryable: true,
          });
          expect(record(handle).state, label).toBe(`${operation}_pending`);
        }
    });

    it('a repeat answered 401 or 403 still blocks, as before', async () => {
      for (const operation of ['publish', 'complete'] as const)
        for (const [status, code] of [
          [401, 'UNAUTHORIZED'],
          [403, 'ACTION_NOT_ALLOWED'],
        ] as const) {
          fresh();
          const label = `${operation} ${status}`;
          const fake = new FakeSess();
          const script = scripted(fake);
          const { adapter } = local(script, { verify: acceptingVerifier(fake) });
          const { handle, eventId } = await answeredWith(adapter, fake);
          const [method, path] = route(operation);
          fake.failNext = {
            method,
            pathSuffix: operation === 'complete' ? '/complete' : SESSION_ID,
            apply: true,
          };
          await failure(change(adapter, operation, handle, eventId));
          script.on(method, path, answer(status, code));
          const repeat = await failure(change(adapter, operation, handle, eventId));
          expect(shape(repeat), label).toEqual({
            code: 'MUTATION_REJECTED',
            message: rejectedLine(operation, code),
            retryable: false,
          });
          expect(record(handle), label).toMatchObject({ state: 'blocked', blockedReason: code });
        }
    });

    it('a not found after a retried attempt whose outcome was uncertain is an unknown outcome, as before: the change stays pending', async () => {
      for (const operation of ['publish', 'complete'] as const) {
        fresh();
        const fake = new FakeSess();
        const script = scripted(fake);
        const { adapter } = local(script, { verify: acceptingVerifier(fake), maxRetries: 1 });
        const { handle, eventId } = await answeredWith(adapter, fake);
        const [method, path] = route(operation);
        // The first attempt lands and its answer is lost; the SDK's retry is answered not found.
        script.on(method, path, async (init) => {
          await fake.fetch(`${ORIGIN}${path}`, init);
          throw new TypeError('fetch failed');
        });
        script.on(method, path, answer(404, 'SESSION_NOT_FOUND'));
        const error = await failure(change(adapter, operation, handle, eventId));
        expect(shape(error), operation).toEqual({
          code: 'OUTCOME_UNKNOWN',
          message: unknownLine(operation),
          retryable: true,
        });
        expect(script.pending(), operation).toBe(0);
        expect(record(handle).state, operation).toBe(`${operation}_pending`);
        // The first attempt did land.
        expect(fake.session!.revision === 2 || fake.session!.status === 'completed', operation).toBe(true);
      }
    });

    it('every other failure of a first send keeps its earlier answer', async () => {
      const cases: [string, Respond, string][] = [
        ['500', answer(500, 'INTERNAL_ERROR'), 'unknown'],
        ['a network failure', networkFailure, 'unknown'],
        ['a timeout', noAnswer, 'unknown'],
        ['401', answer(401, 'UNAUTHORIZED'), 'UNAUTHORIZED'],
        ['403', answer(403, 'ACTION_NOT_ALLOWED'), 'ACTION_NOT_ALLOWED'],
        // Outside the SDK's table of definite refusals: an unknown outcome.
        ['a 404 with another code', answer(404, 'OTHER_CODE'), 'unknown'],
        ['a 404 with no code', answer(404), 'unknown'],
      ];
      for (const operation of ['publish', 'complete'] as const)
        for (const [name, respond, outcome] of cases) {
          fresh();
          const label = `${operation}: ${name}`;
          const fake = new FakeSess();
          const script = scripted(fake);
          const { adapter } = local(script, { verify: acceptingVerifier(fake), timeoutMs: 200 });
          const { handle, eventId } = await answeredWith(adapter, fake);
          const [method, path] = route(operation);
          script.on(method, path, respond);
          const error = await failure(change(adapter, operation, handle, eventId));
          if (outcome === 'unknown') {
            expect(shape(error), label).toEqual({
              code: 'OUTCOME_UNKNOWN',
              message: unknownLine(operation),
              retryable: true,
            });
            expect(record(handle).state, label).toBe(`${operation}_pending`);
          } else {
            expect(shape(error), label).toEqual({
              code: 'MUTATION_REJECTED',
              message: rejectedLine(operation, outcome),
              retryable: false,
            });
            expect(record(handle), label).toMatchObject({ state: 'blocked', blockedReason: outcome });
          }
        }
    });

    it('a not found the SDK reports as an unknown outcome stays pending, as before', async () => {
      for (const operation of ['publish', 'complete'] as const) {
        fresh();
        const fake = new FakeSess();
        const script = scripted(fake);
        const base = client(script, { verify: acceptingVerifier(fake) });
        const unknown = new SessError('api', 'x', {
          code: 'SESSION_NOT_FOUND',
          status: 404,
          operation: `sessions.${operation}`,
          outcome: 'unknown',
        });
        const raising: SessClient = {
          ...base,
          sessions: {
            create: base.sessions.create.bind(base.sessions),
            retrieve: base.sessions.retrieve.bind(base.sessions),
            waitForResponse: base.sessions.waitForResponse.bind(base.sessions),
            publish: async () => {
              throw unknown;
            },
            complete: async () => {
              throw unknown;
            },
          } as unknown as SessClient['sessions'],
        };
        const adapter = new SessMcpAdapter({
          env: env(dir.path),
          diagnostics: () => undefined,
          createClient: () => raising,
        });
        const { handle, eventId } = await answeredWith(adapter, fake);
        const error = await failure(change(adapter, operation, handle, eventId));
        expect(shape(error), operation).toEqual({
          code: 'OUTCOME_UNKNOWN',
          message: unknownLine(operation),
          retryable: true,
        });
        expect(record(handle).state, operation).toBe(`${operation}_pending`);
      }
    });
  });

  describe('the read-back of a completion Sess already accepted', () => {
    /** Sess completed the exchange (an earlier send landed) and answers this send SESSION_COMPLETED. */
    const completedElsewhere = (fake: FakeSess, also?: () => void) => () => {
      also?.();
      fake.session!.status = 'completed';
      return answer(409, 'SESSION_COMPLETED')();
    };

    it('Sess answers it not found: NOT_FOUND, not retryable; the pending completion is kept as it is, and the same call settles it later', async () => {
      const fake = new FakeSess();
      const script = scripted(fake);
      const { adapter, saved } = local(script, { verify: acceptingVerifier(fake) });
      const { handle, eventId } = await answeredWith(adapter, fake);
      let atSend: Map<string, Buffer> | undefined;
      const sent = script.sent.length;
      script.on(
        'POST',
        `${sessionPath}/complete`,
        completedElsewhere(fake, () => (atSend = saved())),
      );
      script.on('GET', sessionPath, answer(404, 'SESSION_NOT_FOUND'));
      const error = await failure(
        adapter.complete({ handle, expectedRevision: 1, responseEventId: eventId }),
      );
      expect(shape(error)).toEqual({ code: 'NOT_FOUND', message: READBACK.key, retryable: false });
      expect(script.sent.slice(sent)).toEqual([`POST ${sessionPath}/complete`, `GET ${sessionPath}`]);
      expect(saved()).toEqual(atSend);
      expect(record(handle).state).toBe('complete_pending');

      // Once Sess shows the exchange again, the same call confirms the completion.
      const done = await adapter.complete({ handle, expectedRevision: 1, responseEventId: eventId });
      expect(done.interaction.state).toBe('completed');
    });

    it('every other failure of the read-back keeps its earlier answer', async () => {
      const cases: [string, Respond][] = [
        ['500', answer(500, 'INTERNAL_ERROR')],
        ['a 404 with another code', answer(404, 'OTHER_CODE')],
        ['a network failure', networkFailure],
      ];
      for (const [name, respond] of cases) {
        fresh();
        const fake = new FakeSess();
        const script = scripted(fake);
        const { adapter } = local(script, { verify: acceptingVerifier(fake) });
        const { handle, eventId } = await answeredWith(adapter, fake);
        script.on('POST', `${sessionPath}/complete`, completedElsewhere(fake));
        script.on('GET', sessionPath, respond);
        const error = await failure(
          adapter.complete({ handle, expectedRevision: 1, responseEventId: eventId }),
        );
        expect(shape(error), name).toEqual({
          code: 'OUTCOME_UNKNOWN',
          message:
            'Sess reports the exchange completed, but it could not be read back to confirm. Repeat the same sess_complete call later.',
          retryable: true,
        });
        expect(record(handle).state, name).toBe('complete_pending');
      }
    });

    it('on a hosted connector the read, the first send of a change and the read-back each say "This connection"; nothing else changes', async () => {
      // The read.
      let fake = new FakeSess();
      let script = scripted(fake);
      let { adapter, saved } = hosted(script, { verify: acceptingVerifier(fake) });
      const handle = await created(adapter);
      let before = saved();
      script.on('GET', sessionPath, answer(404, 'SESSION_NOT_FOUND'));
      expect(shape(await failure(adapter.response({ handle, revision: 1, waitMs: 0 })))).toEqual({
        code: 'NOT_FOUND',
        message: READ.connection,
        retryable: false,
      });
      expect(saved()).toEqual(before);

      // A first publish.
      fake = new FakeSess();
      script = scripted(fake);
      ({ adapter, saved } = hosted(script, { verify: acceptingVerifier(fake) }));
      let answered = await answeredWith(adapter, fake);
      script.on('PATCH', sessionPath, () => {
        before = saved();
        return answer(404, 'SESSION_NOT_FOUND')();
      });
      expect(shape(await failure(adapter.publish(publishArgs(answered.handle, answered.eventId))))).toEqual({
        code: 'NOT_FOUND',
        message: CHANGE.connection,
        retryable: false,
      });
      // The saved request is kept exactly as it was when sent.
      expect(saved()).toEqual(before);
      const published = await adapter.publish(publishArgs(answered.handle, answered.eventId));
      expect(published.interaction.state).toBe('waiting');

      // A completion's read-back.
      fake = new FakeSess();
      script = scripted(fake);
      ({ adapter, saved } = hosted(script, { verify: acceptingVerifier(fake) }));
      answered = await answeredWith(adapter, fake);
      script.on('POST', `${sessionPath}/complete`, completedElsewhere(fake));
      script.on('GET', sessionPath, answer(404, 'NOT_FOUND'));
      const readback = await failure(
        adapter.complete({ handle: answered.handle, expectedRevision: 1, responseEventId: answered.eventId }),
      );
      expect(shape(readback)).toEqual({ code: 'NOT_FOUND', message: READBACK.connection, retryable: false });

      // A repeat of a publish whose outcome was not confirmed.
      fake = new FakeSess();
      script = scripted(fake);
      ({ adapter, saved } = hosted(script, { verify: acceptingVerifier(fake) }));
      answered = await answeredWith(adapter, fake);
      fake.failNext = { method: 'PATCH', pathSuffix: SESSION_ID, apply: true };
      await failure(adapter.publish(publishArgs(answered.handle, answered.eventId)));
      before = saved();
      script.on('PATCH', sessionPath, answer(404, 'SESSION_NOT_FOUND'));
      expect(shape(await failure(adapter.publish(publishArgs(answered.handle, answered.eventId))))).toEqual({
        code: 'NOT_FOUND',
        message: CHANGE.connection,
        retryable: false,
      });
      expect(saved()).toEqual(before);
    });
  });
});
