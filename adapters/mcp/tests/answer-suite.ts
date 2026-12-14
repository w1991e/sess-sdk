// sess_answer's scenarios (the design's §3a and §5a lists), run against any answer store: the
// local profile store and the hosted-style memory store here; the Sess runtime's hosted store with
// the same function. Each scenario says what it shows.
import { describe, expect, it } from 'vitest';
import { LinkAnswering, rememberOwnLink, type LinkAnswerResult } from '../src/answer.js';
import { MAX_UNRESOLVED_ANSWERS, type AnswerStore } from '../src/answer-store.js';
import { AdapterError, type DiagnosticEvent } from '../src/errors.js';
import type { Binding } from '../src/store.js';
import { API_ORIGIN, Crash, FakeLink, faultyStore, signedFile } from './answer-fakes.js';
import { intentFor } from './answer-store-contract.js';

export interface AnswerHarness {
  /** Opens a view for `binding` as a new process would (a restart is another call). */
  open(binding: Binding): Promise<AnswerStore>;
  /** Opens a view of an empty store that keeps at most `maxOwnLinks` marks of own links. */
  openCapped(binding: Binding, maxOwnLinks: number): Promise<AnswerStore>;
  /** Two authorities of the store's kind, and a later generation of the first. */
  bindings: { a: Binding; b: Binding; aLater: Binding };
  /** True for the local store, which saves files. */
  savesFiles: boolean;
  /** Everything the store holds, as text (to show the link and the secret are not where they must not be). */
  dump(): Promise<string>;
}

type Diag = { event: DiagnosticEvent; fields: Record<string, unknown> };

