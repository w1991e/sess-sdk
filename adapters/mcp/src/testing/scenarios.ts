// sess_answer's scenarios, run against any answer store: the
// local profile store and the hosted-style memory store here; the Sess runtime's hosted store with
// the same function. Each scenario says what it shows.
// Exported as @sess.si/mcp/testing, at this package's version; no runtime entry imports it.
import type { ExpectStatic } from 'vitest';
import { SessError } from '@sess.si/sdk';
import {
  LinkAnswering,
  rememberOwnLink,
  type LinkAnswerResult,
  type LinkOperations,
  type LinkReadResult,
} from '../answer.js';
import type { JsonObject } from '../validate.js';
import { AGENT_RESULT_NOTES, ANSWER_MESSAGES, PUBLIC_LINK_NOTE } from '../answer-words.js';
import {
  MAX_UNRESOLVED_ANSWERS,
  answerKey,
  linkDigest,
  ownFamilyDigest,
  ownLinkDigest,
  ownLinkKey,
  type AnswerStore,
  type OwnAddressResolution,
} from '../answer-store.js';
import { AdapterError, type DiagnosticEvent } from '../errors.js';
import type { Binding } from '../store.js';
import {
  API_ORIGIN,
  Crash,
  FakeLink,
  FakePublicLink,
  TEST_ORIGIN,
  faultyStore,
  onlyRefused,
  publicLinkOf,
  recordingStore,
  signedFile,
  tokenSha256Of,
} from './fakes.js';
import { intentFor, seedIntent, type TestApi } from './contract.js';
import { submissionScenarios } from './submissions.js';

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
  /**
   * Removes `binding`'s intent at `key` and nothing else, as Sess's purge of a public start's
   * child Session does: the read of the public link is kept, and so is the connection.
   * `andRead`: the read of `linkDigest` too (an expired or purged link, its read aged out).
   */
  purgeIntent(binding: Binding, key: string, andRead?: string): Promise<void>;
}

type Diag = { event: DiagnosticEvent; fields: Record<string, unknown> };

function engine(
  store: AnswerStore,
  link: { operations(): LinkOperations },
  diags: Diag[] = [],
  waitMs = 2_000,
  now?: () => Date,
): Answering {
  return answering(
    new LinkAnswering({
      store,
      links: link.operations(),
      apiOrigin: API_ORIGIN,
      allowInsecureLocalhost: false,
      diagnostics: (event, fields = {}) => diags.push({ event, fields }),
      waitMs,
      ...(now ? { now } : {}),
    }),
  );
}

/**
 * sess_answer at a link that is no connected agent's address (every scenario here): a read's
 * result is a read, an answer's an answer. A connected agent's address has its own scenarios
 * (connected.ts), with the start's and the run's results.
 */
interface Answering {
  read(raw: string, signal?: AbortSignal, submissionId?: string): Promise<LinkReadResult>;
  answer(
    args: { link: string; revision: number; action: string; data: JsonObject; submissionId?: string },
    signal?: AbortSignal,
  ): Promise<LinkAnswerResult>;
}
const answering = (engine: LinkAnswering): Answering => ({
  read: async (raw, signal, submissionId) => {
    const result = await engine.read(raw, signal, submissionId);
    if (!('link' in result)) throw new Error('expected a read');
    return result;
  },
  answer: async (args, signal) => {
    const result = await engine.answer(args, signal);
    if (!('answer' in result)) throw new Error('expected an answer');
    return result;
  },
});

async function failure(promise: Promise<unknown>): Promise<AdapterError> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof AdapterError) return error;
    throw error;
  }
  throw new Error('expected a refusal');
}

/**
 * The client event ID saved in the answer intent at `key`, read from a store's dump by its JSON
 * member: every line that is JSON is parsed, and the intent record (`type` "sess.answer-intent")
 * whose `key` is `key` gives its `clientEventId`. Lines that are not JSON (sealed or raw text) and
 * every other record or field are ignored, so an ID-shaped value elsewhere in the dump, listed
 * before or after, is never taken. Exactly one value must be found.
 */
function savedClientEventId(dump: string, key: string): string {
  const found = new Set<string>();
  const visit = (value: unknown): void => {
    if (Array.isArray(value)) value.forEach(visit);
    else if (value !== null && typeof value === 'object') {
      const record = value as Record<string, unknown>;
      if (
        record.type === 'sess.answer-intent' &&
        record.key === key &&
        typeof record.clientEventId === 'string'
      )
        found.add(record.clientEventId);
      Object.values(record).forEach(visit);
    }
  };
  for (const line of dump.split('\n')) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      continue;
    }
    visit(parsed);
  }
  if (found.size !== 1)
    throw new Error(`expected one saved client event ID at the intent, found ${found.size}`);
  return [...found][0]!;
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

const accepted = (expect: ExpectStatic) =>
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
  };

