import { SessError } from '../errors.js';
import { abortError, verificationError, waitWithSignal } from './json.js';
import { validateKeySet, type ReceiptKeySet } from './verify.js';

export interface ReceiptKeyCacheOptions {
  issuer: string;
  /** Identifies the configured trusted source. It is never derived from a receipt. */
  keySource: string;
  load: (options: {
    signal: AbortSignal;
    operationTimeoutMs: number;
    timeoutMs?: number;
    maxRetries?: number;
  }) => Promise<unknown>;
  ttlMs?: number;
  refreshCooldownMs?: number;
  requestTimeoutMs?: number;
}

/**
 * Elapsed milliseconds from a clock that never goes backwards. The key set's freshness and the
 * refresh cooldown are lengths of time, so a step of the wall clock neither lengthens, shortens
 * nor skips them.
 */
const elapsed = (): number => performance.now();

/** At most this many timer waits for one cooldown: the first, and re-waits after an early wake. */
const MAX_COOLDOWN_WAITS = 3;

/** Waits `ms`; the signal ends the wait at once with the verification's abort error. */
function pause(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(abortError(signal));
      return;
    }
    const aborted = () => {
      clearTimeout(timer);
      reject(abortError(signal as AbortSignal));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', aborted);
      resolve();
    }, ms);
    signal?.addEventListener('abort', aborted, { once: true });
  });
}

interface Flight {
  controller: AbortController;
  promise: Promise<ReceiptKeySet>;
  waiters: number;
}

/** One bounded, issuer/source-scoped cache per client; no global `kid` cache. */
export class ReceiptKeyCache {
  readonly #issuer: string;
  readonly #keySource: string;
  readonly #load: ReceiptKeyCacheOptions['load'];
  readonly #ttl: number;
  readonly #cooldown: number;
  readonly #requestTimeout: number;
  #keys?: ReceiptKeySet;
  #loadedAt = 0;
  #attemptedAt = -Infinity;
  /**
   * Each refresh attempt's identity, counted up where an attempt starts. It depends on no clock,
   * so two attempts are never mistaken for one, whatever the clock reads.
   */
  #attempt = 0;
  /** The attempt whose outcome (the keys, or `#lastFailure`) was recorded last; 0 for none. */
  #settledAttempt = 0;
  #lastFailure?: unknown;
  #flight?: Flight;

