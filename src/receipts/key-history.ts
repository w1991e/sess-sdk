// The reader of the receipt key history (Sess L-198, the key history's car 4, first half): the
// historical key-status document a Sess runtime publishes at
// `<issuer>/.well-known/sess-receipt-key-history.json` (Decision 0009 Amendment 14, rule 3 and its
// key-history proposal), and the key-window check of Amendment 16 §7 (question 2): a retired,
// uncompromised key's receipt needs `activated_at <= iat <= retired_at`, equality passing.
//
// Internal only: nothing here is exported from a package entry point, and nothing in
// verifyResponse or any published behaviour reads it yet (the second half wires it).
//
// The document is the serving issuer's entries of the key history as the file holds them,
// compromised and withdrawn keys kept, withdrawn material left out. The reader is strict: exactly
// the members the runtime publishes, bounded in size and key count like the published key set.
// When the document cannot be fetched or read, the answer is "unavailable": a cutoff is never
// guessed (Amendment 16 §7, question 3).
import {
  canonicalJson,
  checkedInstant,
  deepFreeze,
  exactKeys,
  isRecord,
  snapshotJson,
  verificationError,
} from './json.js';

export const RECEIPT_KEY_HISTORY_PATH = '/.well-known/sess-receipt-key-history.json';
/** The schema version the runtime publishes (Amendment 14: `version`, 1). */
export const RECEIPT_KEY_HISTORY_VERSION = 1;
/** The same bounds as the published key set's reader (MAX_RECEIPT_KEY_SET_BYTES, 64 keys). */
export const MAX_RECEIPT_KEY_HISTORY_BYTES = 256 * 1024;
export const MAX_RECEIPT_KEY_HISTORY_KEYS = 64;
const FETCH_TIMEOUT_MS = 5_000;

const KID = /^[A-Za-z0-9._-]{1,64}$/;
const REASON_MAX = 200;
const USES = ['receipt', 'archival_core'] as const;
const STATUSES = ['active', 'retired', 'compromised'] as const;
const MATERIALS = ['published', 'withdrawn'] as const;
const DOCUMENT_MEMBERS = ['version', 'revision', 'keys'] as const;
const JWK_MEMBERS = ['kty', 'crv', 'x', 'kid', 'alg', 'use'] as const;
const BASE_MEMBERS = ['kid', 'issuer', 'uses', 'activated_at', 'retired_at', 'status', 'reason', 'material'];
const COMPROMISE_MEMBERS = ['compromised_from', 'compromise_discovered_at', 'compromise_published_at'];

export type ReceiptKeyUse = (typeof USES)[number];
export type ReceiptKeyStatus = (typeof STATUSES)[number];
export type ReceiptKeyMaterial = (typeof MATERIALS)[number];

/** A key's public material exactly as the runtime publishes it (today's six members). */
export interface ReceiptKeyHistoryJwk {
  readonly kty: 'OKP';
  readonly crv: 'Ed25519';
  readonly x: string;
  readonly kid: string;
  readonly alg: 'EdDSA';
  readonly use: 'sig';
}

/** One key of the historical key-status document, as the runtime publishes it. */
export interface ReceiptKeyHistoryEntry {
  readonly kid: string;
  readonly issuer: string;
  readonly uses: readonly ReceiptKeyUse[];
  /** Absent when the key's material is withdrawn. */
  readonly public_jwk?: ReceiptKeyHistoryJwk;
  readonly activated_at: string;
  /** null while active. */
  readonly retired_at: string | null;
  readonly status: ReceiptKeyStatus;
  readonly reason: string;
  /** Compromised keys only: the earliest possible compromise time, or "unknown". */
  readonly compromised_from?: string;
  readonly compromise_discovered_at?: string;
  readonly compromise_published_at?: string;
  readonly material: ReceiptKeyMaterial;
  /** Withdrawn material only. */
  readonly withdrawn_at?: string;
}

export interface ReceiptKeyHistory {
  readonly version: typeof RECEIPT_KEY_HISTORY_VERSION;
  readonly revision: number;
  readonly keys: readonly ReceiptKeyHistoryEntry[];
}