export function answerScenarios(
  label: string,
  makeHarness: () => Promise<AnswerHarness & { cleanup(): void }>,
  { describe, it, expect }: TestApi,
): void {
  const expectAccepted = accepted(expect);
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

    // As signed: of Sess's help the tool relays `what` alone. `answer`, `wait` and
    // `keep` describe the requests an agent with no connector sends, and `guide` and `skill` are
    // addresses of instructions: a second procedure beside the tool's own.
    it(
      'a link that serves all seven help members reads back help.what alone, and no address of the guide or the skill',
      withHarness(async (h) => {
        const link = new FakeLink();
        link.help = {
          what: 'A question for you.',
          answer: 'Send the answer to this link. The guide shows the request.',
          wait: 'Read this link again later. The guide shows the request.',
          keep: 'Ask this link for the signed file with your secret. The guide shows the request.',
          tools: 'A connector does this for you.',
          guide: `${TEST_ORIGIN}/guides/answer-a-link`,
          skill: `${TEST_ORIGIN}/skills/answer-a-link.md`,
        };
        const store = await h.open(h.bindings.a);
        const read = await engine(store, link).read(link.href);
        expect(read.link.help).toEqual({ what: 'A question for you.' });
        const text = JSON.stringify(read);
        for (const address of [link.help.guide!, link.help.skill!, 'The guide shows the request'])
          expect(text).not.toContain(address);
        const answered = await engine(store, link).answer(answerArgs(link));
        expect(JSON.stringify(answered)).not.toMatch(/guides|skills/);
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
        await rememberOwnLink(a, link.href.replace(`${TEST_ORIGIN}/`, `${API_ORIGIN}/`), 'link');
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
      'a finished private link’s read says the agent’s result, that there is none, or that this read cannot say: three things, each with its own line, unsigned, and kept nowhere',
      withHarness(async (h) => {
        const link = new FakeLink();
        const store = await h.open(h.bindings.a);
        const diags: Diag[] = [];
        // While the question is open or waiting, nothing is said of a result.
        expect((await engine(store, link).read(link.href)).link).not.toHaveProperty('agent_result');
        const answered = await engine(store, link).answer(answerArgs(link));
        expect((await engine(store, link).read(link.href)).link).not.toHaveProperty('agent_result');
        link.state = 'completed';
        const result = { title: 'Synthetic order placed', rows: [{ label: 'Order', value: 'PO-2041' }] };
        const finished = async () => (await engine(store, link, diags).read(link.href)).link;
        // An SDK that does not read it (no member at all), and a Sess that cannot say: never "none".
        for (const said of [undefined, { status: 'not_available' as const }]) {
          link.agentResult = said;
          expect((await finished()).agent_result).toEqual({
            status: 'not_available',
            note: AGENT_RESULT_NOTES.not_available,
          });
        }
        link.agentResult = { status: 'none' };
        expect((await finished()).agent_result).toEqual({ status: 'none', note: AGENT_RESULT_NOTES.none });
        link.agentResult = { status: 'given', signed: false, trusted: false, result };
        const read = await finished();
        expect(read).toMatchObject({ state: 'completed', actions: [] });
        expect(read.agent_result).toEqual({
          status: 'given',
          signed: false,
          trusted: false,
          result,
          note: AGENT_RESULT_NOTES.given,
        });
        // Read again, by another process over the same stored records: the same.
        const later = await h.open(h.bindings.a);
        expect((await engine(later, link).read(link.href)).link).toEqual(read);
        // Not in the answer's result, its file, a stored record or a diagnostic.
        const again = await engine(later, link).answer(answerArgs(link));
        expect(again.answer.client_event_id).toBe(answered.answer.client_event_id);
        for (const other of [answered, again, await h.dump(), diags])
          expect(JSON.stringify(other)).not.toContain('Synthetic order placed');
        // The saved read holds exactly the members an earlier version saved: either version reads the
        // other's records.
        const saved = await later.loadRead(linkDigest(TEST_ORIGIN, new URL(link.href).pathname));
        expect(Object.keys(saved!).sort()).toEqual(
          ['actions', 'binding', 'linkDigest', 'readAt', 'revision', 'schema', 'state', 'type'].sort(),
        );
        expect(link.sends).toBe(1);
      }),
    );

    it(
      'a result where none may be, or one that is not the card within its limits, is not Sess’s: nothing is relayed or kept',
      withHarness(async (h) => {
        const given = (result: unknown) =>
          ({ status: 'given', signed: false, trusted: false, result }) as FakeLink['agentResult'];
        const store = await h.open(h.bindings.a);
        const refusedRead = async (link: FakeLink | FakePublicLink) => {
          const e = await failure(engine(store, link as FakeLink).read(link.href));
          expect([e.code, e.retryable]).toEqual(['SESS_PROTOCOL_ERROR', false]);
          const saved = await store.loadRead(linkDigest(TEST_ORIGIN, new URL(link.href).pathname));
          expect(onlyRefused(saved, link.href.includes('/a/'))).toBe(true);
        };
        for (const state of ['active', 'waiting'] as const) {
          const link = new FakeLink();
          link.state = state;
          link.agentResult = given({ title: 'T' });
          await refusedRead(link);
        }
        for (const kind of ['ask', 'address'] as const) {
          const link = new FakePublicLink(kind);
          link.card.state = 'completed';
          link.card.agentResult = given({ title: 'T' });
          await refusedRead(link);
        }
        for (const bad of [
          { title: 't'.repeat(61) },
          { title: 'T', text: 't'.repeat(281) },
          { title: 'T', rows: [] },
          { title: 'T', rows: Array(9).fill({ label: 'l', value: 'v' }) },
          { title: 'T', rows: [{ label: 'l'.repeat(25), value: 'v' }] },
          { title: 'T', rows: [{ label: 'l', value: 'v'.repeat(201) }] },
          { title: ' ' },
          { title: 'T', receipt: 'x' },
          null,
        ]) {
          const link = new FakeLink();
          link.state = 'completed';
          link.agentResult = given(bad);
          await refusedRead(link);
        }
      }),
    );

    it(
      'a read refused 406 is final: a protocol error, never reported as Sess being out of reach',
      withHarness(async (h) => {
        const link = new FakeLink();
        const store = await h.open(h.bindings.a);
        let reads = 0;
        const ops: LinkOperations = {
          ...link.operations(),
          read: async () => {
            reads++;
            throw new SessError('api', 'The Sess API returned an error.', { status: 406 });
          },
        };
        const e = await failure(engine(store, { operations: () => ops }).read(link.href));
        expect([e.code, e.retryable, reads]).toEqual(['SESS_PROTOCOL_ERROR', false, 1]);
        expect(JSON.stringify(e)).not.toContain(link.href.split('/').pop()!);
      }),
    );

    it(
      'a refusal, or a read that could not be used, is not undone by a read already under way, with or without an earlier one: only a read begun after it admits an answer',
      withHarness(async (h) => {
        const store = await h.open(h.bindings.a);
        // How far ahead the clock of the worker that reads first is, as each stands still: no clock
        // decides which read stands.
        for (const [earlier, ahead] of [false, true].flatMap((e) =>
          [0, 1, 3_600_000, -3_600_000].map((ms) => [e, ms] as const),
        ))
          for (const kind of ['refused', 'unusable'] as const)
            for (const last of ['takes', 'refuses'] as const) {
              const time = Date.now();
              const link = new FakeLink();
              const ops = link.operations();
              if (earlier) await engine(store, link).read(link.href);
              /** A read that has asked Sess, and ends when it is told to. */
              const begin = async (refuses: boolean) => {
                let end!: () => void;
                const ended = new Promise<void>((resolve) => (end = resolve));
                let asked!: () => void;
                const asking = new Promise<void>((resolve) => (asked = resolve));
                const held: LinkOperations = {
                  ...ops,
                  read: async (at, signal) => {
                    const view = await ops.read(at, signal);
                    asked();
                    await ended;
                    if (!refuses) return view;
                    if (kind === 'unusable') throw new SessError('protocol', 'Synthetic.');
                    return { ...view, answering: { accepting: false, reason: 'synthetic' } };
                  },
                };
                const clock = () => new Date(refuses ? time : time + ahead);
                const read = engine(store, { operations: () => held }, [], 2_000, clock)
                  .read(link.href)
                  .catch(() => undefined);
                await asking;
                return () => (end(), read);
              };
              const takes = await begin(false);
              const refuses = await begin(true);
              for (const end of last === 'takes' ? [refuses, takes] : [takes, refuses]) await end();
              const later = await h.open(h.bindings.a);
              expect(await code(engine(later, link).answer(answerArgs(link)))).toBe(
                kind === 'refused' ? 'NOT_ANSWERABLE' : 'INVALID_ARGUMENTS',
              );
              expect(link.sends).toBe(0);
              await engine(later, link).read(link.href);
              expect((await engine(later, link).answer(answerArgs(link))).answer.outcome).toBe('accepted');
              expect(link.sends).toBe(1);
            }
      }),
    );

    it(
      'a restart between saving and sending: the next identical call sends the saved request, once, with the saved secret',
      withHarness(async (h) => {
        // Twice: as the store's dump lists it, then with a decoy listed first (another record of
        // the same kind, and an ID-shaped value in another field), as a dump that lists other
        // records before this one would. The saved client event ID is read from this intent's own
        // member, never as the first ID-shaped text in the dump.
        const decoy = `kg-${'D'.repeat(43)}`;
        const decoyFirst = async () =>
          `${JSON.stringify({ type: 'sess.answer-intent', key: 'decoy', clientEventId: decoy, note: decoy })}\n${await h.dump()}`;
        for (const dump of [() => h.dump(), decoyFirst]) {
          const link = new FakeLink();
          const first = await h.open(h.bindings.a);
          await engine(first, link).read(link.href);
          // The process stops as it marks the send begun: the intent is saved, never sent.
          const crashing = faultyStore(first, { failSave: (_r, n) => (n === 2 ? 'crash' : undefined) });
          await expect(engine(crashing, link).answer(answerArgs(link))).rejects.toBeInstanceOf(Crash);
          expect(link.sends).toBe(0);
          const key = answerKey(h.bindings.a, linkDigest(TEST_ORIGIN, new URL(link.href).pathname), 1);
          const saved = savedClientEventId(await dump(), key);
          const restarted = await h.open(h.bindings.a);
          const started = Date.now();
          const result = await engine(restarted, link, [], 60_000).answer(answerArgs(link));
          expect(Date.now() - started).toBeLessThan(1_000); // it did not wait
          expectAccepted(result, h.savesFiles);
          expect(result.answer.client_event_id).toBe(saved);
          expect(result.answer.client_event_id).not.toBe(decoy);
          expect(link.sends).toBe(1);
          expect(link.events).toHaveLength(1);
        }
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
        // show how intents become unresolved). Changed expectation (#115-1): the store itself now
        // refuses the 101st, so the fill stops at the bound: the pending intent `link` left above
        // (saved, its send mark failed) is the first, and 99 more make 100.
        for (let i = 0; i < MAX_UNRESOLVED_ANSWERS - 1; i++)
          await seedIntent(store, intentFor(h.bindings.a, 2000 + i, 'unknown'));
        await expect(seedIntent(store, intentFor(h.bindings.a, 3000, 'unknown'))).rejects.toMatchObject({
          code: 'STATE_STORE_FULL',
        });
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
        // The secret while the outcome is unknown (a settled intent no longer holds it).
        const secret = /"secret":"([A-Za-z0-9_-]{43})"/.exec(await h.dump())![1]!;
        out.push(JSON.stringify(await engine(store, link, diags).answer(answerArgs(link))));
        try {
          await engine(store, link, diags).answer(answerArgs(link, { note: 'other' }));
        } catch (error) {
          out.push(JSON.stringify((error as AdapterError).toJSON()));
        }
        out.push(JSON.stringify(diags));
        const dump = await h.dump();
        // Settled once its file is saved here: the secret is gone from the store; a returned file keeps it.
        if (h.savesFiles) expect(dump).not.toContain(secret);
        const text = out.join('\n');
        expect(text).not.toContain(secret);
        expect(text).not.toContain(link.href);
        expect(text).not.toContain(link.href.split('/').pop()!);
        expect(dump).not.toContain(link.href.split('/').pop()!);
      }),
    );

    it(
      'a settled intent is saved without its secret: refused, or accepted with its file saved here; a repeat then asks nothing',
      withHarness(async (h) => {
        const secrets = async () => [...(await h.dump()).matchAll(/"secret":"([A-Za-z0-9_-]{43})"/g)].length;
        let t = Date.parse('2026-12-14T12:00:00.000Z');
        const clock = () => new Date(t);
        const link = new FakeLink();
        const store = await h.open(h.bindings.a);
        await engine(store, link, [], 2_000, clock).read(link.href);
        link.nextSend = { status: 409, code: 'SESSION_REVISION_CONFLICT' };
        const firstTry = answerArgs(link, { note: 'first try' });
        expect(await code(engine(store, link, [], 2_000, clock).answer(firstTry))).toBe('STALE_REVISION');
        expect(await secrets()).toBe(0); // refused: dropped
        expect(await h.dump()).not.toContain('first try'); // and its answer's data with it
        // Its digest alone still refuses a blind repeat (read again first), nothing sent.
        const sendsAfterRefusal = link.sends;
        expect(await code(engine(store, link, [], 2_000, clock).answer(firstTry))).toBe('STALE_REVISION');
        expect(link.sends).toBe(sendsAfterRefusal);
        t += 1;
        await engine(store, link, [], 2_000, clock).read(link.href);
        link.keepFails = true;
        const pending = await engine(store, link, [], 2_000, clock).answer(answerArgs(link));
        expect(pending.answer.file.status).toBe('pending');
        expect(await secrets()).toBe(1); // accepted, file pending: kept for the identical call
        link.keepFails = false;
        const kept = await engine(store, link, [], 2_000, clock).answer(answerArgs(link));
        expectAccepted(kept, h.savesFiles);
        expect(await secrets()).toBe(h.savesFiles ? 0 : 1); // saved here: dropped; returned to a host: kept
        const keeps = link.keeps;
        const again = await engine(store, link, [], 2_000, clock).answer(answerArgs(link));
        expect(again.answer.file).toEqual(
          kept.answer.file.status === 'saved' ? kept.answer.file : again.answer.file,
        );
        if (h.savesFiles) expect(link.keeps).toBe(keeps); // settled: no Keep, the saved path again
        // Saved here: the answer's data is gone too; a different answer is still a conflict.
        // (The saved file itself holds the answer: it is the signed record of it.)
        const url = new URL(link.href);
        const intent = await store.loadIntent(
          answerKey(store.binding, linkDigest(url.origin, url.pathname), 1),
        );
        if (h.savesFiles) expect(intent?.request).toEqual({ revision: 1, action_id: 'approve' });
        else expect(intent?.request.data).toEqual({ note: 'ok' }); // returned to a host: not settled
        const sends = link.sends;
        expect(
          await code(engine(store, link, [], 2_000, clock).answer(answerArgs(link, { note: 'other' }))),
        ).toBe('ANSWER_CONFLICT');
        expect(link.sends).toBe(sends);
        expect(link.events).toHaveLength(1);
      }),
    );

    // The public start: an Ask's link and an inbox's address.
    const publicArgs = (link: FakePublicLink, data: Record<string, unknown> = { note: 'ok' }) => ({
      link: link.href,
      revision: 1,
      action: 'approve',
      data: data as never,
    });

    for (const kind of ['ask', 'address'] as const)
      it(
        `${kind}: the read starts nothing; the answer saves its intent before the start, starts one exchange, keeps there, and every later call goes only to that exchange`,
        withHarness(async (h) => {
          const link = new FakePublicLink(kind);
          const store = await h.open(h.bindings.a);
          const read = await engine(store, link).read(link.href);
          expect(read.link).toMatchObject({ state: 'active', revision: 1, start: PUBLIC_LINK_NOTE });
          expect(read.link.help).toEqual({ what: 'A question for you.' }); // Sess's start line is not passed on
          expect(link.children.size).toBe(0);
          expect(link.starts).toBe(0);
          // The intent is saved before the start reaches Sess.
          let savedBeforeStart = false;
          const ops = link.operations();
          const watching = {
            operations: () => ({
              ...ops,
              send: async (...args: Parameters<typeof ops.send>) => {
                if (args[0] === link.href) {
                  const dump = await h.dump();
                  savedBeforeStart = /"door":"public"/.test(dump) && /"sendBegun":true/.test(dump);
                }
                return ops.send(...args);
              },
            }),
          };
          const result = await engine(store, watching).answer(publicArgs(link));
          expect(savedBeforeStart).toBe(true);
          expectAccepted(result, h.savesFiles);
          expect(result.answer.acknowledged).toBe(true);
          expect(link.children.size).toBe(1);
          const child = [...link.children.values()][0]!;
          expect(link.keeps).toBe(0);
          expect(child.keeps).toBe(1); // the file is kept in the exchange
          // The identical repeat: no second start, the same exchange.
          await engine(store, link).answer(publicArgs(link));
          expect(link.children.size).toBe(1);
          // A different answer to the same public link: a conflict, nothing sent.
          const starts = link.starts;
          expect(await code(engine(store, link).answer(publicArgs(link, { note: 'other' })))).toBe(
            'ANSWER_CONFLICT',
          );
          expect(link.starts).toBe(starts);
          // The sender asks a follow-up in the exchange: read and answer with the public link given.
          child.askAgain();
          const asked = link.asked.length;
          const follow = await engine(store, link).read(link.href);
          expect(follow.link).toMatchObject({ state: 'active', revision: 2 });
          expect(follow.link.start).toBeUndefined();
          const second = await engine(store, link).answer({ ...publicArgs(link), revision: 2 });
          expectAccepted(second, h.savesFiles);
          expect(child.events.map((e) => e.request.revision)).toEqual([1, 2]);
          // Never the public invitation again for a follow-up.
          expect(link.asked.slice(asked).every((a) => a.at === 'private')).toBe(true);
          expect(link.reads).toBe(1);
          expect(link.children.size).toBe(1);
        }),
      );

    it(
      'a lost reply to the start: OUTCOME_UNKNOWN, and the identical call recovers the same exchange, never a second',
      withHarness(async (h) => {
        const link = new FakePublicLink('address');
        const store = await h.open(h.bindings.a);
        await engine(store, link).read(link.href);
        link.nextStart = 'drop_ack';
        const lost = await failure(engine(store, link).answer(publicArgs(link)));
        expect(lost.code).toBe('OUTCOME_UNKNOWN');
        expect(lost.message).not.toMatch(/nothing was sent/i);
        expect(link.children.size).toBe(1); // the start happened; its reply was lost
        // Until it is resolved, a read is refused: only the identical call resolves the start.
        expect(await code(engine(store, link).read(link.href))).toBe('OUTCOME_UNKNOWN');
        expect(link.reads).toBe(1);
        const result = await engine(store, link).answer(publicArgs(link));
        expectAccepted(result, h.savesFiles);
        expect(link.starts).toBe(2);
        expect(link.children.size).toBe(1);
        expect(link.keeps).toBe(0); // never Keep at the public link
        // A reply with no private link, or one off the public link's origin: unknown too, then recovered.
        for (const bad of ['no_link', 'other_origin'] as const) {
          const other = new FakePublicLink('ask');
          const s = await h.open(h.bindings.a);
          await engine(s, other).read(other.href);
          other.nextStart = bad;
          expect(await code(engine(s, other).answer(publicArgs(other)))).toBe('OUTCOME_UNKNOWN');
          expectAccepted(await engine(s, other).answer(publicArgs(other)), h.savesFiles);
          expect(other.children.size).toBe(1);
        }
      }),
    );

    it(
      'a refused start (a 429) is no decision: after a new read the answer starts the exchange',
      withHarness(async (h) => {
        let t = Date.parse('2026-12-14T12:00:00.000Z');
        const clock = () => new Date(t);
        const link = new FakePublicLink('ask');
        const store = await h.open(h.bindings.a);
        await engine(store, link, [], 2_000, clock).read(link.href);
        link.nextStart = { status: 429, code: 'RATE_LIMITED', retryAfterMs: 2_000 };
        expect(await code(engine(store, link, [], 2_000, clock).answer(publicArgs(link)))).toBe(
          'RATE_LIMITED',
        );
        expect(link.children.size).toBe(0);
        t += 2_000;
        await engine(store, link, [], 2_000, clock).read(link.href); // the card again: nothing started
        expectAccepted(await engine(store, link, [], 2_000, clock).answer(publicArgs(link)), h.savesFiles);
        expect(link.children.size).toBe(1);
      }),
    );

    it(
      'an Ask or inbox this authority created is refused at its public link before any request',
      withHarness(async (h) => {
        for (const kind of ['ask', 'address'] as const) {
          const link = new FakePublicLink(kind);
          const store = await h.open(h.bindings.a);
          await rememberOwnLink(store, link.href, kind === 'ask' ? 'link' : 'address');
          expect(await code(engine(store, link).read(link.href))).toBe('NOT_ANSWERABLE');
          expect(await code(engine(store, link).answer(publicArgs(link)))).toBe('NOT_ANSWERABLE');
          if (kind === 'address')
            expect(await code(engine(store, link).read(link.href.replace('/a/chem', '/a/CHEM')))).toBe(
              'NOT_ANSWERABLE',
            );
          expect(link.asked).toEqual([]);
        }
      }),
    );

    it(
      'the private link never appears in a result, an error or a diagnostic',
      withHarness(async (h) => {
        const link = new FakePublicLink('address');
        const store = await h.open(h.bindings.a);
        const diags: Diag[] = [];
        const out: string[] = [];
        const keep = (p: Promise<unknown>) =>
          p.then(
            (r) => out.push(JSON.stringify(r)),
            (e: unknown) =>
              out.push(JSON.stringify((e as AdapterError).toJSON()), String((e as Error).message)),
          );
        await keep(engine(store, link, diags).read(link.href));
        link.nextStart = 'drop_ack';
        await keep(engine(store, link, diags).answer(publicArgs(link)));
        await keep(engine(store, link, diags).read(link.href));
        await keep(engine(store, link, diags).answer(publicArgs(link)));
        const child = [...link.children.values()][0]!;
        child.askAgain();
        await keep(engine(store, link, diags).read(link.href));
        await keep(engine(store, link, diags).answer({ ...publicArgs(link), revision: 2 }));
        await keep(
          engine(store, link, diags).answer({
            ...publicArgs(link),
            revision: 2,
            data: { note: 'x' } as never,
          }),
        );
        out.push(JSON.stringify(diags));
        const text = out.join('\n');
        const privateCode = child.href.split('/').pop()!;
        expect(text).not.toContain(privateCode);
        expect(text).not.toContain(link.href);
        expect(text).not.toContain('/a/');
        // It is in the store, as the continuation, and nowhere else.
        expect(await h.dump()).toContain(privateCode);
      }),
    );

    // The Session binding: what a store needs to end a private link's records with its Session.
    it(
      'every save of a private link’s read and intent carries its token’s SHA-256, and it is never in a record, a result or a diagnostic',
      withHarness(async (h) => {
        const link = new FakeLink();
        const { store, saves } = recordingStore(await h.open(h.bindings.a));
        const diags: Diag[] = [];
        const out: string[] = [];
        out.push(JSON.stringify(await engine(store, link, diags).read(link.href)));
        link.nextSend = 'drop_ack';
        await engine(store, link, diags)
          .answer(answerArgs(link))
          .catch((e: AdapterError) => out.push(JSON.stringify(e.toJSON()), e.message));
        out.push(JSON.stringify(await engine(store, link, diags).answer(answerArgs(link))));
        out.push(JSON.stringify(diags));
        const hash = tokenSha256Of(link.href);
        expect(saves.filter((s) => s.kind === 'read')).toHaveLength(1);
        expect(saves.filter((s) => s.kind === 'intent').length).toBeGreaterThan(2);
        for (const save of saves) expect(save.context).toEqual({ tokenSha256: hash });
        expect(out.join('\n')).not.toContain(hash);
        // A store may use it and need not keep it; it is never part of a record (they load as saved).
        const dump = await h.dump();
        expect(dump).not.toContain(hash);
        expect(dump).not.toContain('tokenSha256');
      }),
    );

    for (const kind of ['ask', 'address'] as const)
      it(
        `${kind}: an accepted start drops its secret only with its continuation saved beside it, and still reaches the exchange`,
        withHarness(async (h) => {
          const link = new FakePublicLink(kind);
          const store = await h.open(h.bindings.a);
          await engine(store, link).read(link.href);
          expectAccepted(await engine(store, link).answer(publicArgs(link)), h.savesFiles);
          const url = new URL(link.href);
          const start = await (
            await h.open(h.bindings.a)
          ).loadIntent(answerKey(store.binding, linkDigest(url.origin, url.pathname), 1));
          const child = [...link.children.values()][0]!;
          expect(start?.privateLink).toBe(child.href);
          expect(start?.secret === undefined).toBe(h.savesFiles); // settled only where the file is saved
          // A later process still reaches the exchange through the saved continuation, nothing started.
          child.askAgain();
          const follow = await engine(await h.open(h.bindings.a), link).read(link.href);
          expect(follow.link.revision).toBe(2);
          expect(link.children.size).toBe(1);
          expect(link.starts).toBe(1);
        }),
      );

    for (const kind of ['ask', 'address'] as const)
      it(
        `${kind}: an accepted start whose continuation is gone: a read and a follow-up send nothing; only the identical start asks again, once, and gets the same exchange`,
        withHarness(async (h) => {
          const link = new FakePublicLink(kind);
          const store = await h.open(h.bindings.a);
          await engine(store, link).read(link.href);
          expectAccepted(await engine(store, link).answer(publicArgs(link)), h.savesFiles);
          const url = new URL(link.href);
          const key = answerKey(store.binding, linkDigest(url.origin, url.pathname), 1);
          const saved = (await store.loadIntent(key))!;
          expect(saved.state).toBe('accepted');
          // The saved start keeps its acceptance and loses its continuation. Settled (its secret
          // dropped, where the file is saved) it cannot: the store refuses that record.
          const lost = { ...saved, updatedAt: new Date(Date.parse(saved.updatedAt) + 1).toISOString() };
          delete lost.privateLink;
          if (saved.secret === undefined) {
            expect(await code(store.updateIntent(lost, saved.updatedAt))).toBe('STATE_STORE_ERROR');
            return;
          }
          await store.updateIntent(lost, saved.updatedAt);
          expect((await store.loadIntent(key))?.privateLink).toBeUndefined();
          const starts = link.starts;
          // A read and a follow-up answer never reach the keep path's resend.
          expect(await code(engine(store, link).read(link.href))).toBe('OUTCOME_UNKNOWN');
          expect(await code(engine(store, link).answer({ ...publicArgs(link), revision: 2 }))).toBe(
            'OUTCOME_UNKNOWN',
          );
          expect(link.starts, 'a read and a follow-up send nothing').toBe(starts);
          // The identical start: the keep path asks again with the identical start, once.
          expectAccepted(await engine(store, link).answer(publicArgs(link)), h.savesFiles);
          expect(link.starts).toBe(starts + 1);
          expect((await store.loadIntent(key))?.privateLink).toBe([...link.children.values()][0]!.href);
          expect(link.children.size, 'one exchange').toBe(1);
        }),
      );

    for (const kind of ['ask', 'address'] as const)
      it(
        `${kind}: the card and the start carry the public link’s identity; every save in the exchange carries the continuation’s token hash; exactly one identity per save`,
        withHarness(async (h) => {
          const link = new FakePublicLink(kind);
          const { store, saves } = recordingStore(await h.open(h.bindings.a));
          const diags: Diag[] = [];
          const out: string[] = [];
          const keep = (p: Promise<unknown>) =>
            p.then(
              (r) => out.push(JSON.stringify(r)),
              (e: unknown) =>
                out.push(JSON.stringify((e as AdapterError).toJSON()), String((e as Error).message)),
            );
          await keep(engine(store, link, diags).read(link.href));
          link.nextStart = 'drop_ack';
          await keep(engine(store, link, diags).answer(publicArgs(link))); // unresolved start
          const unresolved = saves.length;
          await keep(engine(store, link, diags).answer(publicArgs(link)));
          const start = saves.length;
          const identity = publicLinkOf(link.href);
          expect(identity.kind).toBe(kind);
          for (const save of saves) {
            expect(save.door).toBe('public');
            expect(save.context).toEqual({ publicLink: identity });
          }
          // The start's own intent carried it before its continuation was known (the reply lost).
          expect(saves.slice(0, unresolved).some((s) => s.kind === 'intent')).toBe(true);
          const child = [...link.children.values()][0]!;
          child.askAgain();
          await keep(engine(store, link, diags).read(link.href));
          await keep(engine(store, link, diags).answer({ ...publicArgs(link), revision: 2 }));
          const exchange = saves.slice(start);
          expect(exchange.some((s) => s.kind === 'read')).toBe(true);
          expect(exchange.some((s) => s.kind === 'intent')).toBe(true);
          for (const save of exchange) {
            expect(save.door).toBeUndefined();
            expect(save.context).toEqual({ tokenSha256: tokenSha256Of(child.href) });
          }
          // No save without an identity, and never both.
          for (const save of saves)
            expect(
              [save.context?.tokenSha256, save.context?.publicLink].filter((m) => m !== undefined),
            ).toHaveLength(1);
          out.push(JSON.stringify(diags));
          const shown = identity.kind === 'ask' ? identity.tokenSha256 : identity.name;
          for (const text of [await h.dump(), out.join('\n')]) {
            expect(text).not.toContain(tokenSha256Of(child.href));
            expect(text).not.toContain(shown);
          }
        }),
      );

    // Fenced decisions through the tool: a call whose lock was lost while it was alive, and the call
    // that took over. Count effects: one accepted answer (one commitment), whatever the network attempts.
    for (const loss of ['acknowledged', 'lost after sending'] as const)
      it(
        `a takeover (${loss}): the call that lost its lock resumes the winner’s decision; one accepted effect`,
        withHarness(async (h) => {
          const link = new FakeLink();
          await engine(await h.open(h.bindings.a), link).read(link.href);
          let entered!: () => void;
          const inside = new Promise<void>((r) => (entered = r));
          let resume!: () => void;
          const resumed = new Promise<void>((r) => (resume = r));
          const inner = await h.open(h.bindings.a);
          let paused = false;
          // The first call: its lock is lost (another call is admitted) right after it found no intent.
          const lostLock = overriding(inner, {
            withAnswerLock: (_key, _wait, fn) => fn(),
            loadIntent: async (key) => {
              const found = await inner.loadIntent(key);
              if (!paused) {
                paused = true;
                entered();
                await resumed;
              }
              return found;
            },
          });
          const first = engine(lostLock, link)
            .answer(answerArgs(link))
            .then(
              (r) => r,
              (e: unknown) => e,
            );
          await inside;
          if (loss === 'lost after sending') link.nextSend = 'drop_ack';
          const second = await engine(await h.open(h.bindings.a), link)
            .answer(answerArgs(link))
            .then(
              (r) => r,
              (e: unknown) => e,
            );
          if (loss === 'lost after sending') expect((second as AdapterError).code).toBe('OUTCOME_UNKNOWN');
          resume();
          const resumedResult = (await first) as LinkAnswerResult;
          expect(resumedResult.answer.outcome).toBe('accepted');
          expect(link.events).toHaveLength(1);
          expect(resumedResult.answer.client_event_id).toBe(link.events[0]!.commitment);
          expect(link.sends).toBe(1); // the winner's send; the resumed call found its file instead
          const saved = await inner.loadIntent(
            answerKey(h.bindings.a, linkDigest(TEST_ORIGIN, new URL(link.href).pathname), 1),
          );
          expect(saved?.clientEventId).toBe(link.events[0]!.commitment);
        }),
      );

    // One read, one admission, through the tool, at a private link (the public link's cases are in
    // the connector's own tests): a consumed read admits nothing once its intent is gone.
    it(
      'a read admits one answer: after the intent is purged the identical call sends nothing, and a deliberate new read of the answered link takes none',
      withHarness(async (h) => {
        const link = new FakeLink();
        const store = await h.open(h.bindings.a);
        await engine(store, link).read(link.href);
        expectAccepted(await engine(store, link).answer(answerArgs(link)), h.savesFiles);
        const key = answerKey(h.bindings.a, linkDigest(TEST_ORIGIN, new URL(link.href).pathname), 1);
        await h.purgeIntent(h.bindings.a, key);
        expect(await code(engine(store, link).answer(answerArgs(link)))).toBe('INVALID_ARGUMENTS');
        expect(await inner(store, key)).toBe(false);
        await engine(store, link).read(link.href); // waiting for its sender now
        expect(await code(engine(store, link).answer(answerArgs(link)))).toBe('NOT_ANSWERABLE');
        expect(link.sends).toBe(1);
        expect(link.events).toHaveLength(1);
      }),
    );

    it(
      'a read that crosses an answer’s admission is not saved; reads that cross each other are, and admit one answer',
      withHarness(async (h) => {
        const link = new FakeLink();
        const store = await h.open(h.bindings.a);
        // Two reads at once: both are served and saved (the later one last).
        const [r1, r2] = await Promise.all([
          engine(store, link).read(link.href),
          engine(store, link).read(link.href),
        ]);
        expect([r1.link.state, r2.link.state]).toEqual(['active', 'active']);
        // A read that began before the answer and returns after its admission.
        let release!: () => void;
        const held = new Promise<void>((r) => (release = r));
        let reached!: () => void;
        const asked = new Promise<void>((r) => (reached = r));
        const ops = link.operations();
        const late = new LinkAnswering({
          store,
          links: {
            ...ops,
            read: async (url, signal) => {
              const view = await ops.read(url, signal);
              reached();
              await held;
              return view;
            },
          },
          apiOrigin: API_ORIGIN,
          allowInsecureLocalhost: false,
          diagnostics: () => {},
        })
          .read(link.href)
          .then(
            () => 'read',
            (e: AdapterError) => `${e.code}:${e.retryable}`,
          );
        await asked;
        expectAccepted(await engine(store, link).answer(answerArgs(link)), h.savesFiles);
        const key = answerKey(h.bindings.a, linkDigest(TEST_ORIGIN, new URL(link.href).pathname), 1);
        await h.purgeIntent(h.bindings.a, key);
        release();
        // Changed expectation (the reviewer of #1955's connector side): the crossed read is refused
        // as not retryable (was OUTCOME_UNKNOWN, retryable), so a host does not re-read on its own.
        expect(await late).toBe('NOT_ANSWERABLE:false');
        expect(await code(engine(store, link).answer(answerArgs(link)))).toBe('INVALID_ARGUMENTS');
        expect(link.sends).toBe(1);
      }),
    );

    // The same at a public link, where a re-read would otherwise be a new card: after a crossed read,
    // a host that repeats the read on its own (while the answer's intent lives, as it does long after
    // an answer: a child is purged only with its retention) reads the exchange, not the card; the
    // delayed identical answer that arrives after the child's purge then sends nothing.
    for (const kind of ['address', 'ask'] as const)
      it(
        `a crossed read at a public link (${kind}), repeated by its host, re-arms nothing: the delayed identical answer after the purge sends nothing`,
        withHarness(async (h) => {
          const link = new FakePublicLink(kind);
          const store = await h.open(h.bindings.a);
          await engine(store, link).read(link.href);
          let release!: () => void;
          const held = new Promise<void>((r) => (release = r));
          let reached!: () => void;
          const asked = new Promise<void>((r) => (reached = r));
          const ops = link.operations();
          const late = new LinkAnswering({
            store,
            links: {
              ...ops,
              read: async (url, signal) => {
                const view = await ops.read(url, signal);
                reached();
                await held;
                return view;
              },
            },
            apiOrigin: API_ORIGIN,
            allowInsecureLocalhost: false,
            diagnostics: () => {},
          })
            .read(link.href)
            .then(
              () => undefined,
              (e: AdapterError) => e,
            );
          await asked;
          const args = { link: link.href, revision: 1, action: 'approve', data: { note: 'ok' } };
          expectAccepted(await engine(store, link).answer(args), h.savesFiles);
          release();
          const crossed = await late;
          expect(crossed?.code).toBe('NOT_ANSWERABLE');
          expect(crossed?.retryable).toBe(false);
          // The host repeats the read anyway: it reads the started exchange, never the card.
          const publicReads = link.reads;
          const again = await engine(store, link).read(link.href);
          expect(again.link.start).toBeUndefined();
          expect(link.reads).toBe(publicReads);
          // Later the child is purged; the delayed identical answer arrives.
          const key = answerKey(h.bindings.a, linkDigest(TEST_ORIGIN, new URL(link.href).pathname), 1);
          await h.purgeIntent(h.bindings.a, key);
          const starts = link.starts;
          // Changed expectation (the re-arm case reversed): NOT_ANSWERABLE, not retryable
          // (was INVALID_ARGUMENTS, "Read the link first"): no new read starts it again.
          const delayed = await failure(engine(store, link).answer(args));
          expect([delayed.code, delayed.retryable]).toEqual(['NOT_ANSWERABLE', false]);
          expect(link.starts).toBe(starts);
          expect(link.children.size).toBe(1);
        }),
      );

    // Reversed ("reverse the re-arm test"): "The resolved entry answers
    // where, not whether to start again." After the child's purge, a new read of the public link,
    // made deliberately and after a restart, is served, and it admits no second start: neither the
    // delayed identical answer nor a changed one sends anything, and the refusal is not retryable.
    for (const kind of ['address', 'ask'] as const)
      for (const outcome of ['accepted', 'lost reply'] as const)
        it(
          `a new read of an answered public link (${kind}, ${outcome}) after the child's purge and a restart starts nothing again`,
          withHarness(async (h) => {
            const link = new FakePublicLink(kind);
            const store = await h.open(h.bindings.a);
            await engine(store, link).read(link.href);
            const args = { link: link.href, revision: 1, action: 'approve', data: { note: 'ok' } };
            if (outcome === 'lost reply') {
              link.nextStart = 'drop_ack';
              expect(await code(engine(store, link).answer(args))).toBe('OUTCOME_UNKNOWN');
            } else expectAccepted(await engine(store, link).answer(args), h.savesFiles);
            expect([link.starts, link.children.size]).toEqual([1, 1]);
            const key = answerKey(h.bindings.a, linkDigest(TEST_ORIGIN, new URL(link.href).pathname), 1);
            await h.purgeIntent(h.bindings.a, key);
            const restarted = await h.open(h.bindings.a);
            const reread = await engine(restarted, link).read(link.href);
            expect(reread.link.state).toBe('active');
            expect(link.reads).toBe(2);
            const asked = link.asked.length;
            for (const repeat of [args, { ...args, data: { note: 'other' } }]) {
              const refused = await failure(engine(restarted, link).answer(repeat));
              expect(refused.code).toBe('NOT_ANSWERABLE');
              expect(refused.retryable).toBe(false);
            }
            expect(link.asked.length).toBe(asked);
            expect([link.starts, link.children.size]).toEqual([1, 1]);
            expect(await inner(restarted, key)).toBe(false);
          }),
        );

    it(
      'missing state is never authority: with the intent and the read gone (aged out, or the link purged), or under a revoked grant’s next generation, nothing is sent',
      withHarness(async (h) => {
        const link = new FakeLink();
        const store = await h.open(h.bindings.a);
        await engine(store, link).read(link.href);
        link.nextSend = 'drop_ack';
        expect(await code(engine(store, link).answer(answerArgs(link)))).toBe('OUTCOME_UNKNOWN');
        const digest = linkDigest(TEST_ORIGIN, new URL(link.href).pathname);
        await h.purgeIntent(h.bindings.a, answerKey(h.bindings.a, digest, 1), digest);
        expect(await code(engine(store, link).answer(answerArgs(link)))).toBe('INVALID_ARGUMENTS');
        const revoked = await h.open(h.bindings.aLater);
        expect(await code(engine(revoked, link).answer(answerArgs(link)))).toBe('INVALID_ARGUMENTS');
        expect(link.sends).toBe(1);
        expect(link.events).toHaveLength(1);
      }),
    );

    // One home per inbox address. Sess reads every spelling of
    // the card's family (here: another letter case and hyphens, and the API origin) as its held
    // address; the connector keeps the read and the decision at the deployment's key for it, and
    // decides own addresses from its marks alone, before any request.
    const spellings = (card: FakePublicLink) => ({
      caseHyphen: card.href.replace('/a/chem-', '/a/CHEM'),
      api: card.href.replace(TEST_ORIGIN, API_ORIGIN),
    });
    /** `card`, read and answered by every spelling in `as` (Sess's resolver, as the fixture models it). */
    const resolving = (card: FakePublicLink, as: string[], override: Partial<LinkOperations> = {}) => {
      const ops = card.operations();
      const to = (at: string) => (as.includes(at) ? card.href : at);
      return {
        operations: (): LinkOperations => ({
          ...ops,
          read: (at, signal) => ops.read(to(at), signal),
          send: (at, request, secret, signal) => ops.send(to(at), request, secret, signal),
          keep: (at, secret, signal) => ops.keep(to(at), secret, signal),
          ...override,
        }),
      };
    };
    const spelledArgs = (at: string, data: Record<string, unknown> = { note: 'ok' }) => ({
      link: at,
      revision: 1,
      action: 'approve',
      data: data as never,
    });
    /** The card's home key: the deployment's origin (the apex of the API/apex pair) and its held path. */
    const homeKey = (binding: Binding, card: FakePublicLink) =>
      answerKey(binding, linkDigest(TEST_ORIGIN, new URL(card.href).pathname), 1);
    /** Every effect Sess could show: requests to the card, starts, exchanges, and intents saved. */
    const effects = async (h: AnswerHarness, card: FakePublicLink) => ({
      asked: card.asked.length,
      starts: card.starts,
      children: card.children.size,
      intents: (await h.dump()).match(/"type":"sess\.answer-intent"/g)?.length ?? 0,
    });

    it(
      'every spelling of an inbox address reads and answers at one home: one start, another spelling resumes it, a different answer conflicts',
      withHarness(async (h) => {
        const card = new FakePublicLink('address');
        const { caseHyphen, api } = spellings(card);
        const sess = resolving(card, [caseHyphen, api]);
        const store = await h.open(h.bindings.a);
        for (const at of [card.href, caseHyphen, api])
          expect((await engine(store, sess).read(at)).link.state).toBe('active');
        expectAccepted(await engine(store, sess).answer(spelledArgs(caseHyphen)), h.savesFiles);
        expect([card.starts, card.children.size]).toEqual([1, 1]);
        // After a restart, the identical answer by the API spelling is the same decision.
        const again = await h.open(h.bindings.a);
        const before = card.starts;
        expectAccepted(await engine(again, sess).answer(spelledArgs(api)), h.savesFiles);
        expect(card.starts).toBe(before);
        // A different answer by the literal spelling: a conflict, nothing sent.
        expect(await code(engine(again, sess).answer(spelledArgs(card.href, { note: 'other' })))).toBe(
          'ANSWER_CONFLICT',
        );
        expect(await effects(h, card)).toMatchObject({ starts: before, children: 1, intents: 1 });
        // The spellings are kept as digests only.
        const dump = await h.dump();
        for (const at of [card.href, caseHyphen, api]) expect(dump).not.toContain(new URL(at).pathname);
      }),
    );

    it(
      'a refusal at a spelling whose home is not known yet stands from the step that finds the home: no answer between the two, until a read begun after it',
      withHarness(async (h) => {
        for (const [submissionId, kind] of [undefined, 'weekly-2026-W50'].flatMap((id) =>
          (['unusable', 'refused'] as const).map((k) => [id, k] as const),
        )) {
          const card = new FakePublicLink('address');
          const { caseHyphen } = spellings(card);
          const store = await h.open(h.bindings.a);
          const sess = resolving(card, [caseHyphen]);
          const ops = sess.operations();
          const named = submissionId === undefined ? {} : { submissionId };
          const answer = async () =>
            engine(await h.open(h.bindings.a), sess).answer({ ...spelledArgs(caseHyphen), ...named });
          const promised = () => {
            let done!: () => void;
            const until = new Promise<void>((resolve) => (done = resolve));
            return { until, done };
          };
          const [asked, ended, saved, returned] = [promised(), promised(), promised(), promised()];
          // The first read has asked Sess; its store stops as soon as its save is made.
          const takes = failure(
            engine(
              overriding(store, {
                saveRead: async (...args) => {
                  await store.saveRead(...args);
                  saved.done();
                  await returned.until;
                },
              }),
              resolving(card, [caseHyphen], {
                read: async (at, signal) => {
                  const view = await ops.read(at, signal);
                  asked.done();
                  await ended.until;
                  return view;
                },
              }),
            ).read(caseHyphen, undefined, submissionId),
          );
          await asked.until;
          // Another of the same spelling refuses, and has ended.
          const refuses = resolving(card, [caseHyphen], {
            read: async (at, signal) => {
              if (kind === 'unusable') throw new SessError('protocol', 'Synthetic.');
              return {
                ...(await ops.read(at, signal)),
                answering: { accepting: false, reason: 'synthetic' },
              };
            },
          });
          await engine(store, refuses)
            .read(caseHyphen, undefined, submissionId)
            .catch(() => undefined);
          ended.done();
          await saved.until;
          const sent = () => card.asked.filter((a) => a.op === 'send').length;
          // The home is found and saved, and the read that found it has not returned.
          await failure(answer());
          expect([sent(), card.starts]).toEqual([0, 0]);
          returned.done();
          const crossed = await takes;
          expect([crossed.code, crossed.retryable]).toEqual(['OUTCOME_UNKNOWN', true]);
          await failure(answer());
          expect([sent(), card.starts]).toEqual([0, 0]);
          // One begun after the refusal.
          await engine(store, sess).read(caseHyphen, undefined, submissionId);
          expectAccepted(await answer(), h.savesFiles);
          expect([sent(), card.starts]).toEqual([1, 1]);
        }
      }),
    );

    it(
      'a spelling never read finds no read and sends nothing (a miss is not proof); a lost reply is resolved only at the spelling it was sent to',
      withHarness(async (h) => {
        const card = new FakePublicLink('address');
        const { caseHyphen, api } = spellings(card);
        const sess = resolving(card, [caseHyphen, api]);
        const store = await h.open(h.bindings.a);
        expect(await code(engine(store, sess).answer(spelledArgs(api)))).toBe('INVALID_ARGUMENTS');
        expect(card.asked).toHaveLength(0);
        await engine(store, sess).read(caseHyphen);
        card.nextStart = 'drop_ack';
        expect(await code(engine(store, sess).answer(spelledArgs(caseHyphen)))).toBe('OUTCOME_UNKNOWN');
        expect(card.starts).toBe(1);
        // Another spelling of the same address: its secret is never moved there.
        await engine(store, sess).read(api);
        const before = await effects(h, card);
        const moved = await failure(engine(store, sess).answer(spelledArgs(api)));
        expect([moved.code, moved.retryable]).toEqual(['OUTCOME_UNKNOWN', false]);
        expect(await effects(h, card)).toEqual(before);
        // The spelling it was sent to resolves it: the same exchange, never a second.
        expectAccepted(await engine(store, sess).answer(spelledArgs(caseHyphen)), h.savesFiles);
        expect(card.children.size).toBe(1);
      }),
    );

    for (const outcome of ['accepted', 'lost reply'] as const)
      it(
        `${outcome}: across a purge, a fresh reread, a restart, expiry and revocation, no spelling starts the address again`,
        withHarness(async (h) => {
          const card = new FakePublicLink('address');
          const { caseHyphen, api } = spellings(card);
          const sess = resolving(card, [caseHyphen, api]);
          await engine(await h.open(h.bindings.a), sess).read(card.href);
          if (outcome === 'lost reply') card.nextStart = 'drop_ack';
          const started = engine(await h.open(h.bindings.a), sess).answer(spelledArgs(card.href));
          if (outcome === 'lost reply') expect(await code(started)).toBe('OUTCOME_UNKNOWN');
          else expectAccepted(await started, h.savesFiles);
          // The child's purge: its intent only.
          await h.purgeIntent(h.bindings.a, homeKey(h.bindings.a, card));
          card.children.clear();
          const before = await effects(h, card);
          for (const at of [caseHyphen, api]) {
            const restarted = await h.open(h.bindings.a);
            expect((await engine(restarted, sess).read(at)).link.state).toBe('active');
            const delayed = await failure(engine(await h.open(h.bindings.a), sess).answer(spelledArgs(at)));
            expect([delayed.code, delayed.retryable]).toEqual(['NOT_ANSWERABLE', false]);
          }
          // Expiry: the read aged out too. An answer finds no read; a new read starts nothing.
          const digest = linkDigest(TEST_ORIGIN, new URL(card.href).pathname);
          await h.purgeIntent(h.bindings.a, homeKey(h.bindings.a, card), digest);
          const expired = await h.open(h.bindings.a);
          expect(await code(engine(expired, sess).answer(spelledArgs(caseHyphen)))).toBe('INVALID_ARGUMENTS');
          await engine(expired, sess).read(api);
          expect(await code(engine(expired, sess).answer(spelledArgs(api)))).toBe('NOT_ANSWERABLE');
          // Revocation: the next generation finds nothing of the earlier one's, and sends nothing.
          const revoked = await h.open(h.bindings.aLater);
          expect(await code(engine(revoked, sess).answer(spelledArgs(caseHyphen)))).toBe('INVALID_ARGUMENTS');
          // Three reads of the address in all, and nothing else: no start, exchange or intent.
          expect(await effects(h, card)).toEqual({ ...before, asked: before.asked + 3 });
          expect(card.asked.slice(before.asked).every((a) => a.op === 'read')).toBe(true);
        }),
      );

    it(
      'the original recovery holds with the address unavailable: the identical start and a follow-up go to the exchange without asking the address',
      withHarness(async (h) => {
        const card = new FakePublicLink('address');
        const { caseHyphen } = spellings(card);
        const store = await h.open(h.bindings.a);
        await engine(store, resolving(card, [caseHyphen])).read(caseHyphen);
        expectAccepted(
          await engine(store, resolving(card, [caseHyphen])).answer(spelledArgs(caseHyphen)),
          h.savesFiles,
        );
        const down = () => {
          throw new SessError('transport', 'Sess is unreachable.');
        };
        const ops = card.operations();
        const unavailable = resolving(card, [caseHyphen], {
          read: async (at, signal) => (at === card.href || at === caseHyphen ? down() : ops.read(at, signal)),
          send: async (at, request, secret, signal) =>
            at === card.href || at === caseHyphen ? down() : ops.send(at, request, secret, signal),
        });
        const restarted = await h.open(h.bindings.a);
        const asked = card.asked.length;
        expect((await engine(restarted, unavailable).answer(spelledArgs(caseHyphen))).answer.outcome).toBe(
          'accepted',
        );
        const child = [...card.children.values()][0]!;
        child.askAgain();
        const follow = await engine(restarted, unavailable).read(caseHyphen);
        expect(follow.link).toMatchObject({ state: 'active', revision: 2 });
        expectAccepted(
          await engine(restarted, unavailable).answer({ ...spelledArgs(caseHyphen), revision: 2 }),
          h.savesFiles,
        );
        expect(card.asked.slice(asked).every((a) => a.at === 'private')).toBe(true);
        expect(card.starts).toBe(1);
      }),
    );

    it(
      'simultaneous spellings, with the lock lost, make one start; reads by two spellings at once share one home',
      withHarness(async (h) => {
        const card = new FakePublicLink('address');
        const { caseHyphen, api } = spellings(card);
        const sess = resolving(card, [caseHyphen, api]);
        const store = await h.open(h.bindings.a);
        const reads = await Promise.allSettled([caseHyphen, api].map((at) => engine(store, sess).read(at)));
        for (const r of reads)
          if (r.status === 'rejected') expect((r.reason as AdapterError).code).toBe('OUTCOME_UNKNOWN');
        for (const [i, at] of [caseHyphen, api].entries())
          if (reads[i]!.status === 'rejected') await engine(store, sess).read(at);
        const lockless = overriding(store, { withAnswerLock: (_k, _w, fn) => fn() });
        const results = await Promise.allSettled(
          [caseHyphen, api, caseHyphen].map((at) => engine(lockless, sess).answer(spelledArgs(at))),
        );
        for (const r of results)
          if (r.status === 'rejected') expect((r.reason as AdapterError).code).toBe('OUTCOME_UNKNOWN');
          else expect(r.value.answer.outcome).toBe('accepted');
        expect(card.children.size).toBe(1);
        expect((await effects(h, card)).intents).toBe(1);
        // Why at most two requests and still one effect: only the winner's decision is ever sent
        // (one intent, asserted above), so a second request can only be that decision's identical
        // resend at its own spelling (a loser at the same spelling resuming it as unknown); a loser
        // at another spelling sends nothing (sameWire). The fake starts one exchange per commitment,
        // and one exchange is asserted (children = 1): one accepted effect, not one network attempt.
        expect(card.starts).toBeLessThanOrEqual(2);
      }),
    );

    it(
      'interrupted persistence: a call killed after its read and association were saved is resumed by the next; one killed at its claim sent nothing',
      withHarness(async (h) => {
        const card = new FakePublicLink('address');
        const { caseHyphen } = spellings(card);
        const sess = resolving(card, [caseHyphen]);
        const store = await h.open(h.bindings.a);
        const killed = overriding(store, {
          saveRead: async (r, c, o, a) => {
            await store.saveRead(r, c, o, a);
            throw new Crash('killed after the save');
          },
        });
        await expect(engine(killed, sess).read(caseHyphen)).rejects.toBeInstanceOf(Crash);
        const atClaim = faultyStore(await h.open(h.bindings.a), {
          failSave: (_r, n) => (n === 1 ? 'crash' : undefined),
        });
        await expect(engine(atClaim, sess).answer(spelledArgs(caseHyphen))).rejects.toBeInstanceOf(Crash);
        expect(card.asked.map((a) => a.op)).toEqual(['read']);
        expectAccepted(
          await engine(await h.open(h.bindings.a), sess).answer(spelledArgs(caseHyphen)),
          h.savesFiles,
        );
        expect([card.starts, card.children.size]).toEqual([1, 1]);
      }),
    );

    it(
      'a spelling that now reads as another inbox is not associated anew and saves nothing; its first association keeps its recovery',
      withHarness(async (h) => {
        const card = new FakePublicLink('address');
        const { caseHyphen } = spellings(card);
        const sess = resolving(card, [caseHyphen]);
        const store = await h.open(h.bindings.a);
        await engine(store, sess).read(caseHyphen);
        // Another inbox now holds that spelling exactly (its held path is the spelling's own).
        const ops = card.operations();
        const moved = resolving(card, [caseHyphen], {
          read: async (at, signal) => {
            const view = await ops.read(at === caseHyphen ? card.href : at, signal);
            return at === caseHyphen
              ? { ...view, heldPath: new URL(caseHyphen).pathname.toLowerCase() }
              : view;
          },
        });
        const before = await effects(h, card);
        const refused = await failure(engine(store, moved).read(caseHyphen));
        expect([refused.code, refused.retryable]).toEqual(['NOT_ANSWERABLE', false]);
        // The spelling was only read here, never answered, and its read request did leave: the line says
        // only what is known (the audit after the review of 16 December).
        expect(refused.message).toBe(
          'This address, as spelled here, does not match what this connection already holds for it, so this read was not kept. This call sent no answer. Use the address exactly as you first used it.',
        );
        expect(await effects(h, card)).toEqual({ ...before, asked: before.asked + 1 });
        const home = linkDigest(TEST_ORIGIN, new URL(card.href).pathname);
        const literal = linkDigest(TEST_ORIGIN, new URL(caseHyphen).pathname);
        expect((await store.loadAlias(literal))?.home).toBe(home);
        // The address answered at its home; the first spelling resumes that decision, sending nothing.
        expectAccepted(await engine(store, sess).answer(spelledArgs(card.href)), h.savesFiles);
        const starts = card.starts;
        expectAccepted(await engine(store, sess).answer(spelledArgs(caseHyphen)), h.savesFiles);
        expect([card.starts, card.children.size]).toEqual([starts, 1]);
      }),
    );

    it(
      'a read of an inbox address with no held address, or one of another family, is refused and saves only that',
      withHarness(async (h) => {
        const card = new FakePublicLink('address');
        const ops = card.operations();
        const store = await h.open(h.bindings.a);
        for (const heldPath of [undefined, '/a/other-4b', '/a/Chem-x', `/a/${'x'.repeat(41)}`]) {
          const odd = resolving(card, [], {
            read: async (at, signal) => {
              const { heldPath: _held, ...view } = await ops.read(at, signal);
              return heldPath === undefined ? view : { ...view, heldPath };
            },
          });
          expect(await code(engine(store, odd).read(card.href))).toBe('SESS_PROTOCOL_ERROR');
        }
        expect(await h.dump()).not.toMatch(/"type":"sess\.answer-alias"/);
        expect(
          onlyRefused(await store.loadRead(linkDigest(TEST_ORIGIN, new URL(card.href).pathname)), true),
        ).toBe(true);
      }),
    );

    it(
      'a start sent to one spelling and not resolved is not read or followed through another: refused, not retryable, nothing asked',
      withHarness(async (h) => {
        const card = new FakePublicLink('address');
        const { caseHyphen, api } = spellings(card);
        const sess = resolving(card, [caseHyphen, api]);
        const store = await h.open(h.bindings.a);
        await engine(store, sess).read(caseHyphen);
        await engine(store, sess).read(api);
        card.nextStart = 'drop_ack';
        expect(await code(engine(store, sess).answer(spelledArgs(caseHyphen)))).toBe('OUTCOME_UNKNOWN');
        const before = await effects(h, card);
        for (const call of [
          () => engine(store, sess).read(api),
          () => engine(store, sess).answer({ ...spelledArgs(api), revision: 2 }),
        ]) {
          const refused = await failure(call());
          expect([refused.code, refused.retryable]).toEqual(['OUTCOME_UNKNOWN', false]);
        }
        expect(await effects(h, card)).toEqual(before);
        // At its own spelling it is the unresolved start, which the identical call recovers.
        const own = await failure(engine(store, sess).read(caseHyphen));
        expect([own.code, own.retryable]).toEqual(['OUTCOME_UNKNOWN', true]);
      }),
    );

    // The audit after the review of 16 December: a read refused for crossing says only what crossed it.
    it(
      'a read refused because the stored read moved on says an answer was saved, never that it was saved during this read',
      withHarness(async (h) => {
        const card = new FakePublicLink('address');
        const { caseHyphen } = spellings(card);
        const store = await h.open(h.bindings.a);
        await engine(store, resolving(card, [caseHyphen])).read(card.href);
        // A start Sess refuses: its read is consumed, and the card is read again, not the exchange.
        card.nextStart = { status: 409, code: 'SESSION_REVISION_CONFLICT' };
        await code(engine(store, card).answer(spelledArgs(card.href)));
        // Read A observes the consumed read, then waits inside its request.
        let release!: () => void;
        const held = new Promise<void>((r) => (release = r));
        let inside!: () => void;
        const entered = new Promise<void>((r) => (inside = r));
        const ops = card.operations();
        const slow = resolving(card, [caseHyphen], {
          read: async (at, signal) => {
            const view = await ops.read(at, signal);
            inside();
            await held;
            return view;
          },
        });
        const late = failure(engine(store, slow).read(card.href));
        await entered;
        // Read B, by a spelling not known before it was made, saves the read again (still consumed).
        await engine(store, resolving(card, [caseHyphen])).read(caseHyphen);
        release();
        const refused = await late;
        expect([refused.code, refused.retryable]).toEqual(['NOT_ANSWERABLE', false]);
        // No answer was saved while A was in progress: the line may not say so.
        expect(refused.message).toBe(
          'An answer to this link was saved on this connection, so this read was not kept. This call sent no answer. Read the link again to see where it stands; it is not answered twice.',
        );
      }),
    );

    it(
      'a read that keeps crossing other reads is not said to be crossing an answer being sent',
      withHarness(async (h) => {
        const link = new FakeLink();
        const store = await h.open(h.bindings.a);
        let n = 0;
        const crossing = overriding(store, {
          saveRead: async () => {
            const stale = new Error('stale');
            stale.name = 'AnswerIntentStale';
            throw stale;
          },
          loadRead: async (digest) => {
            const read = await store.loadRead(digest);
            return read && { ...read, readAt: new Date(Date.parse(read.readAt) + ++n).toISOString() };
          },
        });
        await engine(store, link).read(link.href);
        const refused = await failure(engine(crossing, link).read(link.href));
        expect([refused.code, refused.retryable]).toEqual(['OUTCOME_UNKNOWN', true]);
        expect(refused.message).toBe(
          'Other reads of this link were saved while this one was in progress, so it was not kept. This call sent no answer; the same call can be repeated.',
        );
      }),
    );

    // The review of 16 December: the admission fact proves a start was reserved, not that Sess accepted one.
    for (const kind of ['ask', 'address'] as const)
      it(
        `${kind}: a start proven not sent, its records purged, refuses a new start with no claim of a previous answer, and keeps its admission fact`,
        withHarness(async (h) => {
          const card = new FakePublicLink(kind);
          const ops = card.operations();
          const notSent = {
            operations: (): LinkOperations => ({
              ...ops,
              send: async () => {
                throw new SessError('transport', 'not sent', { outcome: 'not_sent' });
              },
            }),
          };
          await engine(await h.open(h.bindings.a), card).read(card.href);
          expect(await code(engine(await h.open(h.bindings.a), notSent).answer(spelledArgs(card.href)))).toBe(
            'SESS_UNAVAILABLE',
          );
          expect(card.starts).toBe(0);
          // The child's records are purged: its intent and its read.
          const digest = linkDigest(TEST_ORIGIN, new URL(card.href).pathname);
          await h.purgeIntent(h.bindings.a, answerKey(h.bindings.a, digest, 1), digest);
          const reopened = await h.open(h.bindings.a);
          expect((await engine(reopened, card).read(card.href)).link.state).toBe('active');
          const asked = card.asked.length;
          const refused = await failure(
            engine(await h.open(h.bindings.a), card).answer(spelledArgs(card.href)),
          );
          expect([refused.code, refused.retryable, refused.message]).toEqual([
            'NOT_ANSWERABLE',
            false,
            'This connection cannot start another exchange from this link. This call sent no answer.',
          ]);
          expect(card.asked.length).toBe(asked);
          expect([card.starts, card.children.size]).toEqual([0, 0]);
          expect(await h.dump()).toContain('"type":"sess.answer-admission"');
        }),
      );

    // "One configured API/apex pair": a link that is not an inbox address has an exact
    // path, so its home is known before any request: the deployment and the path, whichever origin
    // of the pair it is given on. Its secret goes only to the spelling it was made for.
    for (const kind of ['private', 'ask'] as const)
      it(
        `${kind} link: either origin of the pair is one home: one read, one decision, one start; the other spelling sends nothing`,
        withHarness(async (h) => {
          const store = await h.open(h.bindings.a);
          if (kind === 'private') {
            const link = new FakeLink();
            const api = link.href.replace(TEST_ORIGIN, API_ORIGIN);
            const ops = link.operations();
            const to = (at: string) => (at === api ? link.href : at);
            const sess = {
              operations: (): LinkOperations => ({
                ...ops,
                read: (at, signal) => ops.read(to(at), signal),
                send: (at, request, secret, signal) => ops.send(to(at), request, secret, signal),
                keep: (at, secret, signal) => ops.keep(to(at), secret, signal),
              }),
            };
            await engine(store, sess).read(link.href);
            // The read made on one origin is the read the other answers on.
            link.nextSend = 'drop_ack';
            expect(await code(engine(store, sess).answer({ ...answerArgs(link), link: api }))).toBe(
              'OUTCOME_UNKNOWN',
            );
            const sends = link.sends;
            const keeps = link.keeps;
            const moved = await failure(engine(store, sess).answer(answerArgs(link)));
            expect([moved.code, moved.retryable]).toEqual(['OUTCOME_UNKNOWN', false]);
            // A private link, not an address: the line names neither (the audit after the review of 16 December).
            expect(moved.message).toBe(
              'This answer was begun with this link spelled differently, and it can be finished only through that spelling. Call again with the link spelled exactly as it was then. This call sent no answer.',
            );
            expect([link.sends, link.keeps]).toEqual([sends, keeps]);
            expectAccepted(
              await engine(store, sess).answer({ ...answerArgs(link), link: api }),
              h.savesFiles,
            );
            expect(link.events).toHaveLength(1);
            return;
          }
          const card = new FakePublicLink('ask');
          const api = card.href.replace(TEST_ORIGIN, API_ORIGIN);
          const sess = resolving(card, [api]);
          // Read on the API origin, answered on the apex (where the fixture's exchanges are): one home.
          await engine(store, sess).read(api);
          expectAccepted(await engine(store, sess).answer(spelledArgs(card.href)), h.savesFiles);
          const before = await effects(h, card);
          // The identical answer on the API origin is the same decision, found before any request.
          expectAccepted(await engine(store, sess).answer(spelledArgs(api)), h.savesFiles);
          expect(await code(engine(store, sess).answer(spelledArgs(api, { note: 'other' })))).toBe(
            'ANSWER_CONFLICT',
          );
          expect({ ...(await effects(h, card)), asked: before.asked }).toEqual(before);
          expect(card.asked.slice(before.asked).every((a) => a.at === 'private')).toBe(true);
        }),
      );

    // Own inbox addresses, decided before any request from this authority's marks.
    const address = (store: AnswerStore, path: string, resolution?: OwnAddressResolution) =>
      store.markOwnLink({
        schema: 1,
        type: 'sess.own-link',
        key: ownLinkKey(store.binding, ownLinkDigest(path)),
        binding: store.binding,
        linkDigest: ownLinkDigest(path),
        kind: 'address',
        ...(resolution ? { resolution } : {}),
        createdAt: new Date().toISOString(),
      });

    it(
      'own addresses: an exact own spelling and an unmatched spelling the own inbox wins are refused before any request; one another inbox holds exactly is read',
      withHarness(async (h) => {
        const card = new FakePublicLink('address');
        const held = new URL(card.href).pathname; // someone else's inbox: /a/chem-<hex>
        const name = held.slice('/a/'.length);
        const mine = `/a/${name.replace('-', '')}`; // this authority's inbox of the same family
        const store = await h.open(h.bindings.a);
        const family = ownFamilyDigest(name);
        // This authority's inbox wins the family's fallback; the card's spelling has its own holder.
        await address(store, mine, { family, otherExact: [ownLinkDigest(held)], fallback: true });
        const at = (path: string) => `${TEST_ORIGIN}${path}`;
        const unmatched = at(`/a/${name.slice(0, 2)}-${name.slice(2).replace('-', '')}`);
        const sess = resolving(card, [unmatched, at(mine.toUpperCase().replace('/A/', '/a/'))]);
        for (const own of [at(mine), at(mine.toUpperCase().replace('/A/', '/a/')), unmatched]) {
          expect(await code(engine(store, sess).read(own))).toBe('NOT_ANSWERABLE');
          expect(await code(engine(store, sess).answer(spelledArgs(own)))).toBe('NOT_ANSWERABLE');
        }
        expect(card.asked).toHaveLength(0);
        // The card's exact spelling is another inbox's: read and answered.
        expect((await engine(store, sess).read(card.href)).link.state).toBe('active');
        expectAccepted(await engine(store, sess).answer(spelledArgs(card.href)), h.savesFiles);
        // Without the fallback, an unmatched spelling is not this authority's either.
        const other = await h.open(h.bindings.b);
        await address(other, mine, { family, otherExact: [ownLinkDigest(held)], fallback: false });
        expect((await engine(other, sess).read(unmatched)).link.state).toBe('active');
      }),
    );

    it(
      'a digest-only address mark refuses, as uncertain, every inbox address it cannot exclude, before any request; private links, Asks and other authorities are not blocked, and a resolution lifts it',
      withHarness(async (h) => {
        const card = new FakePublicLink('address');
        const held = new URL(card.href).pathname;
        const name = held.slice('/a/'.length);
        const store = await h.open(h.bindings.a);
        await address(store, '/a/legacy-inbox'); // as 0.10 marked it: no resolution
        const sess = resolving(card, []);
        const refused = await failure(engine(store, sess).read(card.href));
        expect(refused.code).toBe('NOT_ANSWERABLE');
        expect(refused.message).not.toBe(ANSWER_MESSAGES.ownLink); // uncertain, not "a link you created"
        expect(card.asked).toHaveLength(0);
        // Not blocked: a private link, an Ask's link, another authority.
        const privateLink = new FakeLink();
        expect((await engine(store, privateLink).read(privateLink.href)).link.state).toBe('active');
        const ask = new FakePublicLink('ask');
        expect((await engine(store, ask).read(ask.href)).link.state).toBe('active');
        expect((await engine(await h.open(h.bindings.b), sess).read(card.href)).link.state).toBe('active');
        // An own inbox of the card's family, enriched, shows the card's spelling has another holder.
        const family = ownFamilyDigest(name);
        await address(store, `/a/${name.replace('-', '')}`, {
          family,
          otherExact: [ownLinkDigest(held)],
          fallback: false,
        });
        expect((await engine(store, sess).read(card.href)).link.state).toBe('active');
        // Enriching the old mark by an owner operation lifts the uncertainty for every family.
        const next = new FakePublicLink('address');
        expect(await code(engine(store, next).read(next.href))).toBe('NOT_ANSWERABLE');
        await address(store, '/a/legacy-inbox', {
          family: ownFamilyDigest('legacy-inbox'),
          otherExact: [],
          fallback: true,
        });
        expect((await engine(store, next).read(next.href)).link.state).toBe('active');
        // A later mark without one never makes it digest-only again.
        await address(store, '/a/legacy-inbox');
        expect((await store.ownAddresses(ownFamilyDigest('legacy-inbox'))).digestOnly).toBe(false);
      }),
    );
  });
  // Named inbox submissions (submission_id), on the same store.
  submissionScenarios(label, makeHarness, { describe, it, expect });
}

