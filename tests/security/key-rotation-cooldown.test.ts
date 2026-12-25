// A receipt signed under a key published since the cache's last fetch (a rotation inside its
// ten-second refresh cooldown) is no longer read as an unknown key. The cache waits out the rest of
// the cooldown, at most the cooldown and only while the caller's deadline allows, then makes one
// refresh from the configured source, shared by every waiting caller, and the same receipt is
// verified again. A key still absent after that refresh is a genuine unknown key, rejected as
// before. Verification repeats no request but the key set's GET. Outside the cooldown, and for every
// other outcome, nothing changed.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ReceiptKeyCache } from '../../src/receipts/key-cache.js';
import { createReceiptResource } from '../../src/receipts/resource.js';
import type { ReceiptKeySet } from '../../src/receipts/verify.js';
import { fixture, issuer, now, sessionId, workspace } from './fixtures.js';

const KEY_PATH = '/.well-known/sess-receipt-keys.json';
const COOLDOWN = 10_000;

beforeEach(() => vi.useFakeTimers({ now }));
afterEach(() => {
  vi.useRealTimers();
});

/** The set before the rotation: another key only, so the receipt's key is not in it. */
function before(f = fixture()): ReceiptKeySet {
  return { keys: [{ ...f.keys.keys[0]!, kid: 'retired-0', x: Buffer.alloc(32, 1).toString('base64url') }] };
}
/** The set after the rotation: the older key and the receipt's own. */
function after(f = fixture()): ReceiptKeySet {
  return { keys: [...before(f).keys, ...f.keys.keys] };
}
const KID = 'rfc8032-test-1';

/** A cache whose first fetch is the older set and every later one is `next`. */
function rotating(next: ReceiptKeySet) {
  const load = vi.fn().mockResolvedValueOnce(before()).mockResolvedValue(next);
  const cache = new ReceiptKeyCache({ issuer, keySource: 'configured-source', load });
  return { cache, load };
}
const kids = (set: ReceiptKeySet) => set.keys.map((k) => k.kid);

/** Settles `promise` into a readable state without awaiting it. */
function watch<T>(promise: Promise<T>) {
  const state: { done: boolean; value?: T; error?: unknown } = { done: false };
  promise.then(
    (value) => Object.assign(state, { done: true, value }),
    (error: unknown) => Object.assign(state, { done: true, error }),
  );
  return state;
}