function invalid(): never {
  throw verificationError(
    'INVALID_KEY_HISTORY',
    'The receipt key history is malformed or exceeds its safety limit.',
  );
}

function instant(value: unknown): string {
  if (checkedInstant(value) === undefined) invalid();
  return value as string;
}

function httpsOrigin(value: unknown): string {
  let url: URL | undefined;
  try {
    url = typeof value === 'string' ? new URL(value) : undefined;
  } catch {
    url = undefined;
  }
  if (!url || url.protocol !== 'https:' || url.origin !== value) invalid();
  return value as string;
}

function publicJwk(value: unknown, kid: string): ReceiptKeyHistoryJwk {
  if (
    !isRecord(value) ||
    !exactKeys(value, JWK_MEMBERS) ||
    value.kty !== 'OKP' ||
    value.crv !== 'Ed25519' ||
    value.alg !== 'EdDSA' ||
    value.use !== 'sig' ||
    value.kid !== kid ||
    typeof value.x !== 'string' ||
    !/^[A-Za-z0-9_-]{43}$/.test(value.x) ||
    Buffer.from(value.x, 'base64url').length !== 32 ||
    Buffer.from(value.x, 'base64url').toString('base64url') !== value.x
  )
    invalid();
  return { kty: 'OKP', crv: 'Ed25519', x: value.x, kid, alg: 'EdDSA', use: 'sig' };
}

function entryOf(raw: unknown): ReceiptKeyHistoryEntry {
  if (!isRecord(raw)) invalid();
  const status = raw.status;
  const material = raw.material;
  if (!(STATUSES as readonly unknown[]).includes(status)) invalid();
  if (!(MATERIALS as readonly unknown[]).includes(material)) invalid();
  // Exactly the members the runtime publishes for this status and material.
  const members = [
    ...BASE_MEMBERS,
    ...(material === 'published' ? ['public_jwk'] : ['withdrawn_at']),
    ...(status === 'compromised' ? COMPROMISE_MEMBERS : []),
  ];
  if (!exactKeys(raw, members)) invalid();
  const kid = raw.kid;
  if (typeof kid !== 'string' || !KID.test(kid)) invalid();
  const issuer = httpsOrigin(raw.issuer);
  const uses = raw.uses;
  const useIndex = (u: unknown) => (USES as readonly unknown[]).indexOf(u);
  if (
    !Array.isArray(uses) ||
    uses.length === 0 ||
    uses.some((u, i) => useIndex(u) < 0 || (i > 0 && useIndex(u) <= useIndex(uses[i - 1])))
  )
    invalid();
  const activatedAt = instant(raw.activated_at);
  let retiredAt: string | null = null;
  if (status === 'active') {
    if (raw.retired_at !== null) invalid();
  } else if (status === 'retired' || raw.retired_at !== null) {
    retiredAt = instant(raw.retired_at);
    if (retiredAt < activatedAt) invalid();
  }
  const reason = raw.reason;
  if (typeof reason !== 'string' || reason.trim() === '' || reason.length > REASON_MAX) invalid();
  const entry: Record<string, unknown> = { kid, issuer, uses: [...uses] };
  if (material === 'published') entry.public_jwk = publicJwk(raw.public_jwk, kid);
  entry.activated_at = activatedAt;
  entry.retired_at = retiredAt;
  entry.status = status;
  entry.reason = reason;
  if (status === 'compromised') {
    entry.compromised_from = raw.compromised_from === 'unknown' ? 'unknown' : instant(raw.compromised_from);
    const discovered = instant(raw.compromise_discovered_at);
    const published = instant(raw.compromise_published_at);
    if (published < discovered) invalid();
    entry.compromise_discovered_at = discovered;
    entry.compromise_published_at = published;
  }
  entry.material = material;
  if (material === 'withdrawn') {
    if (status === 'active') invalid();
    entry.withdrawn_at = instant(raw.withdrawn_at);
  }
  return entry as unknown as ReceiptKeyHistoryEntry;
}