/** True when `store` still holds an intent at `key`. */
async function inner(store: AnswerStore, key: string): Promise<boolean> {
  return (await store.loadIntent(key)) !== undefined;
}

/** `store` with some of its methods replaced (the rest pass through, bound to it). */
function overriding(store: AnswerStore, replaced: Partial<AnswerStore>): AnswerStore {
  const out: AnswerStore = {
    binding: store.binding,
    loadRead: (d) => store.loadRead(d),
    saveRead: (r, c, o, a) => store.saveRead(r, c, o, a),
    loadAlias: (d) => store.loadAlias(d),
    loadIntent: (k) => store.loadIntent(k),
    claimIntent: (r, c) => store.claimIntent(r, c),
    updateIntent: (r, e, c) => store.updateIntent(r, e, c),
    withAnswerLock: (k, w, fn) => store.withAnswerLock(k, w, fn),
    markOwnLink: (r, place) => store.markOwnLink(r, place),
    hasOwnLink: (d) => store.hasOwnLink(d),
    ownAddresses: (f) => store.ownAddresses(f),
    reserveOwnLink: () => store.reserveOwnLink(),
    releaseOwnLink: (place) => store.releaseOwnLink(place),
    ...replaced,
  };
  if (store.saveFile && !out.saveFile) out.saveFile = (k, t) => store.saveFile!(k, t);
  return out;
}