describe('an unknown key inside the cooldown: one bounded wait, one shared refresh', () => {
  it('a rotation inside the cooldown resolves after the wait with exactly one more fetch', async () => {
    const { cache, load } = rotating(after());
    expect(kids(await cache.resolve({ kid: 'retired-0', issuer }))).toEqual(['retired-0']);
    await vi.advanceTimersByTimeAsync(3_000);
    const pending = watch(cache.resolve({ kid: KID, issuer }));
    await vi.advanceTimersByTimeAsync(COOLDOWN - 3_000 - 1);
    expect(pending.done).toBe(false);
    expect(load).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(pending.done).toBe(true);
    expect(kids(pending.value!)).toContain(KID);
    expect(load).toHaveBeenCalledTimes(2);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('the wait is never longer than what remains of the cooldown', async () => {
    const { cache, load } = rotating(after());
    await cache.resolve({ kid: 'retired-0', issuer });
    await vi.advanceTimersByTimeAsync(9_990);
    const pending = watch(cache.resolve({ kid: KID, issuer }));
    await vi.advanceTimersByTimeAsync(9);
    expect(pending.done).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(pending.done).toBe(true);
    expect(load).toHaveBeenCalledTimes(2);
  });

  it('concurrent callers waiting on unknown keys share that one fetch', async () => {
    const { cache, load } = rotating(after());
    await cache.resolve({ kid: 'retired-0', issuer });
    const waiting = Array.from({ length: 12 }, (_, i) =>
      watch(cache.resolve({ kid: i % 2 ? KID : `never-published-${i}`, issuer })),
    );
    await vi.advanceTimersByTimeAsync(COOLDOWN);
    expect(waiting.every((w) => w.done && w.error === undefined)).toBe(true);
    expect(load).toHaveBeenCalledTimes(2);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('a key still absent after the refresh is not waited on again: one refresh, then the set without it', async () => {
    const { cache, load } = rotating(before());
    await cache.resolve({ kid: 'retired-0', issuer });
    const pending = watch(cache.resolve({ kid: 'never-published', issuer }));
    await vi.advanceTimersByTimeAsync(COOLDOWN);
    expect(pending.done).toBe(true);
    expect(kids(pending.value!)).not.toContain('never-published');
    expect(load).toHaveBeenCalledTimes(2);
    // A second miss right after is inside the new cooldown: it waits once more, never sooner.
    const again = watch(cache.resolve({ kid: 'never-published', issuer }));
    await vi.advanceTimersByTimeAsync(COOLDOWN - 1);
    expect(again.done).toBe(false);
    expect(load).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(again.done).toBe(true);
    expect(load).toHaveBeenCalledTimes(3);
  });

  it('an aborted caller stops waiting at once, fetches nothing and leaves no timer', async () => {
    const { cache, load } = rotating(after());
    await cache.resolve({ kid: 'retired-0', issuer });
    const controller = new AbortController();
    const pending = cache.resolve({ kid: KID, issuer, signal: controller.signal });
    const rejected = expect(pending).rejects.toMatchObject({ kind: 'aborted' });
    await vi.advanceTimersByTimeAsync(1_000);
    controller.abort();
    await rejected;
    expect(vi.getTimerCount()).toBe(0);
    expect(load).toHaveBeenCalledTimes(1);
  });

  it('outside the cooldown nothing changed: an unknown key refreshes at once, with no wait', async () => {
    const { cache, load } = rotating(after());
    await cache.resolve({ kid: 'retired-0', issuer });
    await vi.advanceTimersByTimeAsync(COOLDOWN);
    const pending = watch(cache.resolve({ kid: KID, issuer }));
    await vi.advanceTimersByTimeAsync(0);
    expect(pending.done).toBe(true);
    expect(kids(pending.value!)).toContain(KID);
    expect(load).toHaveBeenCalledTimes(2);
  });

  it('inside the cooldown with no fresh set (a failed fetch) it still answers at once, as before', async () => {
    const load = vi.fn().mockRejectedValue(new Error('synthetic outage'));
    const cache = new ReceiptKeyCache({ issuer, keySource: 'configured-source', load });
    await expect(cache.resolve({ kid: KID, issuer })).rejects.toThrow();
    const pending = watch(cache.resolve({ kid: KID, issuer }));
    await vi.advanceTimersByTimeAsync(0);
    expect(pending.done).toBe(true);
    expect(pending.error).toBeDefined();
    expect(load).toHaveBeenCalledTimes(1);
  });
});

describe('a failed shared refresh after the wait', () => {
  const outage = new Error('synthetic key outage');
  /** The first fetch is the older set; the refresh after the wait fails; later fetches succeed. */
  function failing() {
    const load = vi
      .fn()
      .mockResolvedValueOnce(before())
      .mockRejectedValueOnce(outage)
      .mockResolvedValue(after());
    const cache = new ReceiptKeyCache({ issuer, keySource: 'configured-source', load });
    return { cache, load };
  }

  it('every waiting unknown-key caller gets that one failure; exactly one fetch', async () => {
    const { cache, load } = failing();
    await cache.resolve({ kid: 'retired-0', issuer });
    await vi.advanceTimersByTimeAsync(2_000);
    const waiting = Array.from({ length: 6 }, (_, i) =>
      watch(cache.resolve({ kid: i % 2 ? KID : `never-published-${i}`, issuer })),
    );
    await vi.advanceTimersByTimeAsync(COOLDOWN - 2_000);
    expect(waiting.every((w) => w.done)).toBe(true);
    for (const w of waiting) {
      expect(w.value).toBeUndefined();
      expect(w.error).toBe(outage);
    }
    expect(load).toHaveBeenCalledTimes(2);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('a known key during the same window answers at once and is never failed by it', async () => {
    const { cache, load } = failing();
    await cache.resolve({ kid: 'retired-0', issuer });
    const waiting = watch(cache.resolve({ kid: KID, issuer }));
    const known = watch(cache.resolve({ kid: 'retired-0', issuer }));
    await vi.advanceTimersByTimeAsync(0);
    expect(known.done).toBe(true);
    expect(kids(known.value!)).toEqual(['retired-0']);
    expect(load).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(COOLDOWN);
    expect(waiting.error).toBe(outage);
    const afterFailure = watch(cache.resolve({ kid: 'retired-0', issuer }));
    await vi.advanceTimersByTimeAsync(0);
    expect(kids(afterFailure.value!)).toEqual(['retired-0']);
    expect(load).toHaveBeenCalledTimes(2);
  });

  it('one waiter aborting ends only its own wait', async () => {
    const { cache, load } = failing();
    await cache.resolve({ kid: 'retired-0', issuer });
    const controller = new AbortController();
    const aborted = watch(cache.resolve({ kid: KID, issuer, signal: controller.signal }));
    const others = [watch(cache.resolve({ kid: KID, issuer })), watch(cache.resolve({ kid: KID, issuer }))];
    await vi.advanceTimersByTimeAsync(1_000);
    controller.abort();
    await vi.advanceTimersByTimeAsync(0);
    expect(aborted.error).toMatchObject({ kind: 'aborted' });
    expect(others.every((w) => !w.done)).toBe(true);
    await vi.advanceTimersByTimeAsync(COOLDOWN);
    for (const w of others) expect(w.error).toBe(outage);
    expect(load).toHaveBeenCalledTimes(2);
  });

  it('the failure is not kept as an answer: the next unknown key waits for the next cooldown and tries again', async () => {
    const { cache, load } = failing();
    await cache.resolve({ kid: 'retired-0', issuer });
    const first = watch(cache.resolve({ kid: KID, issuer }));
    await vi.advanceTimersByTimeAsync(COOLDOWN);
    expect(first.error).toBe(outage);
    expect(load).toHaveBeenCalledTimes(2);
    // A caller arriving after the failure, inside its cooldown, is not handed the old failure: it
    // waits out that cooldown and makes the next single refresh, which here succeeds.
    await vi.advanceTimersByTimeAsync(4_000);
    const next = watch(cache.resolve({ kid: KID, issuer }));
    await vi.advanceTimersByTimeAsync(COOLDOWN - 4_000 - 1);
    expect(next.done).toBe(false);
    expect(load).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(kids(next.value!)).toContain(KID);
    expect(load).toHaveBeenCalledTimes(3);
  });

  it('through verifyResponse every waiting caller fails as a key resolution failure, never an unknown key', async () => {
    const f = fixture();
    let call = 0;
    const publicGet = vi.fn(async () => {
      call += 1;
      if (call === 2) throw new Error('synthetic key outage');
      return { data: structuredClone(call === 1 ? before() : after()), meta: { status: 200, attempts: 1 } };
    });
    const r = createReceiptResource({
      receiptIssuer: issuer,
      operationTimeoutMs: 30_000,
      baseUrl: 'https://api.sess.example',
      retrieveSession: async () => ({
        data: structuredClone(f.session),
        meta: { status: 200, attempts: 1, etag: '"current-1"', workspaceId: workspace },
      }),
      retrieveSurface: async () => ({ data: structuredClone(f.surface), meta: { status: 200, attempts: 1 } }),
      publicGet,
    } as never);
    await expect(r.verifyResponse({ sessionId, response: f.response })).rejects.toMatchObject({
      code: 'UNKNOWN_KEY_ID',
    });
    const pending = Array.from({ length: 4 }, () => r.verifyResponse({ sessionId, response: f.response }));
    const outcomes = Promise.allSettled(pending);
    await vi.advanceTimersByTimeAsync(COOLDOWN);
    for (const o of await outcomes) {
      expect(o.status).toBe('rejected');
      expect((o as PromiseRejectedResult).reason).toMatchObject({ code: 'KEY_RESOLUTION_FAILED' });
    }
    expect(publicGet).toHaveBeenCalledTimes(2);
  });
});

describe('a failed refresh through verifyResponse: each caller keeps its own cancellation and deadline', () => {
  /** The first key fetch is the older set, the second (the refresh after the wait) fails. */
  function failingResource() {
    const f = fixture();
    let call = 0;
    const publicGet = vi.fn(async () => {
      call += 1;
      if (call === 2) throw new Error('synthetic key outage');
      return { data: structuredClone(call === 1 ? before() : after()), meta: { status: 200, attempts: 1 } };
    });
    const r = createReceiptResource({
      receiptIssuer: issuer,
      operationTimeoutMs: 30_000,
      baseUrl: 'https://api.sess.example',
      retrieveSession: async () => ({
        data: structuredClone(f.session),
        meta: { status: 200, attempts: 1, etag: '"current-1"', workspaceId: workspace },
      }),
      retrieveSurface: async () => ({ data: structuredClone(f.surface), meta: { status: 200, attempts: 1 } }),
      publicGet,
    } as never);
    return { f, r, publicGet };
  }

  it('a stopped clock still gives both waiting verifications the one failed refresh', async () => {
    const { f, r, publicGet } = failingResource();
    const clock = vi.spyOn(performance, 'now').mockReturnValue(performance.now());
    try {
      await expect(r.verifyResponse({ sessionId, response: f.response })).rejects.toMatchObject({
        code: 'UNKNOWN_KEY_ID',
      });
      const pending = Promise.all(
        Array.from({ length: 2 }, () =>
          r.verifyResponse({ sessionId, response: f.response }).then(
            () => 'verified',
            (error) => error.code,
          ),
        ),
      );
      await vi.advanceTimersByTimeAsync(COOLDOWN);
      expect({ outcomes: await pending, calls: publicGet.mock.calls.length }).toEqual({
        outcomes: ['KEY_RESOLUTION_FAILED', 'KEY_RESOLUTION_FAILED'],
        calls: 2,
      });
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      clock.mockRestore();
    }
  });

  it('a caller that cancels before the failure gets its own cancellation; the others get the failure', async () => {
    const { f, r, publicGet } = failingResource();
    await expect(r.verifyResponse({ sessionId, response: f.response })).rejects.toMatchObject({
      code: 'UNKNOWN_KEY_ID',
    });
    const controller = new AbortController();
    const cancelled = r.verifyResponse({ sessionId, response: f.response }, { signal: controller.signal });
    const others = [1, 2].map(() => r.verifyResponse({ sessionId, response: f.response }));
    const outcomes = Promise.allSettled([cancelled, ...others]);
    await vi.advanceTimersByTimeAsync(3_000);
    controller.abort();
    await vi.advanceTimersByTimeAsync(COOLDOWN);
    const [mine, ...rest] = await outcomes;
    expect((mine as PromiseRejectedResult).reason).toMatchObject({ kind: 'aborted' });
    expect((mine as PromiseRejectedResult).reason).not.toMatchObject({ code: 'KEY_RESOLUTION_FAILED' });
    for (const o of rest) {
      expect(o.status).toBe('rejected');
      expect((o as PromiseRejectedResult).reason).toMatchObject({ code: 'KEY_RESOLUTION_FAILED' });
    }
    expect(publicGet).toHaveBeenCalledTimes(2);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('a caller whose own deadline ends first gets a timeout; the others get the failure', async () => {
    const { f, r, publicGet } = failingResource();
    await expect(r.verifyResponse({ sessionId, response: f.response })).rejects.toMatchObject({
      code: 'UNKNOWN_KEY_ID',
    });
    const short = r.verifyResponse({ sessionId, response: f.response }, { operationTimeoutMs: 1_000 });
    const others = [1, 2].map(() => r.verifyResponse({ sessionId, response: f.response }));
    const outcomes = Promise.allSettled([short, ...others]);
    await vi.advanceTimersByTimeAsync(COOLDOWN);
    const [mine, ...rest] = await outcomes;
    expect((mine as PromiseRejectedResult).reason).toMatchObject({ kind: 'timeout' });
    expect((mine as PromiseRejectedResult).reason).not.toMatchObject({ code: 'KEY_RESOLUTION_FAILED' });
    for (const o of rest) {
      expect(o.status).toBe('rejected');
      expect((o as PromiseRejectedResult).reason).toMatchObject({ code: 'KEY_RESOLUTION_FAILED' });
    }
    expect(publicGet).toHaveBeenCalledTimes(2);
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe('a key request abandoned by every caller starts no cooldown', () => {
  it('cancelled before it answers, the next verification that needs a key fetches at once', async () => {
    const load = vi
      .fn()
      .mockResolvedValueOnce(before())
      .mockImplementationOnce(() => new Promise<ReceiptKeySet>(() => {}))
      .mockResolvedValue(after());
    const cache = new ReceiptKeyCache({ issuer, keySource: 'configured-source', load });
    await cache.resolve({ kid: 'retired-0', issuer });
    await vi.advanceTimersByTimeAsync(COOLDOWN);
    const controller = new AbortController();
    const cancelled = watch(cache.resolve({ kid: KID, issuer, signal: controller.signal }));
    await vi.advanceTimersByTimeAsync(0);
    expect(load).toHaveBeenCalledTimes(2);
    controller.abort();
    await vi.advanceTimersByTimeAsync(0);
    expect(cancelled.error).toMatchObject({ kind: 'aborted' });
    const next = watch(cache.resolve({ kid: KID, issuer }));
    await vi.advanceTimersByTimeAsync(0);
    expect(kids(next.value!)).toContain(KID);
    expect(load).toHaveBeenCalledTimes(3);
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe('through sess.receipts.verifyResponse', () => {
  function resource(sets: ReceiptKeySet[]) {
    const f = fixture();
    let call = 0;
    const publicGet = vi.fn(async (_path: string, _options?: unknown) => ({
      data: structuredClone(sets[Math.min(call++, sets.length - 1)]),
      meta: { status: 200, attempts: 1 },
    }));
    const r = createReceiptResource({
      receiptIssuer: issuer,
      operationTimeoutMs: 30_000,
      baseUrl: 'https://api.sess.example',
      retrieveSession: async () => ({
        data: structuredClone(f.session),
        meta: { status: 200, attempts: 1, etag: '"current-1"', workspaceId: workspace },
      }),
      retrieveSurface: async () => ({ data: structuredClone(f.surface), meta: { status: 200, attempts: 1 } }),
      publicGet,
    } as never);
    return { f, r, publicGet };
  }

  it('the same receipt verifies after the wait; the only requests are the configured key set', async () => {
    // The first verification's receipt names a key the first set lacks: rejected (a cold start,
    // unchanged). The second, a few seconds later, is inside the cooldown: it waits, refreshes once
    // and verifies the same receipt.
    const { f, r, publicGet } = resource([before(), after()]);
    await expect(r.verifyResponse({ sessionId, response: f.response })).rejects.toMatchObject({
      code: 'UNKNOWN_KEY_ID',
    });
    await vi.advanceTimersByTimeAsync(2_000);
    const pending = r.verifyResponse({ sessionId, response: f.response });
    await vi.advanceTimersByTimeAsync(COOLDOWN - 2_000 - 1);
    expect(publicGet).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    // The signature check itself runs outside the fake clock: await it.
    const verified = await pending;
    expect(verified.response.event_id).toBe(f.response.event_id);
    expect(publicGet).toHaveBeenCalledTimes(2);
    for (const [path] of publicGet.mock.calls) expect(path).toBe(KEY_PATH);
  });

  it('a genuinely unknown key is rejected after exactly one refresh, never accepted', async () => {
    const { f, r, publicGet } = resource([before(), before()]);
    await expect(r.verifyResponse({ sessionId, response: f.response })).rejects.toMatchObject({
      code: 'UNKNOWN_KEY_ID',
    });
    const pending = r.verifyResponse({ sessionId, response: f.response });
    const rejected = expect(pending).rejects.toMatchObject({ code: 'UNKNOWN_KEY_ID' });
    await vi.advanceTimersByTimeAsync(COOLDOWN);
    await rejected;
    expect(publicGet).toHaveBeenCalledTimes(2);
    for (const [path] of publicGet.mock.calls) expect(path).toBe(KEY_PATH);
  });

  it('a caller whose deadline ends during the wait gets a timeout, not an unknown key', async () => {
    const { f, r, publicGet } = resource([before(), after()]);
    await expect(r.verifyResponse({ sessionId, response: f.response })).rejects.toMatchObject({
      code: 'UNKNOWN_KEY_ID',
    });
    const pending = r.verifyResponse({ sessionId, response: f.response }, { operationTimeoutMs: 1_000 });
    const rejected = expect(pending).rejects.toMatchObject({ kind: 'timeout' });
    await vi.advanceTimersByTimeAsync(1_000);
    await rejected;
    expect(publicGet).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('a one-millisecond wall-clock adjustment during the wait does not turn a rotated key into an unknown key', async () => {
    const { f, r, publicGet } = resource([before(), after()]);
    await expect(r.verifyResponse({ sessionId, response: f.response })).rejects.toMatchObject({
      code: 'UNKNOWN_KEY_ID',
    });
    const pending = r.verifyResponse({ sessionId, response: f.response });
    const result = pending.then(
      (v) => v.response.event_id,
      (e) => e.code,
    );
    await vi.advanceTimersByTimeAsync(COOLDOWN - 1);
    expect(publicGet).toHaveBeenCalledTimes(1);
    vi.setSystemTime(Date.now() - 1);
    await vi.advanceTimersByTimeAsync(2);
    const outcome = await result;
    expect({ calls: publicGet.mock.calls.length, outcome }).toEqual({
      calls: 2,
      outcome: f.response.event_id,
    });
  });
});

// The cooldown and the key set's freshness are lengths of time. A step of the wall clock, forwards
// or backwards, during a wait or between calls, changes neither: no refresh is skipped, none is
// added, no wait is cut short or made longer than the cooldown, and no waiter gets the older set.
describe('wall-clock steps do not move the cooldown or the freshness window', () => {
  const step = (ms: number) => vi.setSystemTime(Date.now() + ms);

  it.each([
    ['1 ms', -1],
    ['a whole cooldown', -COOLDOWN],
  ])('a step back of %s during the wait: the rotated key is found by one refresh', async (_, by) => {
    const { cache, load } = rotating(after());
    await cache.resolve({ kid: 'retired-0', issuer });
    const pending = watch(cache.resolve({ kid: KID, issuer }));
    await vi.advanceTimersByTimeAsync(COOLDOWN - 1);
    step(by);
    await vi.advanceTimersByTimeAsync(1);
    expect(pending.error).toBeUndefined();
    expect(kids(pending.value!)).toContain(KID);
    expect(load).toHaveBeenCalledTimes(2);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('a step forward of a whole cooldown during the wait does not end it early or add a refresh', async () => {
    const { cache, load } = rotating(after());
    await cache.resolve({ kid: 'retired-0', issuer });
    const pending = watch(cache.resolve({ kid: KID, issuer }));
    await vi.advanceTimersByTimeAsync(3_000);
    step(COOLDOWN);
    await vi.advanceTimersByTimeAsync(COOLDOWN - 3_000 - 1);
    expect(pending.done).toBe(false);
    expect(load).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(kids(pending.value!)).toContain(KID);
    expect(load).toHaveBeenCalledTimes(2);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('a step back between two calls does not lengthen the cooldown', async () => {
    const { cache, load } = rotating(after());
    await cache.resolve({ kid: 'retired-0', issuer });
    await vi.advanceTimersByTimeAsync(COOLDOWN);
    step(-5_000);
    const pending = watch(cache.resolve({ kid: KID, issuer }));
    await vi.advanceTimersByTimeAsync(0);
    expect(kids(pending.value!)).toContain(KID);
    expect(load).toHaveBeenCalledTimes(2);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('a step forward between two calls does not end the cooldown early', async () => {
    const { cache, load } = rotating(after());
    await cache.resolve({ kid: 'retired-0', issuer });
    await vi.advanceTimersByTimeAsync(2_000);
    step(COOLDOWN);
    const pending = watch(cache.resolve({ kid: KID, issuer }));
    await vi.advanceTimersByTimeAsync(0);
    expect(pending.done).toBe(false);
    expect(load).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(COOLDOWN - 2_000);
    expect(kids(pending.value!)).toContain(KID);
    expect(load).toHaveBeenCalledTimes(2);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('a step while the refresh is in flight: one refresh for every waiter, and the next cooldown still holds', async () => {
    let release!: (set: ReceiptKeySet) => void;
    const gate = new Promise<ReceiptKeySet>((resolve) => (release = resolve));
    const load = vi
      .fn()
      .mockResolvedValueOnce(before())
      .mockImplementationOnce(() => gate)
      .mockResolvedValue(after());
    const cache = new ReceiptKeyCache({ issuer, keySource: 'configured-source', load });
    await cache.resolve({ kid: 'retired-0', issuer });
    const first = watch(cache.resolve({ kid: KID, issuer }));
    await vi.advanceTimersByTimeAsync(COOLDOWN);
    expect(load).toHaveBeenCalledTimes(2);
    step(-COOLDOWN);
    const joined = watch(cache.resolve({ kid: KID, issuer }));
    release(after());
    await vi.advanceTimersByTimeAsync(0);
    expect(kids(first.value!)).toContain(KID);
    expect(kids(joined.value!)).toContain(KID);
    expect(load).toHaveBeenCalledTimes(2);
    const next = watch(cache.resolve({ kid: 'never-published', issuer }));
    await vi.advanceTimersByTimeAsync(COOLDOWN - 1);
    expect(next.done).toBe(false);
    expect(load).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(next.done).toBe(true);
    expect(load).toHaveBeenCalledTimes(3);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('several waiters with a step back in the middle still share exactly one refresh', async () => {
    const { cache, load } = rotating(after());
    await cache.resolve({ kid: 'retired-0', issuer });
    const waiting = [watch(cache.resolve({ kid: KID, issuer }))];
    await vi.advanceTimersByTimeAsync(2_000);
    waiting.push(watch(cache.resolve({ kid: KID, issuer })));
    step(-3_000);
    waiting.push(watch(cache.resolve({ kid: KID, issuer })));
    await vi.advanceTimersByTimeAsync(4_000);
    waiting.push(watch(cache.resolve({ kid: 'never-published', issuer })));
    await vi.advanceTimersByTimeAsync(COOLDOWN - 6_000);
    expect(waiting.every((w) => w.done && w.error === undefined)).toBe(true);
    expect(load).toHaveBeenCalledTimes(2);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('an early wake (elapsed time 1 ms short when the timer fires) waits the remainder, then refreshes once', async () => {
    const { cache, load } = rotating(after());
    await cache.resolve({ kid: 'retired-0', issuer });
    await vi.advanceTimersByTimeAsync(2_000);
    const fakeNow = performance.now.bind(performance);
    let lag = 0;
    vi.spyOn(performance, 'now').mockImplementation(() => fakeNow() - lag);
    const pending = watch(cache.resolve({ kid: KID, issuer }));
    lag = 1;
    await vi.advanceTimersByTimeAsync(COOLDOWN - 2_000);
    expect(pending.done).toBe(false);
    expect(load).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(kids(pending.value!)).toContain(KID);
    expect(load).toHaveBeenCalledTimes(2);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('a clock that stops advancing cannot keep a waiter beyond the cooldown: one wait, then one refresh', async () => {
    const { cache, load } = rotating(after());
    await cache.resolve({ kid: 'retired-0', issuer });
    const stuck = performance.now();
    vi.spyOn(performance, 'now').mockImplementation(() => stuck);
    const pending = watch(cache.resolve({ kid: KID, issuer }));
    await vi.advanceTimersByTimeAsync(COOLDOWN - 1);
    expect(pending.done).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(kids(pending.value!)).toContain(KID);
    expect(load).toHaveBeenCalledTimes(2);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('a stopped clock and a refresh that succeeds: both waiters get the rotated key from one refresh', async () => {
    const { cache, load } = rotating(after());
    await cache.resolve({ kid: 'retired-0', issuer });
    const stuck = performance.now();
    vi.spyOn(performance, 'now').mockImplementation(() => stuck);
    const first = watch(cache.resolve({ kid: KID, issuer }));
    await vi.advanceTimersByTimeAsync(3_000);
    const second = watch(cache.resolve({ kid: KID, issuer }));
    await vi.advanceTimersByTimeAsync(COOLDOWN);
    expect(kids(first.value!)).toContain(KID);
    expect(kids(second.value!)).toContain(KID);
    expect(load).toHaveBeenCalledTimes(2);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('a stopped clock and an abandoned refresh: it is no answer, and a caller still waiting makes the refresh', async () => {
    const load = vi
      .fn()
      .mockResolvedValueOnce(before())
      .mockImplementationOnce(() => new Promise<ReceiptKeySet>(() => {}))
      .mockResolvedValue(after());
    const cache = new ReceiptKeyCache({ issuer, keySource: 'configured-source', load });
    await cache.resolve({ kid: 'retired-0', issuer });
    const stuck = performance.now();
    vi.spyOn(performance, 'now').mockImplementation(() => stuck);
    const controller = new AbortController();
    const abandoning = watch(cache.resolve({ kid: KID, issuer, signal: controller.signal }));
    await vi.advanceTimersByTimeAsync(3_000);
    const waiting = watch(cache.resolve({ kid: KID, issuer }));
    await vi.advanceTimersByTimeAsync(COOLDOWN - 3_000);
    // The first waiter has made the refresh and is its only caller; it cancels, so it is abandoned.
    expect(load).toHaveBeenCalledTimes(2);
    controller.abort();
    await vi.advanceTimersByTimeAsync(0);
    expect(abandoning.error).toMatchObject({ kind: 'aborted' });
    expect(waiting.done).toBe(false);
    await vi.advanceTimersByTimeAsync(3_000);
    expect(waiting.error).toBeUndefined();
    expect(kids(waiting.value!)).toContain(KID);
    expect(load).toHaveBeenCalledTimes(3);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('a step forward past the freshness window does not cut it: a known key is answered from the set', async () => {
    const { cache, load } = rotating(after());
    await cache.resolve({ kid: 'retired-0', issuer });
    step(6 * 60_000);
    const known = watch(cache.resolve({ kid: 'retired-0', issuer }));
    await vi.advanceTimersByTimeAsync(0);
    expect(kids(known.value!)).toEqual(['retired-0']);
    expect(load).toHaveBeenCalledTimes(1);
  });

  it('a step back does not lengthen the freshness window: once it has elapsed, a known key is read again', async () => {
    const { cache, load } = rotating(after());
    await cache.resolve({ kid: 'retired-0', issuer });
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    step(-5 * 60_000);
    const known = watch(cache.resolve({ kid: 'retired-0', issuer }));
    await vi.advanceTimersByTimeAsync(0);
    expect(known.done).toBe(true);
    expect(load).toHaveBeenCalledTimes(2);
    expect(vi.getTimerCount()).toBe(0);
  });
});
