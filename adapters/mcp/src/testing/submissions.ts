// sess_answer's named inbox submissions (`submission_id`), run against any answer store: the local
// profile store and the hosted-style store here, Sess's hosted store with the same function
// (answerScenarios runs these too). An ID names one occurrence the operator authorized; the
// connector binds each through its read, answer, continuation, Keep and retry, and never infers a
// new one from a timeout, a changed answer, elapsed time, a restart or a lost reply.
// Exported as @sess.si/mcp/testing, at this package's version; no runtime entry imports it.
import { LinkAnswering, type LinkAnswerResult, type LinkOperations, type LinkReadResult } from '../answer.js';
import type { JsonObject } from '../validate.js';
import { UNSIGNED_MESSAGES } from '../answer-words.js';
import {
  answerKey,
  linkDigest,
  occurrenceDigest,
  submissionOccurrence,
  type AnswerStore,
} from '../answer-store.js';
import { AdapterError } from '../errors.js';
import type { Binding } from '../store.js';
import { API_ORIGIN, FakeLink, FakePublicLink, TEST_ORIGIN, checkFile } from './fakes.js';
import type { TestApi } from './contract.js';
import type { AnswerHarness } from './scenarios.js';

/**
 * sess_answer at an inbox address (every scenario here): a read's result is a read, an answer's an
 * answer. A connected agent's address, whose results are a start and its run's, has its own
 * scenarios (connected.ts).
 */
interface Answering {
  read(raw: string, signal?: AbortSignal, submissionId?: string): Promise<LinkReadResult>;
  answer(
    args: { link: string; revision: number; action: string; data: JsonObject; submissionId?: string },
    signal?: AbortSignal,
  ): Promise<LinkAnswerResult>;
}

