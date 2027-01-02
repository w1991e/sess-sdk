// sess_answer at a connected agent's address, run
// against any answer store: the local profile store and the hosted-style memory store here; the
// Sess runtime's hosted store with the same function. The address holds no question: reading it
// starts nothing; answering it (the start action, empty data, at the card's revision) is the Start;
// then each call on the same address reads the run, and once the agent asks, reads and answers its
// question at the run's private link through the existing path. A start is sent once per authority,
// address and card revision: an outcome that is not known is resolved only by the identical call,
// never by a new commitment. Each scenario says what it shows.
// Exported as @sess.si/mcp/testing, at this package's version; no runtime entry imports it.
import {
  LinkAnswering,
  MAX_RUN_RESULT_BYTES,
  linkReader,
  type LinkAnswerResult,
  type LinkExchangeResult,
  type LinkOperations,
  type LinkReadResult,
  type LinkStartResult,
} from '../answer.js';
import {
  AGENT_RESULT_NOTES,
  ANSWER_MESSAGES,
  CONNECTED_MESSAGES,
  CONNECTED_START_NOTE,
  FINAL_RESULT_LINE,
  PROPOSED_MESSAGES,
  PUBLIC_LINK_NOTE,
  READ_LINK_MESSAGES,
  UNSIGNED_MESSAGES,
  exchangeSummary,
  startedSummary,
} from '../answer-words.js';
import {
  answerKey,
  decodeAnswerIntent,
  decodeLinkRead,
  linkDigest,
  occurrenceDigest,
  submissionOccurrence,
  type AnswerStore,
} from '../answer-store.js';
import { AdapterError, type DiagnosticEvent } from '../errors.js';
import {
  API_ORIGIN,
  FakeAgentAddress,
  FakePublicLink,
  faultyStore,
  onlyRefused,
  TEST_ORIGIN,
} from './fakes.js';
import type { TestApi } from './contract.js';
import type { AnswerHarness } from './scenarios.js';
import type { JsonObject } from '../validate.js';

type Diag = { event: DiagnosticEvent; fields: Record<string, unknown> };

function engine(
  store: AnswerStore,
  address: { operations(): LinkOperations },
  diags: Diag[] = [],
  ops?: LinkOperations,
): LinkAnswering {
  return new LinkAnswering({
    store,
    links: ops ?? address.operations(),
    apiOrigin: API_ORIGIN,
    allowInsecureLocalhost: false,
    diagnostics: (event, fields = {}) => diags.push({ event, fields }),
    waitMs: 2_000,
  });
}

async function failure(promise: Promise<unknown>): Promise<AdapterError> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof AdapterError) return error;
    throw error;
  }
  throw new Error('expected a refusal');
}

type Read = LinkReadResult | LinkExchangeResult;
type Answered = LinkAnswerResult | LinkStartResult;
const asRead = (r: Read): LinkReadResult['link'] => {
  if (!('link' in r)) throw new Error(`expected a read, got ${JSON.stringify(r)}`);
  return r.link;
};
const asRun = (r: Read): LinkExchangeResult['exchange'] => {
  if (!('exchange' in r)) throw new Error('expected a run state');
  return r.exchange;
};
const asStart = (r: Answered): LinkStartResult['start'] => {
  if (!('start' in r)) throw new Error('expected a start');
  return r.start;
};
const asAnswer = (r: Answered): LinkAnswerResult['answer'] => {
  if (!('answer' in r)) throw new Error('expected an answer');
  return r.answer;
};

/** An agent's final result, as it reports one (synthetic). */
const FINAL_RESULT = { title: 'Your weekend', rows: [{ label: 'Saturday', value: 'Lakes' }] };

/** The Start: the card's one action, empty data, at the card's revision. */
const startArgs = (
  address: FakeAgentAddress,
  over: Partial<{ revision: number; data: JsonObject }> = {},
) => ({
  link: address.href,
  revision: over.revision ?? address.revision,
  action: 'start',
  data: over.data ?? {},
});

