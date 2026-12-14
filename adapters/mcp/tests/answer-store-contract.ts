// The answer store's contract (src/answer-store.ts, AnswerStore), for any implementation: the
// local profile store, the test's hosted-style store, and the Sess runtime's hosted store. Run it
// with a harness that opens views for two authorities and a later generation of the first.
import { describe, expect, it } from 'vitest';
import {
  AnswerLockBusy,
  MAX_UNRESOLVED_ANSWERS,
  answerKey,
  commitment,
  freshSecret,
  linkDigest,
  requestDigest,
  type AnswerIntentRecord,
  type AnswerStore,
  type LinkReadRecord,
} from '../src/answer-store.js';
import { AdapterError } from '../src/errors.js';
import type { Binding } from '../src/store.js';
import { API_ORIGIN } from './answer-fakes.js';
import type { AnswerHarness } from './answer-suite.js';

const NOW = '2026-12-14T12:00:00.000Z';

export function intentFor(
  binding: Binding,
  n: number,
  state: AnswerIntentRecord['state'] = 'pending',
): AnswerIntentRecord {
  const digest = linkDigest('https://sess.test', `/n/${String(n).padStart(22, 'a')}`);
  const secret = freshSecret();
  const request = { revision: 1, action_id: 'approve', data: { note: `n${n}` } };
  return {
    schema: 1,
    type: 'sess.answer-intent',
    key: answerKey(binding, digest, 1),
    binding,
    linkDigest: digest,
    revision: 1,
    secret,
    clientEventId: commitment(secret),
    request,
    requestDigest: requestDigest(request),
    questionDigest: `sha256:${'1'.repeat(64)}`,
    state,
    sendBegun: state !== 'pending',
    ...(state === 'accepted' ? { acceptedBy: 'acknowledgment' as const } : {}),
    ...(state === 'refused' ? { refusal: 'STALE_REVISION' as const } : {}),
    createdAt: NOW,
    updatedAt: NOW,
  };
}

function readFor(binding: Binding): LinkReadRecord {
  return {
    schema: 1,
    type: 'sess.answer-read',
    linkDigest: linkDigest('https://sess.test', `/n/${'r'.repeat(22)}`),
    binding,
    state: 'active',
    revision: 3,
    questionDigest: `sha256:${'2'.repeat(64)}`,
    actions: ['approve'],
    fields: { type: 'object' },
    readAt: NOW,
  };
}

async function hidden(load: Promise<unknown>): Promise<boolean> {
  try {
    return (await load) === undefined;
  } catch (error) {
    return (
      error instanceof AdapterError &&
      (error.code === 'HANDLE_NOT_FOUND' || error.code === 'BINDING_MISMATCH')
    );
  }
}

export function answerStoreContract(
  label: string,
  makeHarness: () => Promise<AnswerHarness & { cleanup(): void }>,
): void {
  describe(`answer store contract: ${label}`, () => {
    const withHarness = (fn: (h: AnswerHarness, a: AnswerStore) => Promise<void>) => async () => {
      const h = await makeHarness();
      try {
        await fn(h, await h.open(h.bindings.a));
      } finally {
        h.cleanup();
      }
    };

    it(
      'returns nothing for what was never saved, and what was saved after a reopen',
      withHarness(async (h, a) => {
        const intent = intentFor(h.bindings.a, 1);
        expect(await a.loadIntent(intent.key)).toBeUndefined();
        expect(await a.loadRead(readFor(h.bindings.a).linkDigest)).toBeUndefined();
        await a.saveIntent(intent);
        await a.saveRead(readFor(h.bindings.a));
        const again = await h.open(h.bindings.a);
        expect(await again.loadIntent(intent.key)).toEqual(intent);
        expect(await again.loadRead(readFor(h.bindings.a).linkDigest)).toEqual(readFor(h.bindings.a));
      }),
    );

    it(
      'never returns another authority’s or an earlier generation’s record',
      withHarness(async (h, a) => {
        const intent = intentFor(h.bindings.a, 2);
        await a.saveIntent(intent);
        await a.saveRead(readFor(h.bindings.a));
        for (const other of [h.bindings.b, h.bindings.aLater]) {
          const view = await h.open(other);
          expect(await hidden(view.loadIntent(intent.key))).toBe(true);
          expect(await hidden(view.loadRead(readFor(h.bindings.a).linkDigest))).toBe(true);
          expect(answerKey(other, intent.linkDigest, 1)).not.toBe(intent.key);
        }
      }),
    );

    it(
      'refuses to save a record of another authority, or an inconsistent one',
      withHarness(async (h, a) => {
        await expect(a.saveIntent(intentFor(h.bindings.b, 3))).rejects.toBeInstanceOf(AdapterError);
        const bad = { ...intentFor(h.bindings.a, 4), clientEventId: commitment(freshSecret()) };
        await expect(a.saveIntent(bad)).rejects.toMatchObject({ code: 'STATE_STORE_ERROR' });
        const unsent = { ...intentFor(h.bindings.a, 5, 'unknown'), sendBegun: false };
        await expect(a.saveIntent(unsent)).rejects.toMatchObject({ code: 'STATE_STORE_ERROR' });
      }),
    );

    it(
      'bounds unresolved intents and never counts resolved ones',
      withHarness(async (h, a) => {
        await a.assertIntentCapacity();
        for (let i = 0; i < MAX_UNRESOLVED_ANSWERS - 1; i++)
          await a.saveIntent(intentFor(h.bindings.a, 100 + i, i % 2 ? 'pending' : 'unknown'));
        await a.saveIntent({ ...intentFor(h.bindings.a, 999, 'refused') });
        await a.assertIntentCapacity();
        await a.saveIntent(intentFor(h.bindings.a, 998, 'accepted')); // accepted, no file returned yet
        await expect(a.assertIntentCapacity()).rejects.toMatchObject({ code: 'STATE_STORE_FULL' });
        // Another authority's capacity is its own.
        await (await h.open(h.bindings.b)).assertIntentCapacity();
      }),
    );

    it(
      'runs one holder at a time per key; a waiter past its bound gets AnswerLockBusy and does not run',
      withHarness(async (_h, a) => {
        const order: string[] = [];
        let release!: () => void;
        const held = new Promise<void>((r) => (release = r));
        const first = a.withAnswerLock('sa_x', 1_000, async () => {
          order.push('first');
          await held;
          order.push('first done');
        });
        await new Promise((r) => setTimeout(r, 5));
        let ran = false;
        await expect(
          a.withAnswerLock('sa_x', 20, async () => {
            ran = true;
          }),
        ).rejects.toBeInstanceOf(AnswerLockBusy);
        expect(ran).toBe(false);
        const second = a.withAnswerLock('sa_x', 1_000, async () => {
          order.push('second');
        });
        const other = a.withAnswerLock('sa_y', 1_000, async () => {
          order.push('other key');
        });
        await other;
        release();
        await Promise.all([first, second]);
        expect(order).toEqual(['first', 'other key', 'first done', 'second']);
      }),
    );

    it(
      'releases the lock when its holder fails',
      withHarness(async (_h, a) => {
        await expect(
          a.withAnswerLock('sa_z', 100, async () => Promise.reject(new Error('stopped'))),
        ).rejects.toThrow('stopped');
        expect(await a.withAnswerLock('sa_z', 100, async () => 'free')).toBe('free');
      }),
    );
  });
}

export { API_ORIGIN };