/**
 * Reads the historical key-status document (its parsed JSON) strictly: exactly the members the
 * runtime publishes, at most MAX_RECEIPT_KEY_HISTORY_BYTES canonical bytes and
 * MAX_RECEIPT_KEY_HISTORY_KEYS keys, unique kids and public keys, and at most one active key per
 * issuer and use. Returns a frozen copy; throws a receipt_verification error with the code
 * INVALID_KEY_HISTORY. The message never carries document contents.
 */
export function parseReceiptKeyHistory(raw: unknown): ReceiptKeyHistory {
  let value: unknown;
  try {
    value = snapshotJson(raw);
    if (Buffer.byteLength(canonicalJson(value), 'utf8') > MAX_RECEIPT_KEY_HISTORY_BYTES) invalid();
  } catch {
    invalid();
  }
  if (
    !isRecord(value) ||
    !exactKeys(value, DOCUMENT_MEMBERS) ||
    value.version !== RECEIPT_KEY_HISTORY_VERSION ||
    typeof value.revision !== 'number' ||
    !Number.isSafeInteger(value.revision) ||
    value.revision < 1 ||
    !Array.isArray(value.keys) ||
    value.keys.length === 0 ||
    value.keys.length > MAX_RECEIPT_KEY_HISTORY_KEYS
  )
    invalid();
  const keys = (value.keys as unknown[]).map(entryOf);
  const kids = new Set<string>();
  const xs = new Set<string>();
  const active = new Set<string>();
  for (const key of keys) {
    if (kids.has(key.kid)) invalid();
    kids.add(key.kid);
    if (key.public_jwk) {
      if (xs.has(key.public_jwk.x)) invalid();
      xs.add(key.public_jwk.x);
    }
    if (key.status === 'active')
      for (const use of key.uses) {
        const slot = `${key.issuer} ${use}`;
        if (active.has(slot)) invalid();
        active.add(slot);
      }
  }
  return deepFreeze({
    version: RECEIPT_KEY_HISTORY_VERSION,
    revision: value.revision as number,
    keys,
  }) as ReceiptKeyHistory;
}

/** The history could not be fetched or read: no window can be established, none is guessed. */
export interface ReceiptKeyHistoryUnavailable {
  readonly ok: false;
  readonly reason: 'KEY_HISTORY_UNAVAILABLE';
}

export type ReceiptKeyHistoryResult =
  { readonly ok: true; readonly history: ReceiptKeyHistory } | ReceiptKeyHistoryUnavailable;

export type FetchKeyHistory = (input: string, init: RequestInit) => Promise<Response>;

const UNAVAILABLE: ReceiptKeyHistoryUnavailable = Object.freeze({
  ok: false,
  reason: 'KEY_HISTORY_UNAVAILABLE',
});

/**
 * Fetches the issuer's historical key-status document once and reads it. The issuer must be a bare
 * https origin; every entry must name that issuer (the runtime publishes only its own). One GET,
 * HTTPS only, no credential, no redirect, no cookie, a 5-second deadline and the size bound while
 * reading. Never throws: any failure, from the network to a malformed document, is "unavailable".
 */
export async function fetchReceiptKeyHistory(
  issuer: string,
  options: { fetch?: FetchKeyHistory; signal?: AbortSignal } = {},
): Promise<ReceiptKeyHistoryResult> {
  let origin: string;
  try {
    origin = httpsOrigin(issuer);
  } catch {
    return UNAVAILABLE;
  }
  const fetchImpl = options.fetch ?? globalThis.fetch;
  const timeout = AbortSignal.timeout(FETCH_TIMEOUT_MS);
  const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
  let response: Response;
  try {
    response = await fetchImpl(`${origin}${RECEIPT_KEY_HISTORY_PATH}`, {
      method: 'GET',
      redirect: 'error',
      credentials: 'omit',
      cache: 'no-store',
      referrerPolicy: 'no-referrer',
      headers: { accept: 'application/json' },
      signal,
    });
  } catch {
    return UNAVAILABLE;
  }
  if (response.status !== 200 || !response.body) {
    await response.body?.cancel().catch(() => undefined);
    return UNAVAILABLE;
  }
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    const reader = response.body.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > MAX_RECEIPT_KEY_HISTORY_BYTES) {
        await reader.cancel().catch(() => undefined);
        return UNAVAILABLE;
      }
      chunks.push(value);
    }
  } catch {
    return UNAVAILABLE;
  }
  try {
    const text = new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks));
    const history = parseReceiptKeyHistory(JSON.parse(text) as unknown);
    if (history.keys.some((key) => key.issuer !== origin)) return UNAVAILABLE;
    return { ok: true, history };
  } catch {
    return UNAVAILABLE;
  }
}

