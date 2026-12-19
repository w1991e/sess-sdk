// Named inbox submissions (sess_answer's submission_id) on the local store: its bound on the answer
// records it keeps, settled markers included, with room kept for recovery; and the argument's form.
// The scenarios on both stores are in src/testing/submissions.ts (run by tests/answer.test.ts).
import { readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { LinkAnswering } from '../src/answer.js';
import { ProfileAnswerStore, SUBMISSION_ID } from '../src/answer-store.js';
import { UNSIGNED_FIELD_LINES, UNSIGNED_MESSAGES } from '../src/answer-words.js';
import type { ProfileBinding } from '../src/store.js';
import { ANSWER_TOOL } from '../src/tools.js';
import { parseAnswerArgs } from '../src/validate.js';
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
        message: UNSIGNED_MESSAGES.answerRecordsFull(10),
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

describe('sess_answer submission_id argument', () => {
  it('is optional, opaque and bounded, and never echoed in a refusal', () => {
    expect(parseAnswerArgs({ link: 'x' })).toEqual({ kind: 'read', link: 'x' });
    expect(parseAnswerArgs({ link: 'x', submission_id: 'weekly-2026-W51' })).toEqual({
      kind: 'read',
      link: 'x',
      submissionId: 'weekly-2026-W51',
    });
    expect(
      parseAnswerArgs({ link: 'x', revision: 1, action: 'approve', data: {}, submission_id: 'a:b.c_d-1' }),
    ).toMatchObject({ kind: 'answer', submissionId: 'a:b.c_d-1' });
    expect(parseAnswerArgs({ link: 'x', submission_id: 'a'.repeat(64) })).toMatchObject({
      submissionId: 'a'.repeat(64),
    });
    for (const bad of ['', ' lead', '-lead', 'a'.repeat(65), 'has space', 'émoji', 'a/b', 7]) {
      let error: unknown;
      try {
        parseAnswerArgs({ link: 'x', submission_id: bad });
      } catch (e) {
        error = e;
      }
      expect(error).toMatchObject({
        code: 'INVALID_ARGUMENTS',
        message: 'submission_id: has an invalid format',
      });
    }
    expect(ANSWER_TOOL.inputSchema.properties.submission_id).toEqual({
      type: 'string',
      minLength: 1,
      maxLength: 64,
      pattern: SUBMISSION_ID.source,
      description: UNSIGNED_FIELD_LINES.submission_id,
    });
    expect(ANSWER_TOOL.inputSchema.required).toEqual(['link']);
  });
});