  constructor(options: ReceiptKeyCacheOptions) {
    this.#issuer = options.issuer;
    this.#keySource = options.keySource;
    this.#load = options.load;
    this.#ttl = options.ttlMs ?? 5 * 60_000;
    this.#cooldown = options.refreshCooldownMs ?? 10_000;
    this.#requestTimeout = options.requestTimeoutMs ?? 5_000;
    if (
      !this.#issuer ||
      !this.#keySource ||
      typeof this.#load !== 'function' ||
      !Number.isFinite(this.#ttl) ||
      this.#ttl < 1 ||
      this.#ttl > 5 * 60_000 ||
      !Number.isFinite(this.#cooldown) ||
      this.#cooldown < 1 ||
      this.#cooldown > 60_000 ||
      !Number.isFinite(this.#requestTimeout) ||
      this.#requestTimeout < 1 ||
      this.#requestTimeout > 10_000
    ) {
      throw new SessError('configuration', 'Invalid receipt key-cache configuration.');
    }
  }

  async resolve(context: {
    kid: string;
    issuer: string;
    signal?: AbortSignal;
    timeoutMs?: number;
    maxRetries?: number;
  }): Promise<ReceiptKeySet> {
    if (context.issuer !== this.#issuer) {
      throw verificationError('ISSUER_MISMATCH', 'The key cache belongs to a different trusted issuer.');
    }
    if (context.signal?.aborted) throw abortError(context.signal);
    const fresh = this.#keys !== undefined && elapsed() - this.#loadedAt < this.#ttl;
    if (fresh && this.#keys?.keys.some((key) => key.kid === context.kid)) return this.#keys;
    if (this.#flight) return this.#join(this.#flight, context.signal);
    // Every unknown key can trigger at most one shared refresh in this cooldown, including
    // failures. Cold-start misses use the initial fetch, never an immediate redundant fetch.
    if (elapsed() - this.#attemptedAt < this.#cooldown) {
      // A key the fresh set does not hold may have been published since the last fetch (a
      // rotation). Wait out the rest of the cooldown, then look once more: one refresh from the
      // configured source, shared by every waiting caller. A key still absent after it is unknown.
      if (fresh && this.#keys) return this.#afterCooldown(context);
      return this.#coolingDown(fresh);
    }
    return this.#join(this.#start(context), context.signal);
  }

  /** Inside the cooldown with no refresh allowed: the fresh set, or the reason there is none. */
  #coolingDown(fresh: boolean): ReceiptKeySet {
    if (fresh && this.#keys) return this.#keys;
    if (this.#lastFailure instanceof SessError) throw this.#lastFailure;
    throw verificationError(
      'KEY_FETCH_COOLDOWN',
      'Receipt-key refresh is cooling down after a recent attempt.',
    );
  }

  /**
   * An unknown key inside the cooldown: wait no longer than the cooldown's remainder (the
   * caller's signal ends the wait), then one shared refresh. At most one wait and one refresh per
   * call; the source is the configured one, never anything named by a receipt.
   */
  async #afterCooldown(context: {
    kid: string;
    signal?: AbortSignal;
    timeoutMs?: number;
    maxRetries?: number;
  }): Promise<ReceiptKeySet> {
    const waitedOn = this.#attemptedAt;
    const waitedOnAttempt = this.#attempt;
    // Wait until the cooldown since `waitedOn` has elapsed. A timer that wakes before it has (an
    // early wake) waits again for the remainder: at most MAX_COOLDOWN_WAITS waits, and never more
    // than the cooldown in all, whatever the clock reads. A refresh by another caller ends the
    // waiting.
    let budget = this.#cooldown;
    for (let waits = 0; waits < MAX_COOLDOWN_WAITS && budget > 0; waits += 1) {
      if (this.#attempt !== waitedOnAttempt || this.#flight) break;
      const remaining = Math.min(waitedOn + this.#cooldown - elapsed(), budget);
      if (remaining <= 0) break;
      budget -= remaining;
      await pause(remaining, context.signal);
    }
    const fresh = this.#keys !== undefined && elapsed() - this.#loadedAt < this.#ttl;
    if (fresh && this.#keys?.keys.some((key) => key.kid === context.kid)) return this.#keys;
    if (this.#flight) return this.#join(this.#flight, context.signal);
    // Another caller's refresh ran and settled while this one waited: its answer is the answer,
    // and a refresh that failed fails every caller that waited for it, as it failed the one that
    // ran it. An attempt abandoned by all its callers settles nothing and is not an answer.
    if (this.#settledAttempt > waitedOnAttempt) {
      if (this.#lastFailure !== undefined) throw this.#lastFailure;
      return this.#coolingDown(fresh);
    }
    // No refresh since the attempt this caller waited on: its wait is over, so it makes the one
    // refresh, which every caller still waiting joins.
    return this.#join(this.#start(context), context.signal);
  }

  #start(options: { timeoutMs?: number; maxRetries?: number }): Flight {
    const controller = new AbortController();
    this.#attemptedAt = elapsed();
    this.#attempt += 1;
    const attempt = this.#attempt;
    const timer = setTimeout(
      () => controller.abort(new SessError('timeout', 'Receipt-key retrieval exceeded its deadline.')),
      this.#requestTimeout,
    );
    const flight: Flight = { controller, waiters: 0, promise: Promise.resolve({ keys: [] }) };
    const load = Promise.resolve().then(() =>
      this.#load({
        signal: controller.signal,
        operationTimeoutMs: this.#requestTimeout,
        ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
        ...(options.maxRetries !== undefined ? { maxRetries: options.maxRetries } : {}),
      }),
    );
    flight.promise = waitWithSignal(load, controller.signal)
      .then((raw) => {
        const keys = validateKeySet(raw);
        this.#keys = keys;
        this.#loadedAt = elapsed();
        this.#lastFailure = undefined;
        this.#settledAttempt = Math.max(this.#settledAttempt, attempt);
        return keys;
      })
      .catch((error: unknown) => {
        if (this.#flight === flight) {
          this.#lastFailure = error;
          this.#settledAttempt = Math.max(this.#settledAttempt, attempt);
        }
        throw error;
      })
      .finally(() => {
        clearTimeout(timer);
        if (this.#flight === flight) this.#flight = undefined;
      });
    this.#flight = flight;
    return flight;
  }

  async #join(flight: Flight, signal?: AbortSignal): Promise<ReceiptKeySet> {
    flight.waiters += 1;
    try {
      return await waitWithSignal(flight.promise, signal);
    } finally {
      flight.waiters -= 1;
      // One cancelled caller must not cancel another caller's shared fetch. When everyone
      // leaves, release the underlying transport and its timer promptly.
      if (flight.waiters === 0 && this.#flight === flight) {
        this.#flight = undefined;
        this.#attemptedAt = -Infinity;
        flight.controller.abort(new SessError('aborted', 'Receipt-key retrieval has no remaining waiters.'));
      }
    }
  }
}