/** A key's signing window as the history states it. */
export interface ReceiptKeyWindow {
  readonly kid: string;
  /** Absent when the key's material is withdrawn. */
  readonly publicKey?: ReceiptKeyHistoryJwk;
  readonly status: ReceiptKeyStatus;
  readonly material: ReceiptKeyMaterial;
  readonly activated_at: string;
  readonly retired_at: string | null;
  readonly compromised_from?: string;
  readonly withdrawn_at?: string;
}

/** The window of `kid` in the history, or undefined when the history does not list it. Pure. */
export function keyWindowFor(history: ReceiptKeyHistory, kid: string): ReceiptKeyWindow | undefined {
  const key = history.keys.find((entry) => entry.kid === kid);
  if (!key) return undefined;
  return Object.freeze({
    kid: key.kid,
    ...(key.public_jwk ? { publicKey: key.public_jwk } : {}),
    status: key.status,
    material: key.material,
    activated_at: key.activated_at,
    retired_at: key.retired_at,
    ...(key.compromised_from !== undefined ? { compromised_from: key.compromised_from } : {}),
    ...(key.withdrawn_at !== undefined ? { withdrawn_at: key.withdrawn_at } : {}),
  });
}

/**
 * The answer of the key-window check:
 * - `within`: a retired, uncompromised key and `activated_at <= iat <= retired_at`;
 * - `outside`: a retired, uncompromised key whose receipt's `iat` is before its activation or after
 *   its retirement, with the typed reason KEY_WINDOW_CONTRADICTION (never expired, unknown-key,
 *   altered or forged: Amendment 16 §7);
 * - `not_retired`: the key is active or compromised; this check states nothing for it (the live
 *   checks and the separate compromise and evidence rules govern);
 * - `unknown_key`: the history does not list the kid;
 * - `unavailable`: the history could not be fetched or read (KEY_HISTORY_UNAVAILABLE); no cutoff
 *   is guessed.
 */
export type KeyWindowCheck =
  | { readonly result: 'within'; readonly window: ReceiptKeyWindow }
  | {
      readonly result: 'outside';
      readonly reason: 'KEY_WINDOW_CONTRADICTION';
      readonly side: 'before_activation' | 'after_retirement';
      readonly window: ReceiptKeyWindow;
    }
  | { readonly result: 'not_retired'; readonly window: ReceiptKeyWindow }
  | { readonly result: 'unknown_key' }
  | { readonly result: 'unavailable'; readonly reason: 'KEY_HISTORY_UNAVAILABLE' };

/**
 * Checks a receipt's `iat` (a NumericDate, whole seconds) against its key's window. Pure.
 * `iat` is the signing time truncated to the second, so the window's instants are compared at the
 * same precision: a signing time t with activated_at <= t <= retired_at always passes.
 */
export function checkKeyWindow(history: ReceiptKeyHistoryResult, kid: string, iat: number): KeyWindowCheck {
  if (!history.ok) return { result: 'unavailable', reason: 'KEY_HISTORY_UNAVAILABLE' };
  if (!Number.isSafeInteger(iat) || iat < 0)
    throw verificationError('INVALID_CLAIMS', 'The receipt claims do not match the supported format.');
  const window = keyWindowFor(history.history, kid);
  if (!window) return { result: 'unknown_key' };
  if (window.status !== 'retired' || window.retired_at === null) return { result: 'not_retired', window };
  const seconds = (at: string) => Math.floor(Date.parse(at) / 1000);
  if (iat < seconds(window.activated_at))
    return { result: 'outside', reason: 'KEY_WINDOW_CONTRADICTION', side: 'before_activation', window };
  if (iat > seconds(window.retired_at))
    return { result: 'outside', reason: 'KEY_WINDOW_CONTRADICTION', side: 'after_retirement', window };
  return { result: 'within', window };
}
