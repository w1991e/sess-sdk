// Named inbox submissions (sess_answer's submission_id) on the local store: its bound on the answer
// records it keeps, settled markers included, with room kept for recovery; and the argument's form.
// The scenarios on both stores are in src/testing/submissions.ts (run by tests/answer.test.ts).
import { readdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { LinkAnswering } from '../src/answer.js';
import {
  ANSWER_RECOVERY_HEADROOM,
  MAX_ANSWER_RECORDS,
  ProfileAnswerStore,
  SUBMISSION_ID,
} from '../src/answer-store.js';
import { STORE_FULL_MESSAGES, UNSIGNED_FIELD_LINES, UNSIGNED_MESSAGES } from '../src/answer-words.js';
import type { ProfileBinding } from '../src/store.js';
import { ANSWER_TOOL, READ_LINK_TOOL } from '../src/tools.js';
import { parseAnswerArgs, parseReadLinkArgs } from '../src/validate.js';
import { API_ORIGIN, FakePublicLink } from './answer-fakes.js';
import { tempDir } from './helpers.js';

const DAY = 86_400_000;
const binding: ProfileBinding = {
  profile: 'default',
  origin: API_ORIGIN,
  credentialGeneration: `cg1_${'genone'.padEnd(22, 'x')}`,
};

describe('the local store bounds the answer records it keeps, named submissions included', () => {
  it('refuses new work at the bound before anything is sent, recovers what it holds, reads a started exchange in the headroom, and frees only what has aged out', async () => {
    const dir = tempDir();
    try {
      let t = Date.parse('2026-12-14T12:00:00.000Z');
      const now = () => new Date(t);
      const card = new FakePublicLink('address');
      const engine = async () => {
        const answering = new LinkAnswering({
          store: await ProfileAnswerStore.open(dir.path, 'default', binding, now, undefined, {
            max: 10,
            headroom: 2,
          }),
          links: card.operations(),
          apiOrigin: API_ORIGIN,
          allowInsecureLocalhost: false,
          diagnostics: () => {},
          now,
        });
        // An inbox address: a read is a read and an answer an answer (never an agent's start or run).
        return {
          read: async (raw: string, signal: AbortSignal | undefined, id: string) => {
            const result = await answering.read(raw, signal, id);
            if (!('link' in result)) throw new Error('expected a read');
            return result;
          },
          answer: async (a: ReturnType<typeof args>) => {
            const result = await answering.answer(a);
            if (!('answer' in result)) throw new Error('expected an answer');
            return result;
          },
        };
      };
      const args = (id: string) => ({
        link: card.href,
        revision: 1,
        action: 'approve',
        data: { note: 'w' },
        submissionId: id,
      });
      // A: its read, start, fact and the inbox's fact (4); B: read, start, fact (7); C's read (8).
      for (const id of ['A', 'B']) {
        await (await engine()).read(card.href, undefined, id);
        expect((await (await engine()).answer(args(id))).answer.outcome).toBe('accepted');
      }
      await (await engine()).read(card.href, undefined, 'C');
      expect(await (await engine()).answer(args('C')).catch((e: unknown) => e)).toMatchObject({
        code: 'STATE_STORE_FULL',
        message: STORE_FULL_MESSAGES.answerRecordsFull(8, 10),
      });
      expect(card.starts).toBe(2);
      // A new submission's first read is new work too.
      expect(await (await engine()).read(card.href, undefined, 'D').catch((e: unknown) => e)).toMatchObject({
        code: 'STATE_STORE_FULL',
      });
      // What it holds is recovered: the identical A, and A's exchange read in the headroom.
      expect((await (await engine()).answer(args('A'))).answer.outcome).toBe('accepted');
      expect((await (await engine()).read(card.href, undefined, 'A')).link.start).toBeUndefined();
      expect(card.starts).toBe(2);
      // Past the retention, the reads and the settled intents go; the admission facts stay.
      t += 31 * DAY;
      await (await engine()).read(card.href, undefined, 'C');
      expect((await (await engine()).answer(args('C'))).answer.outcome).toBe('accepted');
      const answers = join(dir.path, 'profiles', 'default', 'answers');
      expect((await readdir(join(answers, 'admitted'))).filter((n) => n.endsWith('.json'))).toHaveLength(4);
      // A, its record aged out: spent, nothing sent, whatever a new read shows.
      await (await engine()).read(card.href, undefined, 'A');
      expect(await (await engine()).answer(args('A')).catch((e: unknown) => e)).toMatchObject({
        code: 'NOT_ANSWERABLE',
        message: UNSIGNED_MESSAGES.submissionSpent,
      });
      expect(card.children.size).toBe(3);
      // No association per occurrence: the card's own spelling needs none at all.
      expect(await readdir(join(answers, 'aliases'))).toHaveLength(0);
    } finally {
      dir.cleanup();
    }
  });
});

// The local capacity rule: an absolute bound per profile (20,000), of which the last
// part (1,000) only a private link's new read, which serves recovery, may use. New work must fit
// within the admission threshold (19,000) with every record it adds, not merely start below it.
// Scaled down here through the store's test seam: bound 10, headroom 2, threshold 8.
describe('the local store’s admission threshold and absolute bound', () => {
  const MAX = 10;
  const HEADROOM = 2;
  const THRESHOLD = MAX - HEADROOM;
  const answersOf = (root: string) => join(root, 'profiles', 'default', 'answers');
  /** Every answer record kept, as the store counts them (by name, every directory it bounds). */
  const kept = async (root: string) => {
    let n = 0;
    for (const [dir, form] of [
      ['intents', /^sa_[A-Za-z0-9_-]{43}\.json$/],
      ['reads', /^sr_[A-Za-z0-9_-]{43}\.json$/],
      ['admitted', /^sa_[A-Za-z0-9_-]{43}\.json$/],
      ['aliases', /^sl_[A-Za-z0-9_-]{43}\.json$/],
    ] as const)
      n += (await readdir(join(answersOf(root), dir))).filter((f) => form.test(f)).length;
    return n;
  };
  /** A record this version cannot read: kept for inspection and counted, never removed. */
  const filler = async (root: string, i: number) =>
    writeFile(join(answersOf(root), 'reads', `sr_${String(i).padStart(43, 'f')}.json`), '{', { mode: 0o600 });
  const unfill = async (root: string, i: number) =>
    rm(join(answersOf(root), 'reads', `sr_${String(i).padStart(43, 'f')}.json`));

  function setup() {
    const records = { max: MAX, headroom: HEADROOM };
    const dir = tempDir();
    let t = Date.parse('2026-12-19T06:30:00.000Z');
    const now = () => new Date(t);
    const later = (ms: number) => {
      t += ms;
    };
    const card = new FakePublicLink('address');
    // Each call opens the profile again, as a restarted server would: nothing is held in memory.
    const engine = async (bound = records) =>
      new LinkAnswering({
        store: await ProfileAnswerStore.open(dir.path, 'default', binding, now, undefined, bound),
        links: card.operations(),
        apiOrigin: API_ORIGIN,
        allowInsecureLocalhost: false,
        diagnostics: () => {},
        now,
      });
    const read = async (id?: string, bound?: { max: number; headroom: number }) => {
      const r = await (await engine(bound)).read(card.href, undefined, id);
      if (!('link' in r)) throw new Error('expected a read');
      return r.link;
    };
    const answer = async (id: string, bound?: { max: number; headroom: number }) => {
      const r = await (
        await engine(bound)
      ).answer({ link: card.href, revision: 1, action: 'approve', data: { note: 'w' }, submissionId: id });
      if (!('answer' in r)) throw new Error('expected an answer');
      return r.answer;
    };
    return { dir, card, read, answer, later };
  }
  const refusal = (e: unknown) => [(e as { code?: string }).code, (e as Error).message];
  const full = ['STATE_STORE_FULL', STORE_FULL_MESSAGES.answerRecordsFull(THRESHOLD, MAX)];
  const ceiling = ['STATE_STORE_FULL', STORE_FULL_MESSAGES.answerRecordsCeiling(MAX)];

  it('crossing the threshold: one record below it takes a one-record read, never a two-record answer; recovery reads use the rest up to the bound, and at the bound are refused in their own words', async () => {
    const { dir, card, read, answer } = setup();
    try {
      // A: its read, start, fact and the inbox's fact (4); B, C, D: their reads (7: one below).
      await read('A');
      expect((await answer('A')).outcome).toBe('accepted');
      for (const id of ['B', 'C', 'D']) await read(id);
      expect(await kept(dir.path)).toBe(THRESHOLD - 1);
      // B's answer adds two records (its start and its fact): past the threshold, refused whole.
      expect(refusal(await answer('B').catch((e: unknown) => e))).toEqual(full);
      expect(await kept(dir.path)).toBe(THRESHOLD - 1);
      expect(card.starts).toBe(1);
      // A one-record read fits exactly.
      await read('E');
      expect(await kept(dir.path)).toBe(THRESHOLD);
      // At the threshold, new work is refused, a read of a new submission included.
      expect(refusal(await read('F').catch((e: unknown) => e))).toEqual(full);
      expect(refusal(await answer('C').catch((e: unknown) => e))).toEqual(full);
      expect(await kept(dir.path)).toBe(THRESHOLD);
      // What it holds is recovered with no new record: the identical answer A.
      expect((await answer('A')).outcome).toBe('accepted');
      expect(card.starts).toBe(1);
      // Two records nobody can read take the profile to its bound.
      await filler(dir.path, 1);
      await filler(dir.path, 2);
      expect(await kept(dir.path)).toBe(MAX);
      // At the bound, even A's exchange's first read (a private link's: recovery) is refused.
      expect(refusal(await read('A').catch((e: unknown) => e))).toEqual(ceiling);
      expect(await kept(dir.path)).toBe(MAX);
      // One place free between threshold and bound: that read is kept, and the bound is reached.
      await unfill(dir.path, 2);
      expect((await read('A')).start).toBeUndefined();
      expect(await kept(dir.path)).toBe(MAX);
      // Read again at the bound: it adds nothing, so it is never refused.
      expect((await read('A')).start).toBeUndefined();
      expect((await answer('A')).outcome).toBe('accepted');
      expect(await kept(dir.path)).toBe(MAX);
      // Nothing was evicted for any of it, and nothing was started twice.
      expect((await readdir(join(answersOf(dir.path), 'admitted'))).length).toBe(2);
      expect([card.starts, card.children.size]).toEqual([1, 1]);
    } finally {
      dir.cleanup();
    }
  });

  it('concurrent admission at the threshold: of two new reads for one last place, exactly one is kept', async () => {
    const { dir, read, answer } = setup();
    try {
      await read('A');
      await answer('A');
      for (const id of ['B', 'C', 'D']) await read(id);
      expect(await kept(dir.path)).toBe(THRESHOLD - 1);
      const results = await Promise.allSettled([read('X'), read('Y')]);
      expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
      const rejected = results.filter((r): r is PromiseRejectedResult => r.status === 'rejected');
      expect(rejected.map((r) => refusal(r.reason))).toEqual([full]);
      expect(await kept(dir.path)).toBe(THRESHOLD);
      // Two answers for one last place of two: neither fits, neither is sent.
      const answers = await Promise.allSettled([answer('B'), answer('C')]);
      expect(answers.every((r) => r.status === 'rejected')).toBe(true);
    } finally {
      dir.cleanup();
    }
  });

  it('a profile already past the threshold or at the bound (as a version without the bound left it) opens with every record, recovers where there is room, and takes no new work', async () => {
    // Made with no effective bound, as 0.11.x kept records, then opened under the bound.
    const loose = { max: 1_000, headroom: 0 };
    const { dir, card, read, answer } = setup();
    try {
      // A and B started (4 + 3), C read (8), two unreadable records (10): at the bound of 10.
      await read('A', loose);
      await answer('A', loose);
      await read('B', loose);
      await answer('B', loose);
      await read('C', loose);
      await filler(dir.path, 1);
      await filler(dir.path, 2);
      expect(await kept(dir.path)).toBe(MAX);
      // Under the bound: new work is refused, nothing is removed.
      expect(refusal(await read('D').catch((e: unknown) => e))).toEqual(full);
      expect(refusal(await answer('C').catch((e: unknown) => e))).toEqual(full);
      // Recovery of what it holds needs no record and is made: the identical answers.
      expect((await answer('A')).outcome).toBe('accepted');
      expect((await answer('B')).outcome).toBe('accepted');
      // A started exchange's first read needs one record: refused at the bound, in its own words.
      expect(refusal(await read('A').catch((e: unknown) => e))).toEqual(ceiling);
      expect(await kept(dir.path)).toBe(MAX);
      // Past the bound (12 here): it opens and keeps all; still nothing new, nothing evicted.
      await filler(dir.path, 3);
      await filler(dir.path, 4);
      expect(refusal(await read('A').catch((e: unknown) => e))).toEqual(ceiling);
      expect((await answer('B')).outcome).toBe('accepted');
      expect(await kept(dir.path)).toBe(MAX + 2);
      // Below the bound again (between threshold and bound): the recovery read is made, new work not.
      for (const i of [1, 2, 3, 4]) await unfill(dir.path, i);
      expect(await kept(dir.path)).toBe(THRESHOLD);
      expect((await read('A')).start).toBeUndefined();
      expect((await read('B')).start).toBeUndefined();
      expect(await kept(dir.path)).toBe(MAX);
      expect(refusal(await read('D').catch((e: unknown) => e))).toEqual(full);
      expect([card.starts, card.children.size]).toEqual([2, 2]);
    } finally {
      dir.cleanup();
    }
  });

  // A named start whose intent aged out with neither admission fact beside it (a crash, or a version
  // that wrote none, left it so): the prune replaces the intent by the two facts, one record more.
  // The facts are written before the intent goes, so the conversion needs room for every fact it
  // writes at once; without it the intent is kept as it is, and with it, it converts.
  const intentsOf = async (root: string) =>
    (await readdir(join(answersOf(root), 'intents'))).filter((n) => n.endsWith('.json'));
  const factsIn = async (admitted: string) => (await readdir(admitted)).filter((n) => n.endsWith('.json'));
  async function agedOutWithoutFacts(fillers: number, only?: 'inbox') {
    const s = setup();
    await s.read('A');
    expect((await s.answer('A')).outcome).toBe('accepted');
    const admitted = join(answersOf(s.dir.path), 'admitted');
    const facts = await factsIn(admitted);
    expect(facts).toHaveLength(2); // the start's fact and its inbox's
    // The start's fact is named as its intent is; `only: 'inbox'` removes the inbox's alone.
    const [intent] = await intentsOf(s.dir.path);
    for (const name of facts) if (only === undefined || name !== intent) await rm(join(admitted, name));
    // Its read and its intent (2), the fact left if any, and records nobody can read (never
    // removed) up to `fillers`.
    for (let i = 1; i <= fillers; i++) await filler(s.dir.path, i);
    expect(await kept(s.dir.path)).toBe(2 + (only ? 1 : 0) + fillers);
    s.later(31 * DAY);
    return { ...s, admitted };
  }

  it('an aged-out named intent missing both admission facts, pruned at the bound, is kept as it is: nothing lost, the bound never passed', async () => {
    const { dir, card, read, answer, admitted } = await agedOutWithoutFacts(MAX - 2);
    try {
      expect(await kept(dir.path)).toBe(MAX);
      const intents = await intentsOf(dir.path);
      expect(intents).toHaveLength(1);
      // New work at the bound prunes first. Converting would make MAX + 1: the intent is kept, not
      // converted, and no fact is written; only the aged-out read goes. The new read still does not
      // fit (MAX - 1 is past the threshold), so it is refused and nothing is sent.
      expect(refusal(await read('D').catch((e: unknown) => e))).toEqual(full);
      expect(await intentsOf(dir.path)).toEqual(intents);
      expect(await factsIn(admitted)).toEqual([]);
      expect(await kept(dir.path)).toBe(MAX - 1);
      // Nothing is lost: the kept intent recovers the identical answer, and nothing is sent again.
      expect((await answer('A')).outcome).toBe('accepted');
      expect([card.starts, card.children.size]).toEqual([1, 1]);
      expect(await kept(dir.path)).toBeLessThanOrEqual(MAX);
    } finally {
      dir.cleanup();
    }
  });

  // The facts are written before the intent is removed, so for a moment the profile holds both: a
  // crash there must leave it within the bound. One record below the bound there is no room for two
  // facts at once, so the intent is kept; at the bound there is none for even one.
  it('one record below the bound, an aged-out named intent missing both facts is kept, never converted past the bound', async () => {
    const { dir, card, read, admitted } = await agedOutWithoutFacts(MAX - 3);
    try {
      expect(await kept(dir.path)).toBe(MAX - 1);
      const intents = await intentsOf(dir.path);
      expect(intents).toHaveLength(1);
      // Converting would hold MAX + 1 until the intent went: the intent is kept and no fact is
      // written; only the aged-out read goes. The new read does not fit the threshold: refused.
      expect(refusal(await read('D').catch((e: unknown) => e))).toEqual(full);
      expect(await intentsOf(dir.path)).toEqual(intents);
      expect(await factsIn(admitted)).toEqual([]);
      expect(await kept(dir.path)).toBe(MAX - 2);
      // The next prune has the room: the intent becomes its two facts, the bound never passed.
      expect(refusal(await read('D').catch((e: unknown) => e))).toEqual(full);
      expect(await intentsOf(dir.path)).toEqual([]);
      expect(await factsIn(admitted)).toHaveLength(2);
      expect(await kept(dir.path)).toBe(MAX - 1);
      expect([card.starts, card.children.size]).toEqual([1, 1]);
    } finally {
      dir.cleanup();
    }
  });

  it('at the bound, an aged-out named intent missing only its inbox’s fact is kept, never converted past the bound', async () => {
    const { dir, card, read, answer, admitted } = await agedOutWithoutFacts(MAX - 3, 'inbox');
    try {
      expect(await kept(dir.path)).toBe(MAX);
      const intents = await intentsOf(dir.path);
      const facts = await factsIn(admitted);
      expect(facts).toEqual(intents); // the start's fact alone
      expect(refusal(await read('D').catch((e: unknown) => e))).toEqual(full);
      expect(await intentsOf(dir.path)).toEqual(intents);
      expect(await factsIn(admitted)).toEqual(facts);
      expect(await kept(dir.path)).toBe(MAX - 1);
      // Nothing is lost: the kept intent recovers the identical answer, and nothing is sent again.
      expect((await answer('A')).outcome).toBe('accepted');
      expect([card.starts, card.children.size]).toEqual([1, 1]);
      expect(await kept(dir.path)).toBeLessThanOrEqual(MAX);
    } finally {
      dir.cleanup();
    }
  });

  it('the same prune below the bound converts the intent into its two admission facts, as before', async () => {
    const { dir, card, read, answer, admitted } = await agedOutWithoutFacts(MAX - 4);
    try {
      expect(await kept(dir.path)).toBe(MAX - 2);
      // Room for the one record more: the intent becomes its two facts; the aged-out read goes.
      expect(refusal(await read('D').catch((e: unknown) => e))).toEqual(full);
      expect(await intentsOf(dir.path)).toEqual([]);
      expect(await factsIn(admitted)).toHaveLength(2);
      expect(await kept(dir.path)).toBe(MAX - 2);
      // The start is remembered: given room for a new read of A, A is spent and nothing is sent again.
      await unfill(dir.path, 1);
      await read('A');
      expect(await answer('A').catch((e: unknown) => e)).toMatchObject({
        code: 'NOT_ANSWERABLE',
        message: UNSIGNED_MESSAGES.submissionSpent,
      });
      expect([card.starts, card.children.size]).toEqual([1, 1]);
      expect(await kept(dir.path)).toBeLessThanOrEqual(MAX);
    } finally {
      dir.cleanup();
    }
  });

  it('the shipped bound is 20,000 with 1,000 for recovery, and its words say both numbers', () => {
    expect([MAX_ANSWER_RECORDS, ANSWER_RECOVERY_HEADROOM]).toEqual([20_000, 1_000]);
    const line = STORE_FULL_MESSAGES.answerRecordsFull(19_000, 20_000);
    expect(line).toContain('20,000');
    expect(line).toContain('19,000');
    const ceiling = STORE_FULL_MESSAGES.answerRecordsCeiling(20_000);
    expect(ceiling).toContain('20,000');
    // Neither says nothing was read (a read may have been made), nor promises removal by age.
    for (const words of [line, ceiling]) expect(words).not.toMatch(/nothing (was )?read|30|days/i);
    // Changed expectation: each speaks of this call alone, for an earlier call's answer may stand.
    // The first already did ("This call did not fit, so …"); the second said "no answer was sent".
    expect(line).toMatch(/ This call did not fit, so nothing new was kept and no answer was sent\.$/);
    expect(ceiling).toMatch(/ Nothing new was kept, and this call sent no answer\.$/);
  });
});

describe('sess_answer submission_id argument', () => {
  it('is optional, opaque and bounded, and never echoed in a refusal', () => {
    // sess-mcp-tools/13: the read is sess_read_link's (parseReadLinkArgs), the answer sess_answer's.
    expect(parseReadLinkArgs({ link: 'x' })).toEqual({ kind: 'read', link: 'x' });
    expect(parseReadLinkArgs({ link: 'x', submission_id: 'weekly-2026-W51' })).toEqual({
      kind: 'read',
      link: 'x',
      submissionId: 'weekly-2026-W51',
    });
    expect(
      parseAnswerArgs({ link: 'x', revision: 1, action: 'approve', data: {}, submission_id: 'a:b.c_d-1' }),
    ).toMatchObject({ kind: 'answer', submissionId: 'a:b.c_d-1' });
    expect(parseReadLinkArgs({ link: 'x', submission_id: 'a'.repeat(64) })).toMatchObject({
      submissionId: 'a'.repeat(64),
    });
    for (const bad of ['', ' lead', '-lead', 'a'.repeat(65), 'has space', 'émoji', 'a/b', 7]) {
      for (const parse of [
        () => parseReadLinkArgs({ link: 'x', submission_id: bad }),
        () => parseAnswerArgs({ link: 'x', revision: 1, action: 'approve', data: {}, submission_id: bad }),
      ]) {
        let error: unknown;
        try {
          parse();
        } catch (e) {
          error = e;
        }
        expect(error).toMatchObject({
          code: 'INVALID_ARGUMENTS',
          message: 'submission_id: has an invalid format',
        });
      }
    }
    expect(ANSWER_TOOL.inputSchema.properties.submission_id).toEqual({
      type: 'string',
      minLength: 1,
      maxLength: 64,
      pattern: SUBMISSION_ID.source,
      description: UNSIGNED_FIELD_LINES.submission_id,
    });
    // Changed expectation (sess-mcp-tools/13): sess_answer only answers, so it needs all four;
    // sess_read_link takes the link alone, with the same submission_id.
    expect(ANSWER_TOOL.inputSchema.required).toEqual(['link', 'revision', 'action', 'data']);
    expect(READ_LINK_TOOL.inputSchema.required).toEqual(['link']);
    expect(READ_LINK_TOOL.inputSchema.properties.submission_id).toEqual(
      ANSWER_TOOL.inputSchema.properties.submission_id,
    );
  });
});