function engine(store: AnswerStore, link: { operations(): LinkOperations }, waitMs = 2_000): Answering {
  const answering = new LinkAnswering({
    store,
    links: link.operations(),
    apiOrigin: API_ORIGIN,
    allowInsecureLocalhost: false,
    diagnostics: () => {},
    waitMs,
  });
  return {
    read: async (raw, signal, submissionId) => {
      const result = await answering.read(raw, signal, submissionId);
      if (!('link' in result)) throw new Error('expected a read');
      return result;
    },
    answer: async (args, signal) => {
      const result = await answering.answer(args, signal);
      if (!('answer' in result)) throw new Error('expected an answer');
      return result;
    },
  };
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

/** An inbox address's answer, at `at` (the card's own spelling unless given), named by `id`. */
const named = (
  card: FakePublicLink,
  id: string | undefined,
  data: Record<string, unknown> = { note: 'weekly' },
  at = card.href,
) => ({
  link: at,
  revision: 1,
  action: 'approve',
  data: data as never,
  ...(id === undefined ? {} : { submissionId: id }),
});

/** The key of `id`'s start at `card` for `binding` (the card read at its own held spelling). */
export function submissionKey(binding: Binding, card: FakePublicLink, id: string): string {
  const home = linkDigest(TEST_ORIGIN, new URL(card.href).pathname);
  return answerKey(binding, occurrenceDigest(home, submissionOccurrence(binding, id)), 1);
}

/** The file an accepted result carries or names (hosted: its content; local: its path). */
const fileOf = (result: LinkAnswerResult) =>
  result.answer.file.status === 'returned'
    ? result.answer.file.content
    : result.answer.file.status === 'saved'
      ? result.answer.file.path
      : undefined;

export function submissionScenarios(
  label: string,
  makeHarness: () => Promise<AnswerHarness & { cleanup(): void }>,
  { describe, it, expect }: TestApi,
): void {
  describe(`sess_answer named submissions: ${label}`, () => {
    const withHarness = (fn: (h: AnswerHarness) => Promise<void>) => async () => {
      const h = await makeHarness();
      try {
        await fn(h);
      } finally {
        h.cleanup();
      }
    };
    const A = 'weekly-2026-W50';
    const B = 'weekly-2026-W51';

    it(
      'A, then B with identical data, then a delayed retry of A after a restart: two acceptances with separate matching receipts, never a third',
      withHarness(async (h) => {
        const card = new FakePublicLink('address');
        const store = await h.open(h.bindings.a);
        await engine(store, card).read(card.href, undefined, A);
        const a = await engine(store, card).answer(named(card, A));
        expect(a.answer.outcome).toBe('accepted');
        await engine(store, card).read(card.href, undefined, B);
        const b = await engine(store, card).answer(named(card, B));
        expect(b.answer.outcome).toBe('accepted');
        expect([card.starts, card.children.size]).toEqual([2, 2]);
        expect(b.answer.client_event_id).not.toBe(a.answer.client_event_id);
        expect(fileOf(b)).not.toBe(fileOf(a));
        // Each file is its own submission's: it matches its own commitment and no other.
        if (!h.savesFiles) {
          const request = { revision: 1, action_id: 'approve', data: { note: 'weekly' } };
          const question = card.card.question();
          for (const [mine, other] of [
            [a, b],
            [b, a],
          ] as const) {
            const text = fileOf(mine)!;
            expect(
              checkFile(text, {
                questionDigest: question,
                clientEventId: mine.answer.client_event_id,
                request,
              }),
            ).toHaveProperty('receipt');
            expect(
              checkFile(text, {
                questionDigest: question,
                clientEventId: other.answer.client_event_id,
                request,
              }),
            ).toEqual({ why: 'other_answer' });
          }
        }
        // Later, after a restart: the identical call for A recovers A.
        const restarted = await h.open(h.bindings.a);
        const asked = card.asked.filter((x) => x.at === 'public' && x.op === 'send').length;
        const again = await engine(restarted, card).answer(named(card, A));
        expect(again.answer.client_event_id).toBe(a.answer.client_event_id);
        expect(fileOf(again)).toBe(fileOf(a));
        expect(card.asked.filter((x) => x.at === 'public' && x.op === 'send').length).toBe(asked);
        expect([card.starts, card.children.size]).toEqual([2, 2]);
        // The ID itself is kept nowhere.
        const dump = await h.dump();
        for (const id of [A, B]) expect(dump).not.toContain(id);
      }),
    );

    it(
      'the same ID with a changed answer conflicts and sends nothing; a new read under the same ID admits nothing new',
      withHarness(async (h) => {
        const card = new FakePublicLink('address');
        const store = await h.open(h.bindings.a);
        await engine(store, card).read(card.href, undefined, A);
        await engine(store, card).answer(named(card, A));
        const conflict = await failure(engine(store, card).answer(named(card, A, { note: 'changed' })));
        expect(conflict.code).toBe('ANSWER_CONFLICT');
        // A read under A reads A's own exchange, never the card again.
        const reads = card.reads;
        expect((await engine(store, card).read(card.href, undefined, A)).link.start).toBeUndefined();
        expect(card.reads).toBe(reads);
        expect([card.starts, card.children.size]).toEqual([1, 1]);
      }),
    );

    it(
      'concurrent calls with one ID make one start; two IDs at once make two',
      withHarness(async (h) => {
        const card = new FakePublicLink('address');
        const store = await h.open(h.bindings.a);
        await engine(store, card).read(card.href, undefined, A);
        const both = await Promise.allSettled([
          engine(store, card).answer(named(card, A)),
          engine(await h.open(h.bindings.a), card).answer(named(card, A)),
        ]);
        const ids = both.flatMap((r) => (r.status === 'fulfilled' ? [r.value.answer.client_event_id] : []));
        expect(ids.length).toBeGreaterThanOrEqual(1);
        expect(new Set(ids).size).toBe(1);
        for (const r of both)
          if (r.status === 'rejected') expect((r.reason as AdapterError).code).toBe('OUTCOME_UNKNOWN');
        expect(card.children.size).toBe(1);
        // Two named submissions read and answered at once: each its own.
        const C = 'weekly-2026-W52';
        const D = 'weekly-2026-W53';
        await Promise.all([C, D].map((id) => engine(store, card).read(card.href, undefined, id)));
        const [c, d] = await Promise.all([C, D].map((id) => engine(store, card).answer(named(card, id))));
        expect(c!.answer.client_event_id).not.toBe(d!.answer.client_event_id);
        expect(card.children.size).toBe(3);
      }),
    );

    it(
      'every spelling of the address reaches the same submission: an alias finds it, recovers it and never starts it twice',
      withHarness(async (h) => {
        const card = new FakePublicLink('address');
        const caseHyphen = card.href.replace('/a/chem-', '/a/CHEM');
        const api = card.href.replace(TEST_ORIGIN, API_ORIGIN);
        const ops = card.operations();
        const to = (at: string) => ([caseHyphen, api].includes(at) ? card.href : at);
        const sess = {
          operations: (): LinkOperations => ({
            ...ops,
            read: (at, signal) => ops.read(to(at), signal),
            send: (at, r, s, signal) => ops.send(to(at), r, s, signal),
            keep: (at, s, signal) => ops.keep(to(at), s, signal),
          }),
        };
        const store = await h.open(h.bindings.a);
        await engine(store, sess).read(caseHyphen, undefined, A);
        const a = await engine(store, sess).answer(named(card, A, undefined, caseHyphen));
        // B read by the API spelling and answered by the held one (a start is answered on the
        // apex, where its exchange is): its own.
        await engine(store, sess).read(api, undefined, B);
        const b = await engine(store, sess).answer(named(card, B));
        expect(b.answer.client_event_id).not.toBe(a.answer.client_event_id);
        expect(card.children.size).toBe(2);
        // A by the card's own spelling, after a restart: A, recovered (its file through its exchange).
        const again = await engine(await h.open(h.bindings.a), sess).answer(
          named(card, A, undefined, caseHyphen),
        );
        expect(again.answer.client_event_id).toBe(a.answer.client_event_id);
        expect(card.starts).toBe(2);
        // A read of A by the held spelling reads A's exchange, not the card.
        const publicReads = card.reads;
        expect((await engine(store, sess).read(card.href, undefined, A)).link.start).toBeUndefined();
        expect(card.reads).toBe(publicReads);
        expect(card.children.size).toBe(2);
      }),
    );

    it(
      'a call without an ID never starts a submission where named ones were made: no retry of named work becomes a new one',
      withHarness(async (h) => {
        const card = new FakePublicLink('address');
        const store = await h.open(h.bindings.a);
        await engine(store, card).read(card.href, undefined, A);
        await engine(store, card).answer(named(card, A));
        // No unnamed read: nothing to answer with.
        expect((await failure(engine(store, card).answer(named(card, undefined)))).code).toBe(
          'INVALID_ARGUMENTS',
        );
        // An unnamed read is served (the card), and the unnamed answer is refused, not retryable.
        expect((await engine(store, card).read(card.href)).link.state).toBe('active');
        const refused = await failure(engine(store, card).answer(named(card, undefined)));
        expect([refused.code, refused.retryable]).toEqual(['NOT_ANSWERABLE', false]);
        expect([card.starts, card.children.size]).toEqual([1, 1]);
        // Also after a restart.
        const restarted = await h.open(h.bindings.a);
        await engine(restarted, card).read(card.href);
        expect((await failure(engine(restarted, card).answer(named(card, undefined)))).code).toBe(
          'NOT_ANSWERABLE',
        );
        expect(card.children.size).toBe(1);
      }),
    );

    it(
      'an earlier unnamed start is kept and recovered: a named submission after it is its own, and the unnamed retry recovers the original',
      withHarness(async (h) => {
        const card = new FakePublicLink('address');
        const store = await h.open(h.bindings.a);
        await engine(store, card).read(card.href);
        const legacy = await engine(store, card).answer(named(card, undefined));
        await engine(store, card).read(card.href, undefined, B);
        const b = await engine(store, card).answer(named(card, B));
        expect(b.answer.client_event_id).not.toBe(legacy.answer.client_event_id);
        expect(card.children.size).toBe(2);
        const again = await engine(await h.open(h.bindings.a), card).answer(named(card, undefined));
        expect(again.answer.client_event_id).toBe(legacy.answer.client_event_id);
        expect([card.starts, card.children.size]).toEqual([2, 2]);
      }),
    );

    it(
      'an unfinished unnamed start is reconciled before a named one is sent',
      withHarness(async (h) => {
        const card = new FakePublicLink('address');
        const store = await h.open(h.bindings.a);
        await engine(store, card).read(card.href);
        card.nextStart = 'drop_ack';
        expect((await failure(engine(store, card).answer(named(card, undefined)))).code).toBe(
          'OUTCOME_UNKNOWN',
        );
        // B's read is the card (B has no start of its own).
        expect((await engine(store, card).read(card.href, undefined, B)).link.start).toBeDefined();
        const starts = card.starts;
        const held = await failure(engine(store, card).answer(named(card, B)));
        expect([held.code, held.retryable, held.message]).toEqual([
          'OUTCOME_UNKNOWN',
          false,
          UNSIGNED_MESSAGES.unnamedUnfinished,
        ]);
        expect(card.starts).toBe(starts);
        // The identical unnamed call resolves the original; then B goes.
        expect((await engine(store, card).answer(named(card, undefined))).answer.outcome).toBe('accepted');
        expect(card.children.size).toBe(1);
        expect((await engine(store, card).answer(named(card, B))).answer.outcome).toBe('accepted');
        expect(card.children.size).toBe(2);
      }),
    );

    it(
      'a lost reply under an ID is resolved by the identical call after a restart, with the original commitment',
      withHarness(async (h) => {
        const card = new FakePublicLink('address');
        const store = await h.open(h.bindings.a);
        await engine(store, card).read(card.href, undefined, A);
        card.nextStart = 'drop_ack';
        const lost = await failure(engine(store, card).answer(named(card, A)));
        expect(lost.code).toBe('OUTCOME_UNKNOWN');
        const commitment = [...card.children.keys()][0];
        const resolved = await engine(await h.open(h.bindings.a), card).answer(named(card, A));
        expect(resolved.answer.client_event_id).toBe(commitment);
        expect(card.children.size).toBe(1);
        // A changed answer under A is still a conflict, never a second start.
        expect((await failure(engine(store, card).answer(named(card, A, { note: 'other' })))).code).toBe(
          'ANSWER_CONFLICT',
        );
        expect(card.children.size).toBe(1);
      }),
    );

    for (const outcome of ['accepted', 'lost reply'] as const)
      it(
        `${outcome}: after the purge of A's record, a restart and a fresh read under A, A starts nothing again, with the same or a changed answer`,
        withHarness(async (h) => {
          const card = new FakePublicLink('address');
          const store = await h.open(h.bindings.a);
          await engine(store, card).read(card.href, undefined, A);
          if (outcome === 'lost reply') card.nextStart = 'drop_ack';
          await engine(store, card)
            .answer(named(card, A))
            .catch(() => undefined);
          await h.purgeIntent(h.bindings.a, submissionKey(h.bindings.a, card, A));
          const restarted = await h.open(h.bindings.a);
          expect((await engine(restarted, card).read(card.href, undefined, A)).link.state).toBe('active');
          for (const data of [{ note: 'weekly' }, { note: 'changed' }]) {
            const refused = await failure(engine(restarted, card).answer(named(card, A, data)));
            expect([refused.code, refused.retryable, refused.message]).toEqual([
              'NOT_ANSWERABLE',
              false,
              UNSIGNED_MESSAGES.submissionSpent,
            ]);
          }
          expect(card.children.size).toBe(1);
          // B, authorized deliberately, is still a new submission.
          await engine(restarted, card).read(card.href, undefined, B);
          expect((await engine(restarted, card).answer(named(card, B))).answer.outcome).toBe('accepted');
          expect(card.children.size).toBe(2);
        }),
      );

    it(
      'a refusal Sess proved before acceptance gives the ID back for a deliberate new read',
      withHarness(async (h) => {
        const card = new FakePublicLink('address');
        const store = await h.open(h.bindings.a);
        await engine(store, card).read(card.href, undefined, A);
        card.nextStart = { status: 429, code: 'RATE_LIMITED', retryAfterMs: 1000 };
        expect((await failure(engine(store, card).answer(named(card, A)))).code).toBe('RATE_LIMITED');
        expect(card.children.size).toBe(0);
        await engine(store, card).read(card.href, undefined, A);
        expect((await engine(store, card).answer(named(card, A))).answer.outcome).toBe('accepted');
        expect(card.children.size).toBe(1);
      }),
    );

    it(
      'reads are bound to their submission: A reads its own exchange, a new ID reads the card, and no call is sent to the latest submission',
      withHarness(async (h) => {
        const card = new FakePublicLink('address');
        const store = await h.open(h.bindings.a);
        for (const id of [A, B]) {
          await engine(store, card).read(card.href, undefined, id);
          await engine(store, card).answer(named(card, id));
        }
        const before = card.asked.length;
        const readA = await engine(store, card).read(card.href, undefined, A);
        expect(readA.link.start).toBeUndefined();
        expect(card.asked.slice(before)).toEqual([{ at: 'private', op: 'read' }]);
        // The private read went to A's exchange, not B's (the latest).
        const [childA, childB] = [...card.children.values()];
        expect(childA!.reads).toBe(1);
        expect(childB!.reads).toBe(0);
        const fresh = await engine(store, card).read(card.href, undefined, 'weekly-2026-W52');
        expect(fresh.link.start).toBeDefined();
      }),
    );

    it(
      'another authority or a later generation shares no submission: nothing is found and nothing is sent',
      withHarness(async (h) => {
        const card = new FakePublicLink('address');
        await engine(await h.open(h.bindings.a), card).read(card.href, undefined, A);
        await engine(await h.open(h.bindings.a), card).answer(named(card, A));
        for (const other of [h.bindings.aLater, h.bindings.b]) {
          const view = await h.open(other);
          expect((await failure(engine(view, card).answer(named(card, A)))).code).toBe('INVALID_ARGUMENTS');
          expect(await view.loadIntent(submissionKey(other, card, A))).toBeUndefined();
        }
        expect(card.children.size).toBe(1);
      }),
    );

    it(
      'an ID is refused before any request on a private link or an Ask’s link',
      withHarness(async (h) => {
        const store = await h.open(h.bindings.a);
        const privateLink = new FakeLink();
        const ask = new FakePublicLink('ask');
        for (const link of [privateLink, ask]) {
          const read = await failure(engine(store, link).read(link.href, undefined, A));
          expect([read.code, read.message]).toEqual([
            'INVALID_ARGUMENTS',
            UNSIGNED_MESSAGES.submissionNotHere,
          ]);
          const answered = await failure(
            engine(store, link).answer({
              link: link.href,
              revision: 1,
              action: 'approve',
              data: { note: 'x' },
              submissionId: A,
            }),
          );
          expect(answered.code).toBe('INVALID_ARGUMENTS');
        }
        expect(privateLink.reads).toBe(0);
        expect(ask.asked).toHaveLength(0);
      }),
    );
  });
}