export function connectedScenarios(
  label: string,
  makeHarness: () => Promise<AnswerHarness & { cleanup(): void }>,
  { describe, it, expect }: TestApi,
): void {
  describe(`sess_answer at a connected agent's address: ${label}`, () => {
    const withHarness = (fn: (h: AnswerHarness) => Promise<void>) => async () => {
      const h = await makeHarness();
      try {
        await fn(h);
      } finally {
        h.cleanup();
      }
    };
    /** Nothing a result, an error or a diagnostic carries holds a run's credential or a private link. */
    const hidden = (address: FakeAgentAddress, ...values: unknown[]) => {
      const text = JSON.stringify(values, (_k, v: unknown) => (v instanceof Error ? v.message : v));
      for (const run of address.runs.values()) {
        expect(text).not.toContain(run.credential);
        if (run.child) expect(text).not.toContain(run.child.href.split('/').pop()!);
      }
    };

    it(
      'reading the address starts nothing: its Start card at revision 3, the connected note, nothing saved but the read',
      withHarness(async (h) => {
        const address = new FakeAgentAddress();
        const store = await h.open(h.bindings.a);
        const read = asRead(await engine(store, address).read(address.href));
        expect(read).toMatchObject({ state: 'active', revision: 3, start: CONNECTED_START_NOTE });
        expect(read.actions.map((a) => a.id)).toEqual(['start']);
        expect(address.starts).toBe(0);
        expect(address.runs.size).toBe(0);
        const home = linkDigest(TEST_ORIGIN, new URL(address.href).pathname);
        expect(await store.loadIntent(answerKey(h.bindings.a, home, 3))).toBeUndefined();
      }),
    );

    it(
      'answering it is the Start: the intent is saved before the start leaves, one run, its state read once, and no credential anywhere it can be seen',
      withHarness(async (h) => {
        const address = new FakeAgentAddress();
        const store = await h.open(h.bindings.a);
        const diags: Diag[] = [];
        await engine(store, address, diags).read(address.href);
        const home = linkDigest(TEST_ORIGIN, new URL(address.href).pathname);
        const key = answerKey(h.bindings.a, home, 3);
        let savedAtSend: unknown;
        const ops = address.operations();
        const watched: LinkOperations = {
          ...ops,
          send: async (link, request, secret) => {
            savedAtSend = await store.loadIntent(key);
            return ops.send(link, request, secret);
          },
        };
        const result = await engine(store, address, diags, watched).answer(startArgs(address));
        expect(savedAtSend, 'durable before the start left').toMatchObject({
          state: 'pending',
          sendBegun: true,
          agent: true,
          door: 'public',
          revision: 3,
        });
        const start = asStart(result);
        expect(start).toMatchObject({
          outcome: 'accepted',
          revision: 3,
          action: 'start',
          acknowledged: true,
        });
        expect(start.exchange).toBe('pending');
        expect(start.summary).toContain('Sess accepted the start.');
        expect(address.runs.size).toBe(1);
        expect(address.starts).toBe(1);
        expect(address.runReads).toBe(1);
        const saved = await store.loadIntent(key);
        expect(saved).toMatchObject({ state: 'accepted', agent: true });
        expect(saved?.run?.invocationId).toBe([...address.runs.values()][0]!.id);
        hidden(address, result, diags);
      }),
    );

    it(
      'then each call on the address reads the run: pending is said, an answer is refused and nothing is sent; once the agent asks, its question is read and answered at its private link, the address never asked again',
      withHarness(async (h) => {
        const address = new FakeAgentAddress();
        const store = await h.open(h.bindings.a);
        await engine(store, address).read(address.href);
        await engine(store, address).answer(startArgs(address));
        const pending = asRun(await engine(store, address).read(address.href));
        expect(pending.state).toBe('pending');
        const early = await failure(
          engine(store, address).answer({
            link: address.href,
            revision: 1,
            action: 'approve',
            data: { note: 'x' },
          }),
        );
        expect([early.code, early.message]).toEqual(['NOT_ANSWERABLE', CONNECTED_MESSAGES.notAskedYet]);
        expect(address.starts).toBe(1);

        const child = address.ask();
        const question = asRead(await engine(store, address).read(address.href));
        expect(question).toMatchObject({ state: 'active', revision: 1 });
        expect(question.start).toBeUndefined();
        expect(question.actions.map((a) => a.id)).toEqual(['approve', 'reject']);
        const runReads = address.runReads;
        const answered = asAnswer(
          await engine(store, address).answer({
            link: address.href,
            revision: 1,
            action: 'approve',
            data: { note: 'ok' },
          }),
        );
        expect(answered).toMatchObject({ outcome: 'accepted', revision: 1, action: 'approve' });
        expect(answered.file_verified).toBe(true);
        expect(answered.file.status).toBe(h.savesFiles ? 'saved' : 'returned');
        expect(child.events).toHaveLength(1);
        // The continuation is saved with the start: no run read for the answer, and the address
        // was asked only for its card and the one start.
        expect(address.runReads).toBe(runReads);
        expect(address.asked.filter((a) => a.at === 'address').map((a) => a.op)).toEqual(['read', 'send']);
        expect(address.starts).toBe(1);
        // The same question again: the identical call is the same answer, never a second.
        asAnswer(
          await engine(store, address).answer({
            link: address.href,
            revision: 1,
            action: 'approve',
            data: { note: 'ok' },
          }),
        );
        expect(child.events).toHaveLength(1);
        hidden(address, answered);
      }),
    );

    it(
      'an answer whose own call finds the question ready is refused after that run read, and says only that this call sent no answer',
      withHarness(async (h) => {
        const address = new FakeAgentAddress();
        const store = await h.open(h.bindings.a);
        await engine(store, address).read(address.href);
        await engine(store, address).answer(startArgs(address));
        const child = address.ask();
        const runReads = address.runReads;
        const unread = await failure(
          engine(store, address).answer({
            link: address.href,
            revision: 1,
            action: 'approve',
            data: { note: 'ok' },
          }),
        );
        expect([unread.code, unread.message]).toEqual(['INVALID_ARGUMENTS', ANSWER_MESSAGES.noRead]);
        expect(unread.message).toMatch(/ This call sent no answer\.$/);
        expect(address.runReads, 'the run was read on this call').toBe(runReads + 1);
        expect(child.events).toHaveLength(0);
        expect(address.starts).toBe(1);
      }),
    );

    it(
      'a lost reply: the start is resolved only by the identical call, under the same commitment; a read meanwhile sends nothing; a restart changes nothing',
      withHarness(async (h) => {
        const address = new FakeAgentAddress();
        const store = await h.open(h.bindings.a);
        await engine(store, address).read(address.href);
        address.nextStart = 'drop_ack';
        const lost = await failure(engine(store, address).answer(startArgs(address)));
        expect([lost.code, lost.message, lost.retryable]).toEqual([
          'OUTCOME_UNKNOWN',
          CONNECTED_MESSAGES.startUnknown,
          true,
        ]);
        expect(address.runs.size, 'the lost start was applied').toBe(1);
        // A read does not resolve it and sends nothing.
        const read = await failure(engine(store, address).read(address.href));
        expect(read.code).toBe('OUTCOME_UNKNOWN');
        expect(address.starts).toBe(1);
        // Another answer to the address is not a start and sends nothing.
        const other = await failure(engine(store, address).answer(startArgs(address, { data: { x: 1 } })));
        expect(other.code).toBe('ANSWER_CONFLICT');
        expect(address.starts).toBe(1);
        // A restart: a new view of the store, as a new process opens it.
        const again = await h.open(h.bindings.a);
        const recovered = asStart(await engine(again, address).answer(startArgs(address)));
        expect(recovered.outcome).toBe('accepted');
        expect(address.runs.size, 'one run').toBe(1);
        expect(address.starts, 'one identical resend').toBe(2);
      }),
    );

    it(
      'changed input under the same start conflicts; the identical start later returns the same start; concurrent identical starts make one run',
      withHarness(async (h) => {
        const address = new FakeAgentAddress();
        const store = await h.open(h.bindings.a);
        await engine(store, address).read(address.href);
        const [a, b] = await Promise.all([
          engine(store, address).answer(startArgs(address)),
          engine(store, address).answer(startArgs(address)),
        ]);
        expect(asStart(a).client_event_id).toBe(asStart(b).client_event_id);
        expect(address.runs.size).toBe(1);
        const changed = await failure(
          engine(store, address).answer(startArgs(address, { data: { note: 'x' } })),
        );
        expect(changed.code).toBe('ANSWER_CONFLICT');
        const same = asStart(await engine(store, address).answer(startArgs(address)));
        expect(same.client_event_id).toBe(asStart(a).client_event_id);
        expect(address.runs.size).toBe(1);
        expect(address.starts).toBe(1);
      }),
    );

    it(
      'each end is said distinctly, on a read and on an answer, and nothing is sent: finished, failed, cancelled, expired, revoked',
      withHarness(async (h) => {
        for (const state of ['finished', 'failed', 'cancelled', 'expired', 'revoked'] as const) {
          const address = new FakeAgentAddress();
          const store = await h.open(h.bindings.a);
          await engine(store, address).read(address.href);
          await engine(store, address).answer(startArgs(address));
          address.end(state);
          expect(asRun(await engine(store, address).read(address.href)).state).toBe(state);
          const refused = await failure(
            engine(store, address).answer({ link: address.href, revision: 1, action: 'approve', data: {} }),
          );
          expect([state, refused.code, refused.message]).toEqual([
            state,
            'NOT_ANSWERABLE',
            CONNECTED_MESSAGES.runEnded(state),
          ]);
          expect(address.starts).toBe(1);
          // The identical start is still the same start, never a second one.
          const again = asStart(await engine(store, address).answer(startArgs(address)));
          expect(again.exchange).toBe(state);
          expect(address.runs.size).toBe(1);
        }
      }),
    );

    it(
      'the agent’s final result: null until it reports one, then relayed as read, on a read of the address and on the identical start, with its own line; never a file or a receipt, nothing sent',
      withHarness(async (h) => {
        const address = new FakeAgentAddress();
        const store = await h.open(h.bindings.a);
        await engine(store, address).read(address.href);
        const started = asStart(await engine(store, address).answer(startArgs(address)));
        expect(started.result).toBeNull();
        expect(started.summary).not.toContain(FINAL_RESULT_LINE);
        expect(asRun(await engine(store, address).read(address.href)).result).toBeNull();
        address.report(FINAL_RESULT);
        address.end('finished');
        const read = asRun(await engine(store, address).read(address.href));
        expect(read).toEqual({
          state: 'finished',
          result: FINAL_RESULT,
          summary: exchangeSummary('finished', true),
        });
        expect(read.summary).toContain(FINAL_RESULT_LINE);
        const again = asStart(await engine(store, address).answer(startArgs(address)));
        expect(again).toMatchObject({ exchange: 'finished', result: FINAL_RESULT });
        expect(again.summary).toBe(startedSummary('finished', true));
        // A start's result holds no file and claims no receipt.
        expect(Object.keys(again).sort()).toEqual(
          [
            'acknowledged',
            'action',
            'client_event_id',
            'exchange',
            'outcome',
            'result',
            'revision',
            'summary',
          ].sort(),
        );
        expect(address.starts).toBe(1);
        expect(address.runs.size).toBe(1);
        hidden(address, read, again);
      }),
    );

    it(
      'a lost start reply: the identical start returns the same run and the agent’s final result, with no start beyond that one identical resend; repeating it again sends nothing',
      withHarness(async (h) => {
        const address = new FakeAgentAddress();
        const store = await h.open(h.bindings.a);
        await engine(store, address).read(address.href);
        address.nextStart = 'drop_ack';
        expect((await failure(engine(store, address).answer(startArgs(address)))).code).toBe(
          'OUTCOME_UNKNOWN',
        );
        // Meanwhile the agent ran and reported its final result.
        address.report(FINAL_RESULT);
        address.end('finished');
        // A restart: a new view of the store, as a new process opens it.
        const again = await h.open(h.bindings.a);
        const recovered = asStart(await engine(again, address).answer(startArgs(address)));
        expect(recovered).toMatchObject({ outcome: 'accepted', exchange: 'finished', result: FINAL_RESULT });
        expect(address.starts, 'the start and its one identical resend').toBe(2);
        expect(address.runs.size, 'one run').toBe(1);
        const reads = address.runReads;
        const repeated = asStart(await engine(again, address).answer(startArgs(address)));
        expect(repeated.result).toEqual(FINAL_RESULT);
        expect(repeated.client_event_id).toBe(recovered.client_event_id);
        expect(address.starts, 'nothing more sent').toBe(2);
        expect(address.runReads).toBe(reads + 1);
        hidden(address, recovered, repeated);
      }),
    );

    it(
      'after the agent asked and was answered, the identical start reads the run again and carries its final result; nothing is sent',
      withHarness(async (h) => {
        const address = new FakeAgentAddress();
        const store = await h.open(h.bindings.a);
        await engine(store, address).read(address.href);
        await engine(store, address).answer(startArgs(address));
        const child = address.ask();
        await engine(store, address).read(address.href);
        await engine(store, address).answer({
          link: address.href,
          revision: 1,
          action: 'approve',
          data: { note: 'ok' },
        });
        address.report(FINAL_RESULT);
        const start = asStart(await engine(store, address).answer(startArgs(address)));
        expect(start).toMatchObject({ exchange: 'ready', result: FINAL_RESULT });
        expect(start.summary).toContain(FINAL_RESULT_LINE);
        expect(address.starts).toBe(1);
        expect(child.events).toHaveLength(1);
        hidden(address, start);
      }),
    );

    it(
      'a final result is relayed only as Sess bounds it: an object of at most 16,384 canonical bytes; anything else is not Sess’s, and the run reads as unavailable with no result',
      withHarness(async (h) => {
        const at = { t: 'x'.repeat(MAX_RUN_RESULT_BYTES - 8) };
        const over = { t: 'x'.repeat(MAX_RUN_RESULT_BYTES - 7) };
        for (const [result, relayed] of [
          [at, true],
          [over, false],
          [['a list'], false],
          ['text', false],
        ] as const) {
          const address = new FakeAgentAddress();
          const store = await h.open(h.bindings.a);
          await engine(store, address).read(address.href);
          await engine(store, address).answer(startArgs(address));
          address.report(result as never);
          address.end('finished');
          const start = asStart(await engine(store, address).answer(startArgs(address)));
          if (relayed) expect(start).toMatchObject({ exchange: 'finished', result });
          else expect(start).toMatchObject({ exchange: 'unavailable', result: null });
          expect(address.starts).toBe(1);
        }
      }),
    );

    it(
      'a run that cannot be read now: the start is still accepted, a read says try again, nothing more is started',
      withHarness(async (h) => {
        const address = new FakeAgentAddress();
        const store = await h.open(h.bindings.a);
        await engine(store, address).read(address.href);
        address.runUnreachable = true;
        const start = asStart(await engine(store, address).answer(startArgs(address)));
        expect(start.exchange).toBe('unavailable');
        const read = await failure(engine(store, address).read(address.href));
        expect([read.code, read.message, read.retryable]).toEqual([
          'SESS_UNAVAILABLE',
          CONNECTED_MESSAGES.runUnreachable,
          true,
        ]);
        address.runUnreachable = false;
        expect(asRun(await engine(store, address).read(address.href)).state).toBe('pending');
        expect(address.starts).toBe(1);
      }),
    );

    it(
      'an accepted start whose acceptance could not be saved stays uncertain; the identical start gets the same run back, never a new one',
      withHarness(async (h) => {
        const address = new FakeAgentAddress();
        const inner = await h.open(h.bindings.a);
        await engine(inner, address).read(address.href);
        // The claim, the send mark, then the acceptance with its run: that save fails.
        const store = faultyStore(inner, {
          failSave: (record) => (record.run !== undefined ? 'fail' : undefined),
        });
        const start = asStart(await engine(store, address).answer(startArgs(address)));
        expect(start.exchange).toBe('pending'); // known in this call
        const saved = await inner.loadIntent(
          answerKey(h.bindings.a, linkDigest(TEST_ORIGIN, new URL(address.href).pathname), 3),
        );
        expect(saved?.run).toBeUndefined();
        // Not saved, so not known: a read says so and sends nothing; the identical start resolves it
        // by the same commitment, getting the same run back, and saves it.
        expect((await failure(engine(inner, address).read(address.href))).code).toBe('OUTCOME_UNKNOWN');
        expect(address.starts).toBe(1);
        expect(asStart(await engine(inner, address).answer(startArgs(address))).exchange).toBe('pending');
        expect(asRun(await engine(inner, address).read(address.href)).state).toBe('pending');
        expect(address.starts).toBe(2);
        expect(address.runs.size).toBe(1);
        const after = await inner.loadIntent(
          answerKey(h.bindings.a, linkDigest(TEST_ORIGIN, new URL(address.href).pathname), 3),
        );
        expect(after?.run?.invocationId).toBe([...address.runs.values()][0]!.id);
      }),
    );

    it(
      'an accepted start whose saved run is gone: a read sends nothing and says only the identical start finds the run; the identical start recovers the one run; later reads send nothing',
      withHarness(async (h) => {
        const address = new FakeAgentAddress();
        const store = await h.open(h.bindings.a);
        await engine(store, address).read(address.href);
        expect(asStart(await engine(store, address).answer(startArgs(address))).outcome).toBe('accepted');
        expect(address.starts).toBe(1);
        // The saved start keeps its acceptance and loses its run and continuation.
        const key = answerKey(h.bindings.a, linkDigest(TEST_ORIGIN, new URL(address.href).pathname), 3);
        const saved = await store.loadIntent(key);
        expect(saved?.state).toBe('accepted');
        expect(saved?.run).toBeDefined();
        const lost = { ...saved! };
        delete lost.run;
        delete lost.privateLink;
        lost.updatedAt = new Date(Date.parse(saved!.updatedAt) + 1).toISOString();
        await store.updateIntent(lost, saved!.updatedAt);
        expect((await store.loadIntent(key))?.run).toBeUndefined();
        // A read sends nothing.
        const read = await failure(engine(store, address).read(address.href));
        expect([read.code, read.message, read.retryable]).toEqual([
          'OUTCOME_UNKNOWN',
          CONNECTED_MESSAGES.runLost,
          false,
        ]);
        expect(address.starts, 'a read sends nothing').toBe(1);
        // Nor does any call but the identical start: another action, another revision, or the
        // original start with changed data. Each is refused and sends nothing.
        for (const [label, args] of [
          ['another action', { ...startArgs(address), action: 'other' }],
          ['another revision', startArgs(address, { revision: address.revision + 1 })],
          ['changed data', startArgs(address, { data: { changed: true } })],
        ] as const) {
          const refused = await failure(engine(store, address).answer(args));
          expect(refused.code, label).not.toBe(undefined);
          expect(address.starts, `${label} sends nothing`).toBe(1);
        }
        expect(
          (await failure(engine(store, address).answer({ ...startArgs(address), action: 'other' }))).message,
          'another action is told only the identical start finds the run',
        ).toBe(CONNECTED_MESSAGES.runLost);
        // The identical start recovers the one run.
        expect(asStart(await engine(store, address).answer(startArgs(address))).outcome).toBe('accepted');
        expect(address.starts, 'the identical start, once').toBe(2);
        expect(address.runs.size, 'one run').toBe(1);
        expect((await store.loadIntent(key))?.run?.invocationId).toBe([...address.runs.values()][0]!.id);
        // Later reads send nothing.
        expect(asRun(await engine(store, address).read(address.href)).state).toBe('pending');
        expect(asRun(await engine(store, address).read(address.href)).state).toBe('pending');
        expect(address.starts, 'nothing more sent').toBe(2);
      }),
    );

    it(
      'a reply that is no start’s (no run, or a link beside it) is not acceptance: unknown, then resolved by the identical call',
      withHarness(async (h) => {
        for (const reply of ['no_run', 'with_link'] as const) {
          const address = new FakeAgentAddress();
          const store = await h.open(h.bindings.a);
          await engine(store, address).read(address.href);
          address.nextStart = reply;
          expect((await failure(engine(store, address).answer(startArgs(address)))).code).toBe(
            'OUTCOME_UNKNOWN',
          );
          expect(asStart(await engine(store, address).answer(startArgs(address))).outcome).toBe('accepted');
          expect(address.runs.size).toBe(1);
        }
      }),
    );

    it(
      'a refused start starts nothing and is never taken as a reason to start otherwise; a later read may start again; an unshared address is not found',
      withHarness(async (h) => {
        const address = new FakeAgentAddress();
        const store = await h.open(h.bindings.a);
        await engine(store, address).read(address.href);
        address.nextStart = { status: 403, code: 'ACTION_NOT_ALLOWED' };
        const refused = await failure(engine(store, address).answer(startArgs(address)));
        expect(refused.code).toBe('NOT_ANSWERABLE');
        expect(address.runs.size).toBe(0);
        expect(address.starts).toBe(1);
        // The same call again sends nothing: a refusal is answered from the record until a new read.
        expect((await failure(engine(store, address).answer(startArgs(address)))).code).toBe(
          'NOT_ANSWERABLE',
        );
        expect(address.starts).toBe(1);
        address.nextStart = { status: 429, code: 'RATE_LIMITED', retryAfterMs: 2000 };
        await engine(store, address).read(address.href);
        expect((await failure(engine(store, address).answer(startArgs(address)))).code).toBe('RATE_LIMITED');
        await engine(store, address).read(address.href);
        expect(asStart(await engine(store, address).answer(startArgs(address))).outcome).toBe('accepted');
        expect(address.runs.size).toBe(1);
        // Another address, unshared before its start: Sess's 404, nothing admitted.
        const gone = new FakeAgentAddress();
        await engine(store, gone).read(gone.href);
        gone.shared = false;
        expect((await failure(engine(store, gone).answer(startArgs(gone)))).code).toBe('NOT_FOUND');
        expect(gone.runs.size).toBe(0);
      }),
    );

    it(
      'a stale card: a start at another revision than the one read is refused before anything is sent; the card moved on is Sess’s 409',
      withHarness(async (h) => {
        const address = new FakeAgentAddress();
        const store = await h.open(h.bindings.a);
        await engine(store, address).read(address.href);
        expect((await failure(engine(store, address).answer(startArgs(address, { revision: 4 })))).code).toBe(
          'STALE_REVISION',
        );
        expect(address.starts).toBe(0);
        address.revision = 4;
        expect((await failure(engine(store, address).answer(startArgs(address, { revision: 3 })))).code).toBe(
          'STALE_REVISION',
        );
        expect(address.runs.size).toBe(0);
      }),
    );

    it(
      'its record purged: the start’s fact is kept, and no new read, restart or commitment starts the agent again',
      withHarness(async (h) => {
        const address = new FakeAgentAddress();
        const store = await h.open(h.bindings.a);
        await engine(store, address).read(address.href);
        await engine(store, address).answer(startArgs(address));
        const home = linkDigest(TEST_ORIGIN, new URL(address.href).pathname);
        await h.purgeIntent(h.bindings.a, answerKey(h.bindings.a, home, 3), home);
        const again = await h.open(h.bindings.a);
        const read = asRead(await engine(again, address).read(address.href));
        expect(read.start).toBe(CONNECTED_START_NOTE);
        const spent = await failure(engine(again, address).answer(startArgs(address)));
        expect([spent.code, spent.message, spent.retryable]).toEqual([
          'NOT_ANSWERABLE',
          CONNECTED_MESSAGES.startSpent,
          false,
        ]);
        expect(address.starts).toBe(1);
        expect(address.runs.size).toBe(1);
      }),
    );

    it(
      'another authority neither sees nor continues this one’s run, and a later generation has its own keys',
      withHarness(async (h) => {
        const address = new FakeAgentAddress();
        const a = await h.open(h.bindings.a);
        await engine(a, address).read(address.href);
        await engine(a, address).answer(startArgs(address));
        const child = address.ask();
        for (const binding of [h.bindings.b, h.bindings.aLater]) {
          const other = await h.open(binding);
          const read = asRead(await engine(other, address).read(address.href));
          expect(read.start, 'the card, never the other authority’s question').toBe(CONNECTED_START_NOTE);
          expect(read.revision).toBe(3);
          // An answer meant for the first authority's question is, here, an answer to the card at
          // another revision: refused before anything is sent.
          const refused = await failure(
            engine(other, address).answer({ link: address.href, revision: 1, action: 'approve', data: {} }),
          );
          expect(refused.code).toBe('STALE_REVISION');
        }
        expect(child.reads + child.events.length, 'the run’s Session never reached').toBe(0);
        expect(address.runReads, 'only the first authority’s start read its run').toBe(1);
        expect(address.starts).toBe(1);
        expect(address.runs.size).toBe(1);
      }),
    );

    it(
      'an SDK that cannot read a run: the address is read, its start refused before anything is sent',
      withHarness(async (h) => {
        const address = new FakeAgentAddress();
        const store = await h.open(h.bindings.a);
        const { exchange: _gone, ...older } = address.operations();
        const read = asRead(await engine(store, address, [], older).read(address.href));
        expect(read.start).toBe(CONNECTED_START_NOTE);
        const refused = await failure(engine(store, address, [], older).answer(startArgs(address)));
        expect([refused.code, refused.message]).toEqual(['NOT_CONFIGURED', ANSWER_MESSAGES.notConfigured]);
        expect(address.starts).toBe(0);
      }),
    );

    it(
      'a submission_id names an inbox submission only: at an agent’s address its read is refused, nothing kept or sent, and the start without it is unchanged; no record holds both',
      withHarness(async (h) => {
        const address = new FakeAgentAddress();
        const store = await h.open(h.bindings.a);
        const named = await failure(engine(store, address).read(address.href, undefined, 'weekly-2026-W50'));
        expect([named.code, named.message]).toEqual(['INVALID_ARGUMENTS', UNSIGNED_MESSAGES.submissionAgent]);
        // Never a retry without the ID (that call would start the agent), never "nothing was read"
        // (the address was read to tell its kind), and not retryable.
        expect(named.message).not.toMatch(/without it|call again|retry|nothing was read/i);
        expect(named.retryable).toBe(false);
        expect(address.reads).toBe(1);
        const home = linkDigest(TEST_ORIGIN, new URL(address.href).pathname);
        const occurrence = submissionOccurrence(h.bindings.a, 'weekly-2026-W50');
        const own = occurrenceDigest(home, occurrence);
        expect(await store.loadRead(own)).toBeUndefined();
        // A named answer finds no read of its own (the card's read without the ID is not its).
        await engine(store, address).read(address.href);
        const answered = await failure(
          engine(store, address).answer({ ...startArgs(address), submissionId: 'weekly-2026-W50' }),
        );
        expect(answered.code).toBe('INVALID_ARGUMENTS');
        expect(await store.loadIntent(answerKey(h.bindings.a, own, 3))).toBeUndefined();
        expect([address.starts, address.runs.size]).toEqual([0, 0]);
        // The start without it: one run, as before.
        expect(asStart(await engine(store, address).answer(startArgs(address))).outcome).toBe('accepted');
        expect(address.starts).toBe(1);
        // Neither store decodes a connected agent's start or Start card read that names an
        // occurrence: the two record kinds never mix.
        const start = await store.loadIntent(answerKey(h.bindings.a, home, 3));
        const read = await store.loadRead(home);
        expect(start?.agent).toBe(true);
        const key = answerKey(h.bindings.a, own, 3);
        expect(() =>
          decodeAnswerIntent({ ...start, key, linkDigest: own, inbox: home, occurrence }, key),
        ).toThrow();
        expect(() => decodeLinkRead({ ...read, linkDigest: own, inbox: home, occurrence }, own)).toThrow();
        // The same records without the occurrence decode (the refusal is the mix, not the shape).
        expect(decodeAnswerIntent(start, start!.key).agent).toBe(true);
        expect(decodeLinkRead(read, home).revision).toBe(3);
        // A read saved as a Start card is one only on a Start card's shape.
        expect(read?.agent).toBe(true);
        expect(() => decodeLinkRead({ ...read, actions: ['submit'] }, home)).toThrow();
        expect(() => decodeLinkRead({ ...read, agent: 'yes' }, home)).toThrow();
      }),
    );

    it(
      'an inbox whose question looks like a Start card (one start action, no fields, help.start) is an inbox: answered as one, with or without a submission_id, and no run',
      withHarness(async (h) => {
        const inbox = new FakePublicLink('address');
        inbox.card.interaction = {
          mode: 'interactive',
          title: 'Begin',
          source: { kind: 'sess_surface', components: [{ type: 'text', text: 'Ready?' }] },
          actions: [{ id: 'start', label: 'Start', intent: 'submit' }],
        };
        inbox.card.responseSchema = { type: 'object', properties: {}, additionalProperties: false };
        const store = await h.open(h.bindings.a);
        const args = (submissionId?: string) => ({
          link: inbox.href,
          revision: 1,
          action: 'start',
          data: {},
          ...(submissionId !== undefined ? { submissionId } : {}),
        });
        // Unnamed: its read is an inbox's (the public note, never the agent's), and its answer is sent.
        const unnamed = asRead(await engine(store, inbox).read(inbox.href));
        expect(unnamed).toMatchObject({ state: 'active', revision: 1, start: PUBLIC_LINK_NOTE });
        expect(asAnswer(await engine(store, inbox).answer(args())).outcome).toBe('accepted');
        // Named: the same, its submission_id accepted (never refused as at an agent's address).
        const named = asRead(await engine(store, inbox).read(inbox.href, undefined, 'weekly-2026-W50'));
        expect(named).toMatchObject({ state: 'active', revision: 1, start: PUBLIC_LINK_NOTE });
        const answered = asAnswer(await engine(store, inbox).answer(args('weekly-2026-W50')));
        expect(answered.outcome).toBe('accepted');
        expect(inbox.children.size).toBe(2);
        // No record says agent: neither read nor start.
        const home = linkDigest(TEST_ORIGIN, new URL(inbox.href).pathname);
        expect((await store.loadRead(home))?.agent).toBeUndefined();
        expect((await store.loadIntent(answerKey(h.bindings.a, home, 1)))?.agent).toBeUndefined();
      }),
    );

    it(
      'version skew: an agent’s address read without address_kind is never a Start card: refused, only that kept, nothing started',
      withHarness(async (h) => {
        const address = new FakeAgentAddress();
        address.unsaid = true;
        const store = await h.open(h.bindings.a);
        const read = await failure(engine(store, address).read(address.href));
        expect([read.code, read.message]).toEqual(['SESS_PROTOCOL_ERROR', PROPOSED_MESSAGES.readProtocol]);
        const home = linkDigest(TEST_ORIGIN, new URL(address.href).pathname);
        expect(onlyRefused(await store.loadRead(home), true)).toBe(true);
        // An answer finds no read to make a start on: nothing is sent.
        await failure(engine(store, address).answer(startArgs(address)));
        expect([address.starts, address.runs.size]).toEqual([0, 0]);
        expect(address.asked.filter((a) => a.op === 'send')).toEqual([]);
      }),
    );

    it(
      'the run’s final result and its finished link’s are two things: a read at the address shows the link’s alone, and the identical start the run’s alone; neither fills in for the other',
      withHarness(async (h) => {
        const address = new FakeAgentAddress();
        const store = await h.open(h.bindings.a);
        await engine(store, address).read(address.href);
        await engine(store, address).answer(startArgs(address));
        const child = address.ask();
        address.report(FINAL_RESULT);
        child.state = 'completed';
        const card = { title: 'Plan sent' };
        for (const [said, expected] of [
          [
            { status: 'given' as const, signed: false as const, trusted: false as const, result: card },
            { status: 'given', signed: false, trusted: false, result: card, note: AGENT_RESULT_NOTES.given },
          ],
          [{ status: 'none' as const }, { status: 'none', note: AGENT_RESULT_NOTES.none }],
        ] as const) {
          child.agentResult = said;
          const read = asRead(await engine(store, address).read(address.href));
          expect(read.agent_result).toEqual(expected);
          expect(JSON.stringify(read)).not.toContain(FINAL_RESULT.title);
          const start = asStart(await engine(store, address).answer(startArgs(address)));
          expect(start.result).toEqual(FINAL_RESULT);
          expect(start).not.toHaveProperty('agent_result');
          expect(JSON.stringify(start)).not.toContain(card.title);
          hidden(address, read, start);
        }
        expect(address.starts).toBe(1);
      }),
    );

    it(
      'a read whose kind and classification disagree is not acted on: only its refusal kept, nothing started',
      withHarness(async (h) => {
        const address = new FakeAgentAddress();
        const store = await h.open(h.bindings.a);
        const base = address.operations();
        const home = linkDigest(TEST_ORIGIN, new URL(address.href).pathname);
        const variants: ((v: Awaited<ReturnType<LinkOperations['read']>>) => object)[] = [
          // Sess says agent, the SDK does not classify it (an SDK without isStartCard).
          ({ startCard: _s, ...v }) => v,
          // A classification without Sess's statement.
          ({ addressKind: _k, ...v }) => v,
          // Sess says agent on a read that is no Start card.
          (v) => ({ ...v, responseSchema: { type: 'object', properties: { note: { type: 'string' } } } }),
          // A kind this version does not know.
          (v) => ({ ...v, addressKind: 'inbox' }),
        ];
        for (const change of variants) {
          const ops: LinkOperations = {
            ...base,
            read: async (link, signal) => change(await base.read(link, signal)) as never,
          };
          const e = await failure(engine(store, address, [], ops).read(address.href, undefined, 'weekly-1'));
          expect(e.code).toBe('SESS_PROTOCOL_ERROR');
          const plain = await failure(engine(store, address, [], ops).read(address.href));
          expect(plain.code).toBe('SESS_PROTOCOL_ERROR');
        }
        expect(onlyRefused(await store.loadRead(home), true)).toBe(true);
        expect([address.starts, address.runs.size]).toEqual([0, 0]);
      }),
    );

    // sess_read_link (sess-mcp-tools/13): the reader is built from the link client's reads alone.
    // Handed the whole client here, it still asks nothing but reads, in each state an address's
    // start can be in: no record, a saved start with its run, an accepted start that lost its run,
    // and an outcome not known. Only sess_answer's identical start ever sends again.
    const reader = (store: AnswerStore, address: FakeAgentAddress) =>
      linkReader({
        store,
        links: address.operations(),
        apiOrigin: API_ORIGIN,
        allowInsecureLocalhost: false,
        diagnostics: () => {},
      });
    const writesAsked = (address: FakeAgentAddress) => address.asked.filter((a) => a.op !== 'read');

    it(
      'sess_read_link sends nothing at a connected agent’s address: no record, a saved start with its run, a lost run, an unknown outcome',
      withHarness(async (h) => {
        const key = (address: FakeAgentAddress) =>
          answerKey(h.bindings.a, linkDigest(TEST_ORIGIN, new URL(address.href).pathname), 3);
        // No record: the card, read and recorded; nothing sent.
        const fresh = new FakeAgentAddress();
        const store = await h.open(h.bindings.a);
        const card = asRead(await reader(store, fresh).read(fresh.href));
        expect([card.state, card.start]).toEqual(['active', CONNECTED_START_NOTE]);
        expect(writesAsked(fresh)).toEqual([]);
        expect(await store.loadIntent(key(fresh))).toBeUndefined();

        // A saved start with its run: the run's state, then its question once the agent asks.
        const saved = new FakeAgentAddress();
        await engine(store, saved).read(saved.href);
        expect(asStart(await engine(store, saved).answer(startArgs(saved))).outcome).toBe('accepted');
        const sent = writesAsked(saved).length;
        expect(asRun(await reader(store, saved).read(saved.href)).state).toBe('pending');
        saved.ask();
        expect(asRead(await reader(store, saved).read(saved.href)).state).toBe('active');
        expect(writesAsked(saved)).toHaveLength(sent);
        expect(saved.starts).toBe(1);

        // An accepted start that lost its run: recovery is named, never done by a read.
        const lost = new FakeAgentAddress();
        await engine(store, lost).read(lost.href);
        asStart(await engine(store, lost).answer(startArgs(lost)));
        const was = (await store.loadIntent(key(lost)))!;
        const gone = { ...was };
        delete gone.run;
        delete gone.privateLink;
        gone.updatedAt = new Date(Date.parse(was.updatedAt) + 1).toISOString();
        await store.updateIntent(gone, was.updatedAt);
        for (let i = 0; i < 2; i++) {
          const e = await failure(reader(store, lost).read(lost.href));
          expect([e.code, e.message, e.retryable]).toEqual([
            'OUTCOME_UNKNOWN',
            CONNECTED_MESSAGES.runLost,
            false,
          ]);
        }
        expect(lost.starts, 'a reader never resends the start').toBe(1);
        expect((await store.loadIntent(key(lost)))?.run).toBeUndefined();

        // An unknown outcome (the start applied, its reply lost): named for sess_answer, not resent.
        const unknown = new FakeAgentAddress();
        await engine(store, unknown).read(unknown.href);
        unknown.nextStart = 'drop_ack';
        await failure(engine(store, unknown).answer(startArgs(unknown)));
        for (let i = 0; i < 2; i++) {
          const e = await failure(reader(store, unknown).read(unknown.href));
          expect([e.code, e.message]).toEqual(['OUTCOME_UNKNOWN', READ_LINK_MESSAGES.startUnknown]);
        }
        expect(unknown.starts).toBe(1);
        // The identical start on sess_answer is still the one way to resolve it.
        expect(asStart(await engine(store, unknown).answer(startArgs(unknown))).outcome).toBe('accepted');
        expect([unknown.starts, unknown.runs.size]).toEqual([2, 1]);
      }),
    );

    it(
      'sess_read_link at a public Ask whose answer is not known: named for sess_answer, nothing resent, no Keep asked',
      withHarness(async (h) => {
        const link = new FakePublicLink('ask');
        const store = await h.open(h.bindings.a);
        const first = asRead(await engine(store, link).read(link.href));
        link.nextStart = 'drop_ack';
        await failure(
          engine(store, link).answer({
            link: link.href,
            revision: first.revision,
            action: 'approve',
            data: { note: 'ok' },
          }),
        );
        const sends = link.starts;
        const keeps = link.keeps;
        const read = linkReader({
          store,
          links: link.operations(),
          apiOrigin: API_ORIGIN,
          allowInsecureLocalhost: false,
          diagnostics: () => {},
        });
        const e = await failure(read.read(link.href));
        expect([e.code, e.message, e.retryable]).toEqual([
          'OUTCOME_UNKNOWN',
          READ_LINK_MESSAGES.unknown,
          false,
        ]);
        expect([link.starts, link.keeps]).toEqual([sends, keeps]);
      }),
    );
  });
}