function engine(
  store: AnswerStore,
  link: FakeLink,
  diags: Diag[] = [],
  waitMs = 2_000,
  now?: () => Date,
): LinkAnswering {
  return new LinkAnswering({
    store,
    links: link.operations(),
    apiOrigin: API_ORIGIN,
    allowInsecureLocalhost: false,
    diagnostics: (event, fields = {}) => diags.push({ event, fields }),
    waitMs,
    ...(now ? { now } : {}),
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

const answerArgs = (link: FakeLink, data: Record<string, unknown> = { note: 'ok' }, action = 'approve') => ({
  link: link.href,
  revision: link.revision,
  action,
  data: data as never,
});

async function code(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof AdapterError) return error.code;
    throw error;
  }
  return 'none';
}

function expectAccepted(
  result: LinkAnswerResult,
  savesFiles: boolean,
  file: 'kept' | 'pending' = 'kept',
): void {
  expect(result.answer.outcome).toBe('accepted');
  if (file === 'pending') {
    expect(result.answer.file).toEqual({ status: 'pending' });
    expect(result.answer.file_saved).toBe(false);
    expect(result.answer.file_returned).toBe(false);
    return;
  }
  expect(result.answer.file_verified).toBe(true);
  expect(result.answer.file.status).toBe(savesFiles ? 'saved' : 'returned');
  expect(result.answer.file_saved).toBe(savesFiles);
  expect(result.answer.file_returned).toBe(!savesFiles);
}

export function answerScenarios(
  label: string,
  makeHarness: () => Promise<AnswerHarness & { cleanup(): void }>,
): void {
  describe(`sess_answer scenarios: ${label}`, () => {
    const withHarness = (fn: (h: AnswerHarness) => Promise<void>) => async () => {
      const h = await makeHarness();
      try {
        await fn(h);
      } finally {
        h.cleanup();
      }
    };

    it(
      'reads without sending or saving an intent, then answers once with the file kept',
      withHarness(async (h) => {
        const link = new FakeLink();
        const store = await h.open(h.bindings.a);
        const read = await engine(store, link).read(link.href);
        expect(read.link.state).toBe('active');
        expect(read.link.revision).toBe(1);
        expect(read.link.actions.map((a) => a.id)).toEqual(['approve', 'reject']);
        expect(read.link.help).toEqual({ what: 'A question for you.' }); // an unknown member is ignored
        expect(read.link.reminder).toBeDefined(); // an approval: rule 3 is repeated
        expect(link.sends).toBe(0);
        const result = await engine(store, link).answer(answerArgs(link));
        expectAccepted(result, h.savesFiles);
        expect(result.answer.acknowledged).toBe(true);
        expect(link.events).toHaveLength(1);
        expect(result.answer.client_event_id).toBe(link.events[0]!.commitment);
      }),
    );

    it(
      'a 429 on the first send is no decision: a blind retry sends nothing; a later read, with or without the delay, answers',
      withHarness(async (h) => {
        for (const delayMs of [0, 5_000]) {
          let t = Date.parse('2026-12-14T12:00:00.000Z');
          const clock = () => new Date(t); // fixed: a read in the same millisecond is still later
          const link = new FakeLink();
          const store = await h.open(h.bindings.a);
          const run = () => engine(store, link, [], 2_000, clock);
          await run().read(link.href);
          link.nextSend = { status: 429, code: 'RATE_LIMITED', retryAfterMs: 5_000 };
          const limited = await failure(run().answer(answerArgs(link)));
          expect(limited.code).toBe('RATE_LIMITED');
          expect(limited.message).toBe(
            'Sess asked for a pause. Wait 5 seconds, then read the link again before answering.',
          );
          expect(link.sends).toBe(1);
          // The identical call without a new read: refused here, nothing sent to Sess.
          const blind = await failure(run().answer(answerArgs(link)));
          expect(blind.code).toBe('RATE_LIMITED');
          expect(blind.message).toBe(
            'Sess asked for a pause. Wait a little, then read the link again before answering.',
          );
          expect(link.sends).toBe(1);
          t += delayMs;
          await run().read(link.href);
          expectAccepted(await run().answer(answerArgs(link)), h.savesFiles);
          expect(link.sends).toBe(2);
          expect(link.events).toHaveLength(1);
        }
      }),
    );

    it(
      'an accepted answer with its file pending is reported accepted, and the identical call fetches only the file',
      withHarness(async (h) => {
        const link = new FakeLink();
        const store = await h.open(h.bindings.a);
        await engine(store, link).read(link.href);
        link.keepFails = true;
        const pending = await engine(store, link).answer(answerArgs(link));
        expectAccepted(pending, h.savesFiles, 'pending');
        expect(pending.answer.acknowledged).toBe(true);
        // Acceptance and the file apart: nothing in it says the answer was not sent or not answered.
        expect(JSON.stringify(pending)).not.toMatch(/no answer was sent|nothing was sent|not answered/i);
        expect(pending.answer.summary).toMatch(/^Sess accepted the answer "approve" to revision 1\./);
        expect(link.sends).toBe(1);
        link.keepFails = false;
        expectAccepted(await engine(store, link).answer(answerArgs(link)), h.savesFiles);
        expect(link.sends).toBe(1); // only Keep was asked: no second send
        expect(link.events).toHaveLength(1);
      }),
    );

    it(
      'a lost acknowledgment is OUTCOME_UNKNOWN, never "no answer was sent"; the identical call resolves it without a second answer',
      withHarness(async (h) => {
        const link = new FakeLink();
        const store = await h.open(h.bindings.a);
        await engine(store, link).read(link.href);
        link.nextSend = 'drop_ack';
        const lost = await failure(engine(store, link).answer(answerArgs(link)));
        expect(lost.code).toBe('OUTCOME_UNKNOWN');
        expect(lost.message).not.toMatch(/no answer was sent|nothing was sent/i);
        expectAccepted(await engine(store, link).answer(answerArgs(link)), h.savesFiles);
        expect(link.events).toHaveLength(1);
        expect(link.sends).toBe(1); // resolved by Keep and the verified file, before any resend
      }),
    );

    it(
      'refuses a link this authority created, on the read and on the answer, before anything is sent',
      withHarness(async (h) => {
        const link = new FakeLink();
        const a = await h.open(h.bindings.a);
        await engine(a, link).read(link.href); // a read recorded before the link was remembered
        const reads = link.reads;
        // Remembered as created; the other Sess host serves the same link and is the same link.
        await rememberOwnLink(a, link.href.replace('https://sess.test/', 'https://api.sess.test/'), 'link');
        const diags: Diag[] = [];
        expect(await code(engine(a, link, diags).read(link.href))).toBe('NOT_ANSWERABLE');
        expect(await code(engine(a, link, diags).answer(answerArgs(link)))).toBe('NOT_ANSWERABLE');
        expect(link.reads).toBe(reads);
        expect(link.sends).toBe(0);
        expect(link.keeps).toBe(0);
        expect(diags.map((d) => d.fields.reason)).toEqual(['own_link', 'own_link']);
        // Only the digest of the path is kept: never the link, its code or its host.
        const dump = await h.dump();
        expect(dump).not.toContain(link.href.split('/').pop()!);
      }),
    );

    it(
      'does not refuse a link another authority created, and remembers across a restart',
      withHarness(async (h) => {
        const link = new FakeLink();
        await rememberOwnLink(await h.open(h.bindings.b), link.href, 'link');
        const a = await h.open(h.bindings.a);
        expect((await engine(a, link).read(link.href)).link.state).toBe('active');
        expectAccepted(await engine(a, link).answer(answerArgs(link)), h.savesFiles);
        // A new process (a fresh view of the store) still knows b's link as b's own.
        const mine = new FakeLink();
        await rememberOwnLink(await h.open(h.bindings.a), mine.href, 'link');
        const restarted = await h.open(h.bindings.a);
        expect(await code(engine(restarted, mine).read(mine.href))).toBe('NOT_ANSWERABLE');
        expect(await code(engine(await h.open(h.bindings.b), link).read(link.href))).toBe('NOT_ANSWERABLE');
        expect(mine.reads).toBe(0);
      }),
    );

    it(
      'refuses an answer with no recorded read by the same authority, sending nothing',
      withHarness(async (h) => {
        const link = new FakeLink();
        const a = await h.open(h.bindings.a);
        const b = await h.open(h.bindings.b);
        expect(await code(engine(a, link).answer(answerArgs(link)))).toBe('INVALID_ARGUMENTS');
        await engine(b, link).read(link.href); // another authority's read does not count
        expect(await code(engine(a, link).answer(answerArgs(link)))).toBe('INVALID_ARGUMENTS');
        // Fail closed: no read is made on the caller's behalf (b's one read is the only one).
        expect(link.reads).toBe(1);
        expect(link.sends).toBe(0);
      }),
    );

    it(
      'refuses a revision other than the one read, an unknown action and fields that do not match',
      withHarness(async (h) => {
        const link = new FakeLink();
        const store = await h.open(h.bindings.a);
        await engine(store, link).read(link.href);
        expect(await code(engine(store, link).answer({ ...answerArgs(link), revision: 2 }))).toBe(
          'STALE_REVISION',
        );
        expect(await code(engine(store, link).answer(answerArgs(link, { note: 'x' }, 'delete')))).toBe(
          'INVALID_ARGUMENTS',
        );
        expect(await code(engine(store, link).answer(answerArgs(link, { other: 'x' })))).toBe(
          'INVALID_ARGUMENTS',
        );
        expect(await code(engine(store, link).answer(answerArgs(link, { note: 3 })))).toBe(
          'INVALID_ARGUMENTS',
        );
        expect(link.sends).toBe(0);
      }),
    );

    it(
      'a fresh answer is refused while the link is waiting or completed',
      withHarness(async (h) => {
        const link = new FakeLink();
        const store = await h.open(h.bindings.a);
        link.state = 'waiting';
        const read = await engine(store, link).read(link.href);
        expect(read.link).toMatchObject({ state: 'waiting', actions: [] });
        expect(await code(engine(store, link).answer(answerArgs(link)))).toBe('NOT_ANSWERABLE');
        link.state = 'completed';
        await engine(store, link).read(link.href);
        expect(await code(engine(store, link).answer(answerArgs(link)))).toBe('NOT_ANSWERABLE');
        expect(link.sends).toBe(0);
      }),
    );

    it(
      'a restart between saving and sending: the next identical call sends the saved request, once, with the saved secret',
      withHarness(async (h) => {
        const link = new FakeLink();
        const first = await h.open(h.bindings.a);
        await engine(first, link).read(link.href);
        // The process stops as it marks the send begun: the intent is saved, never sent.
        const crashing = faultyStore(first, { failSave: (_r, n) => (n === 2 ? 'crash' : undefined) });
        await expect(engine(crashing, link).answer(answerArgs(link))).rejects.toBeInstanceOf(Crash);
        expect(link.sends).toBe(0);
        const saved = (await h.dump()).match(/kg-[A-Za-z0-9_-]{43}/)![0];
        const restarted = await h.open(h.bindings.a);
        const started = Date.now();
        const result = await engine(restarted, link, [], 60_000).answer(answerArgs(link));
        expect(Date.now() - started).toBeLessThan(1_000); // it did not wait
        expectAccepted(result, h.savesFiles);
        expect(result.answer.client_event_id).toBe(saved);
        expect(link.sends).toBe(1);
        expect(link.events).toHaveLength(1);
      }),
    );

    it(
      'a restart after sending, before the outcome is recorded: resolved through Keep, the same client event ID, one Event',
      withHarness(async (h) => {
        const link = new FakeLink();
        const first = await h.open(h.bindings.a);
        await engine(first, link).read(link.href);
        // Saves 1 and 2 are the intent and its send mark; every save after the send fails, as in a
        // process that stopped before it could record the outcome.
        const dying = faultyStore(first, { failSave: (_r, n) => (n >= 3 ? 'crash' : undefined) });
        link.nextSend = 'crash_after_apply';
        await expect(engine(dying, link).answer(answerArgs(link))).rejects.toBeDefined();
        expect(link.sends).toBe(1);
        expect(await h.dump()).toMatch(/"state":"pending","sendBegun":true/);
        const restarted = await h.open(h.bindings.a);
        const result = await engine(restarted, link, [], 60_000).answer(answerArgs(link));
        expectAccepted(result, h.savesFiles);
        expect(result.answer.acknowledged).toBe(false); // only the verified file shows it
        expect(result.answer.client_event_id).toBe(link.events[0]!.commitment);
        expect(link.events).toHaveLength(1);
        expect(link.sends).toBe(1); // the file resolved it: no replay
      }),
    );

    it(
      'two concurrent identical calls: one send, one Event, the same outcome to both',
      withHarness(async (h) => {
        const link = new FakeLink();
        const store = await h.open(h.bindings.a);
        await engine(store, link).read(link.href);
        link.holdNextSend();
        const one = engine(store, link).answer(answerArgs(link));
        await link.gate!.reached;
        const two = engine(store, link, [], 10_000).answer(answerArgs(link));
        link.gate!.release('apply');
        const [r1, r2] = await Promise.all([one, two]);
        expect(link.sends).toBe(1);
        expect(link.events).toHaveLength(1);
        expect(r1.answer.client_event_id).toBe(r2.answer.client_event_id);
        expect(r1.answer.outcome).toBe('accepted');
        expect(r2.answer.outcome).toBe('accepted');
      }),
    );

    it(
      'the live call killed while another waits: the waiting call takes the intent over',
      withHarness(async (h) => {
        const link = new FakeLink();
        const store = await h.open(h.bindings.a);
        await engine(store, link).read(link.href);
        let dead = false;
        const dying = faultyStore(store, { failSave: () => (dead ? 'crash' : undefined) });
        link.holdNextSend();
        const live = engine(dying, link).answer(answerArgs(link));
        await link.gate!.reached;
        const waiting = engine(store, link, [], 10_000).answer(answerArgs(link));
        dead = true; // the live process stops: nothing more of it is saved
        link.gate!.release('crash');
        await expect(live).rejects.toBeDefined();
        const result = await waiting;
        expect(result.answer.outcome).toBe('accepted');
        expect(link.events).toHaveLength(1);
      }),
    );

    it(
      'a live call that outlasts the bounded wait: the waiting call returns outcome unknown and sends nothing',
      withHarness(async (h) => {
        const link = new FakeLink();
        const store = await h.open(h.bindings.a);
        await engine(store, link).read(link.href);
        link.holdNextSend();
        const live = engine(store, link).answer(answerArgs(link));
        await link.gate!.reached;
        expect(await code(engine(store, link, [], 50).answer(answerArgs(link)))).toBe('OUTCOME_UNKNOWN');
        link.gate!.release('apply');
        await live;
        expect(link.sends).toBe(1);
      }),
    );

    it(
      'a concurrent different answer is refused, nothing sent for it',
      withHarness(async (h) => {
        const link = new FakeLink();
        const store = await h.open(h.bindings.a);
        await engine(store, link).read(link.href);
        link.holdNextSend();
        const live = engine(store, link).answer(answerArgs(link));
        await link.gate!.reached;
        const other = engine(store, link, [], 10_000).answer(answerArgs(link, { note: 'different' }));
        link.gate!.release('apply');
        await live;
        expect(await code(other)).toBe('ANSWER_CONFLICT');
        expect(link.sends).toBe(1);
        // And after the fact, for pending, accepted and unknown alike.
        expect(await code(engine(store, link).answer(answerArgs(link, {}, 'reject')))).toBe(
          'ANSWER_CONFLICT',
        );
        expect(link.sends).toBe(1);
      }),
    );

    it(
      'a lost acknowledgement: outcome unknown, then resolved by a verified, matching file only',
      withHarness(async (h) => {
        const link = new FakeLink();
        const store = await h.open(h.bindings.a);
        await engine(store, link).read(link.href);
        link.nextSend = 'drop_ack';
        expect(await code(engine(store, link).answer(answerArgs(link)))).toBe('OUTCOME_UNKNOWN');
        expect(link.events).toHaveLength(1);
        const result = await engine(store, link).answer(answerArgs(link));
        expectAccepted(result, h.savesFiles);
        expect(result.answer.acknowledged).toBe(false);
        expect(link.sends).toBe(1);
      }),
    );

    for (const vary of ['link', 'revision', 'action', 'answer', 'signature'] as const)
      it(
        `a substituted file (${vary} varied alone) is rejected: no file released, success not inferred`,
        withHarness(async (h) => {
          const link = new FakeLink();
          const store = await h.open(h.bindings.a);
          await engine(store, link).read(link.href);
          link.nextSend = 'drop_ack';
          expect(await code(engine(store, link).answer(answerArgs(link)))).toBe('OUTCOME_UNKNOWN');
          link.keepSubstitute = (real) => {
            if (vary === 'signature') return signedFile(real, Buffer.alloc(32, 7));
            const round = { ...real };
            if (vary === 'link') round.question = `sha256:${'0'.repeat(64)}`; // another link's question
            if (vary === 'revision') round.revision = real.revision + 1;
            if (vary === 'action') round.action = 'reject';
            if (vary === 'answer') round.data = { note: 'something else' };
            return signedFile(round);
          };
          link.sendsUnreachable = true; // no replay can settle it either
          expect(await code(engine(store, link).answer(answerArgs(link)))).toBe('OUTCOME_UNKNOWN');
          expect(await h.dump()).not.toContain('fake.kept');
          // An accepted intent with a substituted file stays accepted, with the file pending.
          link.sendsUnreachable = false;
          link.keepSubstitute = undefined;
          link.keepFails = true;
          const accepted = await engine(store, link).answer(answerArgs(link)); // the replay acknowledges
          expectAccepted(accepted, h.savesFiles, 'pending');
          link.keepFails = false;
          link.keepSubstitute = (real) => signedFile({ ...real, action: 'reject' });
          const sends = link.sends;
          const still = await engine(store, link).answer(answerArgs(link));
          expectAccepted(still, h.savesFiles, 'pending');
          expect(link.sends).toBe(sends);
        }),
      );

    it(
      'a known acknowledgement, then the file fails: accepted with file pending; retries ask Keep only',
      withHarness(async (h) => {
        const link = new FakeLink();
        const store = await h.open(h.bindings.a);
        await engine(store, link).read(link.href);
        link.keepFails = true;
        expectAccepted(await engine(store, link).answer(answerArgs(link)), h.savesFiles, 'pending');
        expect(link.sends).toBe(1);
        const keeps = link.keeps;
        expectAccepted(await engine(store, link).answer(answerArgs(link)), h.savesFiles, 'pending'); // at once
        const restarted = await h.open(h.bindings.a);
        expectAccepted(await engine(restarted, link).answer(answerArgs(link)), h.savesFiles, 'pending'); // after a restart
        link.state = 'waiting';
        expectAccepted(await engine(restarted, link).answer(answerArgs(link)), h.savesFiles, 'pending');
        link.state = 'completed';
        link.keepFails = false;
        expectAccepted(await engine(restarted, link).answer(answerArgs(link)), h.savesFiles); // recovered
        expect(link.sends).toBe(1); // zero additional answer requests
        expect(link.keeps).toBe(keeps + 4);
      }),
    );

    for (const meet of ['stale', 'closed', 'download'] as const)
      it(
        `an unknown intent met by ${meet === 'stale' ? 'a stale refusal' : meet === 'closed' ? 'a closed link' : 'an unavailable download'} stays unknown, never refused`,
        withHarness(async (h) => {
          const link = new FakeLink();
          const store = await h.open(h.bindings.a);
          await engine(store, link).read(link.href);
          link.nextSend = 'network'; // lost before it reached Sess, but the client cannot know
          const same = answerArgs(link);
          expect(await code(engine(store, link).answer(same))).toBe('OUTCOME_UNKNOWN');
          if (meet === 'stale') link.askAgain(); // the replay of revision 1 is now refused as stale
          if (meet === 'closed') link.state = 'completed';
          if (meet === 'download') {
            link.keepFails = true;
            link.sendsUnreachable = true;
          }
          const sends = link.sends;
          expect(await code(engine(store, link).answer(same))).toBe('OUTCOME_UNKNOWN');
          expect(await code(engine(store, link).answer(same))).toBe('OUTCOME_UNKNOWN');
          if (meet !== 'download') expect(link.sends).toBe(sends + 2); // the exact replay, refused each time
          // Never refused: a different answer for that revision is still a conflict.
          expect(await code(engine(store, link).answer({ ...same, action: 'reject', data: {} }))).toBe(
            'ANSWER_CONFLICT',
          );
        }),
      );

    it(
      'a failed save sends nothing; neither does a full store',
      withHarness(async (h) => {
        const link = new FakeLink();
        const store = await h.open(h.bindings.a);
        await engine(store, link).read(link.href);
        const failing = faultyStore(store, { failSave: () => 'fail' });
        expect(await code(engine(failing, link).answer(answerArgs(link)))).toBe('STATE_STORE_ERROR');
        const failingMark = faultyStore(store, { failSave: (_r, n) => (n === 2 ? 'fail' : undefined) });
        expect(await code(engine(failingMark, link).answer(answerArgs(link)))).toBe('STATE_STORE_ERROR');
        expect(link.sends).toBe(0);
        // Fill the store with unresolved intents of other links (saved directly: the scenarios above
        // show how intents become unresolved).
        for (let i = 0; i < MAX_UNRESOLVED_ANSWERS; i++)
          await store.saveIntent(intentFor(h.bindings.a, 2000 + i, 'unknown'));
        const fresh = new FakeLink();
        await engine(store, fresh).read(fresh.href);
        expect(await code(engine(store, fresh).answer(answerArgs(fresh)))).toBe('STATE_STORE_FULL');
        expect(fresh.sends).toBe(0);
      }),
    );

    it(
      'a server refusal before acceptance: refused, and replaced only by a new round on a new read',
      withHarness(async (h) => {
        const link = new FakeLink();
        const store = await h.open(h.bindings.a);
        await engine(store, link).read(link.href);
        link.nextSend = { status: 422, code: 'VALIDATION_FAILED' };
        expect(await code(engine(store, link).answer(answerArgs(link)))).toBe('INVALID_ARGUMENTS');
        expect(await code(engine(store, link).answer(answerArgs(link)))).toBe('INVALID_ARGUMENTS'); // no new read
        expect(link.sends).toBe(1);
        await new Promise((r) => setTimeout(r, 5));
        await engine(store, link).read(link.href);
        const result = await engine(store, link).answer(answerArgs(link, { note: 'fixed' }));
        expect(result.answer.outcome).toBe('accepted');
        expect(link.events).toHaveLength(1);
      }),
    );

    it(
      'an earlier generation’s intent is never resumed by a later one',
      withHarness(async (h) => {
        const link = new FakeLink();
        const early = await h.open(h.bindings.a);
        await engine(early, link).read(link.href);
        link.nextSend = 'drop_ack';
        await code(engine(early, link).answer(answerArgs(link)));
        const later = await h.open(h.bindings.aLater);
        // No read by the later generation: refused, and nothing of the earlier intent is used.
        expect(await code(engine(later, link).answer(answerArgs(link)))).toBe('INVALID_ARGUMENTS');
        expect(link.sends).toBe(1);
      }),
    );

    it(
      'the secret and the link never appear in a result, an error or a diagnostic; the link is not stored',
      withHarness(async (h) => {
        const link = new FakeLink();
        const store = await h.open(h.bindings.a);
        const diags: Diag[] = [];
        const out: string[] = [];
        out.push(JSON.stringify(await engine(store, link, diags).read(link.href)));
        link.nextSend = 'drop_ack';
        try {
          await engine(store, link, diags).answer(answerArgs(link));
        } catch (error) {
          out.push(JSON.stringify((error as AdapterError).toJSON()), String((error as Error).message));
        }
        out.push(JSON.stringify(await engine(store, link, diags).answer(answerArgs(link))));
        try {
          await engine(store, link, diags).answer(answerArgs(link, { note: 'other' }));
        } catch (error) {
          out.push(JSON.stringify((error as AdapterError).toJSON()));
        }
        out.push(JSON.stringify(diags));
        const dump = await h.dump();
        const secret = /"secret":"([A-Za-z0-9_-]{43})"/.exec(dump)![1]!;
        const text = out.join('\n');
        expect(text).not.toContain(secret);
        expect(text).not.toContain(link.href);
        expect(text).not.toContain(link.href.split('/').pop()!);
        expect(dump).not.toContain(link.href.split('/').pop()!);
      }),
    );
  });
}
