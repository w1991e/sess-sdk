// The reader of the receipt key history (Sess L-198, the key history's car 4): the historical
// key-status document a Sess runtime publishes at
// `<issuer>/.well-known/sess-receipt-key-history.json` (Decision 0009 Amendment 14, rule 3 and its
// key-history proposal), and a key's standing at a receipt's signed time, the rule and reasons of
// Sess's car 3 (Amendment 16 §7): a retired, uncompromised key's receipt needs
// `activated_at <= iat <= retired_at`, equality passing.
//
// The reader and the standing functions are internal: only the caller's option
// (ReceiptKeyHistoryOption), the document's types, the signing key's facts (ReceiptSigningKey)
// and the four reasons are exported, from
// `@sess.si/sdk/receipts`. Only the historical check (checkReceiptAuthenticity, authenticity.ts)
// takes a key history publicly; the live checks take none and their behaviour is unchanged.
//
// The document is the serving issuer's entries of the key history as the file holds them,
// compromised and withdrawn keys kept, withdrawn material left out. The reader is strict: exactly
// the members the runtime publishes, bounded in size and key count like the published key set.
// When the document cannot be fetched or read, the answer is "unavailable": a cutoff is never
// guessed (Amendment 16 §7, question 3).
import type { SessError } from '../errors.js';
import type { ReceiptPublicKey } from './verify.js';
import {
  abortError,
  canonicalJson,
  checkedInstant,
  deepFreeze,
  exactKeys,
  isRecord,
  snapshotJson,
  verificationError,
  waitWithSignal,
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
  readonly reason: 'key_trust_unavailable';
}

export type ReceiptKeyHistoryResult =
  { readonly ok: true; readonly history: ReceiptKeyHistory } | ReceiptKeyHistoryUnavailable;

export type FetchKeyHistory = (input: string, init: RequestInit) => Promise<Response>;

const UNAVAILABLE: ReceiptKeyHistoryUnavailable = Object.freeze({
  ok: false,
  reason: 'key_trust_unavailable',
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
 * The typed reasons a key's standing adds to the receipt checks (Sess's KEY_STANDING_REJECTIONS,
 * the key history's car 3). Each is a refusal (`valid: false`); there is no third verdict.
 * - `key_window`: the receipt's signed time is outside its key's window in the history;
 * - `key_compromised`: the key is compromised and nothing independent shows the receipt existed
 *   before the compromise (this SDK holds no witness evidence, so a compromised key never passes);
 * - `key_trust_unavailable`: the history could not be had, so nothing was checked;
 * - `key_withdrawn`: the key is the issuer's, but its public material is withdrawn.
 * The throwing verifiers report them as SessError codes in upper case (`KEY_WINDOW`, ...).
 */
export const KEY_STANDING_REJECTIONS = Object.freeze([
  'key_window',
  'key_compromised',
  'key_trust_unavailable',
  'key_withdrawn',
] as const);
export type KeyStandingRejection = (typeof KEY_STANDING_REJECTIONS)[number];

/**
 * The historical check's key-history option: `'fetch'` reads the issuer's historical key-status
 * document (`<issuer>/.well-known/sess-receipt-key-history.json`) once; a document you hold is
 * read strictly as it is. With it, the receipt is checked under the history's public material for
 * the issuer, then its key's standing at the receipt's signed `iat`.
 */
export type ReceiptKeyHistoryOption = 'fetch' | ReceiptKeyHistory;

/** Where a check takes a key's standing from: the history, or none to be had. */
export type KeyHistorySource =
  { readonly status: 'available'; readonly history: ReceiptKeyHistory } | { readonly status: 'unavailable' };

/** Loads the history for the trusted issuer; resolves "unavailable" rather than rejecting. */
export type KeyHistoryLoader = (issuer: string, signal?: AbortSignal) => Promise<KeyHistorySource>;

const UNAVAILABLE_SOURCE: KeyHistorySource = Object.freeze({ status: 'unavailable' });

/**
 * The loader for a caller's option, or undefined without one. A document is read now (strictly; a
 * malformed one throws INVALID_KEY_HISTORY, as a malformed key set throws); `'fetch'` reads the
 * issuer's served document when the check needs it. Any other value throws INVALID_KEY_HISTORY.
 */
export function keyHistoryLoader(option: unknown, fetchImpl?: FetchKeyHistory): KeyHistoryLoader | undefined {
  if (option === undefined) return undefined;
  if (option === 'fetch')
    return async (issuer, signal) => {
      const read = await fetchReceiptKeyHistory(issuer, {
        ...(fetchImpl ? { fetch: fetchImpl } : {}),
        ...(signal ? { signal } : {}),
      });
      return read.ok ? { status: 'available', history: read.history } : UNAVAILABLE_SOURCE;
    };
  if (typeof option === 'string') invalid();
  const history = parseReceiptKeyHistory(option);
  return async () => ({ status: 'available', history });
}

/**
 * Runs a loader under the check's signal: a cancelled or timed-out check stays cancelled; any
 * other failure is an unavailable history, never a guessed one.
 */
export async function loadKeyHistory(
  loader: KeyHistoryLoader,
  issuer: string,
  signal: AbortSignal | undefined,
): Promise<KeyHistorySource> {
  let source: KeyHistorySource;
  try {
    source = await waitWithSignal(loader(issuer, signal), signal);
  } catch {
    source = UNAVAILABLE_SOURCE;
  }
  if (signal?.aborted) throw abortError(signal);
  return source;
}

/**
 * The issuer's verification keys as the history holds them: every entry of the issuer whose
 * material is published, whatever its status (a compromised key's signature is checked under its
 * own material, then judged by its standing). Withdrawn material is never among them.
 */
export function historyKeysFor(history: ReceiptKeyHistory, issuer: string): ReceiptPublicKey[] {
  return history.keys
    .filter((key) => key.issuer === issuer && key.material === 'published' && key.public_jwk)
    .map((key) => ({ ...(key.public_jwk as ReceiptKeyHistoryJwk) }));
}

/** Whole seconds of a history instant (floored); NaN for anything that is not one. */
const secondsOf = (at: string | null | undefined): number =>
  typeof at === 'string' ? Math.floor(Date.parse(at) / 1000) : Number.NaN;

export type ReceiptKeyStanding =
  | { readonly ok: true; readonly entry: ReceiptKeyHistoryEntry }
  | { readonly ok: false; readonly reason: KeyStandingRejection | 'unknown_kid' };

/**
 * A key's standing for one receipt whose signature and other checks already passed (Sess's
 * receiptKeyStanding, car 3; Decision 0009 Amendment 14 and Amendment 16 §7). Pure; never throws.
 * - active: activated_at <= iat; retired, uncompromised: activated_at <= iat <= retired_at; both
 *   compared in whole seconds (each bound floored, `iat` is whole seconds), equality passing;
 *   outside: `key_window`;
 * - compromised: only independent evidence strictly before `compromised_from` keeps a receipt
 *   attributed; this SDK holds none, so `key_compromised` (the receipt's own `iat` never helps);
 * - withdrawn material: `key_withdrawn`; no history to be had: `key_trust_unavailable`;
 * - a kid on no entry of the issuer: `unknown_kid`, the existing unknown-key refusal.
 */
export function receiptKeyStanding(
  source: KeyHistorySource,
  subject: { readonly issuer: string; readonly kid: string; readonly iat: number },
): ReceiptKeyStanding {
  if (source.status !== 'available') return { ok: false, reason: 'key_trust_unavailable' };
  const entry = source.history.keys.find((k) => k.issuer === subject.issuer && k.kid === subject.kid);
  if (entry === undefined) return { ok: false, reason: 'unknown_kid' };
  if (entry.material !== 'published' || entry.public_jwk === undefined)
    return { ok: false, reason: 'key_withdrawn' };
  if (entry.status === 'compromised') return { ok: false, reason: 'key_compromised' };
  const from = secondsOf(entry.activated_at);
  const until = entry.status === 'retired' ? secondsOf(entry.retired_at) : null;
  // A retired entry without its retirement time cannot establish its window: never a guess.
  if (!Number.isFinite(from) || (until !== null && !Number.isFinite(until)))
    return { ok: false, reason: 'key_trust_unavailable' };
  const iat = subject.iat;
  if (!Number.isSafeInteger(iat) || iat < from || (until !== null && iat > until))
    return { ok: false, reason: 'key_window' };
  return { ok: true, entry };
}

/**
 * The signing key's facts as the issuer's key history holds them, as typed fields with no sentence
 * (Decision 0009 Amendment 14 §3: "The historical interface returns the key's status and dates as
 * typed fields, with no sentence"). The same members as Sess's `signing_key` on its historical and
 * archival checks (car 3c, ReceiptSigningKey): the `kid` and status, `activated_at` and
 * `retired_at`, a compromised key's `compromised_from` (a time, or "unknown") and
 * `compromise_published_at`, and its material with `withdrawn_at`. Never its public key, its
 * reason line or when a compromise was discovered.
 */
export interface ReceiptSigningKey {
  readonly kid: string;
  readonly status: ReceiptKeyStatus;
  readonly activated_at: string;
  /** null while active. */
  readonly retired_at: string | null;
  /** A time, or "unknown"; null when the key is not compromised. */
  readonly compromised_from: string | null;
  /** null when the key is not compromised. */
  readonly compromise_published_at: string | null;
  readonly material: ReceiptKeyMaterial;
  /** null while the material is published. */
  readonly withdrawn_at: string | null;
}

/** The facts of one history entry, frozen (pure). */
export function signingKeyOf(entry: ReceiptKeyHistoryEntry): ReceiptSigningKey {
  return Object.freeze({
    kid: entry.kid,
    status: entry.status,
    activated_at: entry.activated_at,
    retired_at: entry.retired_at,
    compromised_from: entry.status === 'compromised' ? (entry.compromised_from ?? null) : null,
    compromise_published_at: entry.status === 'compromised' ? (entry.compromise_published_at ?? null) : null,
    material: entry.material,
    withdrawn_at: entry.material === 'withdrawn' ? (entry.withdrawn_at ?? null) : null,
  });
}

/**
 * The facts of the history's entry of `issuer` for `kid`, or null: no history given, none to be
 * had, or no such entry (a key the issuer never used). Never throws.
 */
export function signingKeyFor(
  source: KeyHistorySource | undefined,
  issuer: string,
  kid: string,
): ReceiptSigningKey | null {
  if (source?.status !== 'available') return null;
  const entry = source.history.keys.find((k) => k.issuer === issuer && k.kid === kid);
  return entry === undefined ? null : signingKeyOf(entry);
}

/**
 * For a kid the history's verification keys do not hold: `key_withdrawn` when the history has an
 * entry of the issuer for it whose material is withdrawn, `key_trust_unavailable` when no history
 * can be had, else null (the check's own unknown-key refusal stands). Never throws.
 */
export function unknownKidStanding(
  source: KeyHistorySource | undefined,
  issuer: string,
  kid: string,
): 'key_withdrawn' | 'key_trust_unavailable' | null {
  if (source === undefined) return null;
  if (source.status !== 'available') return 'key_trust_unavailable';
  const entry = source.history.keys.find((k) => k.issuer === issuer && k.kid === kid);
  return entry !== undefined && entry.material === 'withdrawn' ? 'key_withdrawn' : null;
}

// The four messages, signed 2026-11-30 19:17Z (the key history, item 4: "D8 to D11: signed"), in
// the words of Fable's packet, section D: D8 KEY_WINDOW, D9 KEY_COMPROMISED, D10
// KEY_TRUST_UNAVAILABLE, D11 KEY_WITHDRAWN. A test holds each message to its signed words.
const STANDING_ERRORS: Readonly<Record<KeyStandingRejection, readonly [string, string]>> = Object.freeze({
  key_window: [
    'KEY_WINDOW',
    "The issuer's key history does not cover the time this receipt says it was signed.",
  ],
  key_compromised: [
    'KEY_COMPROMISED',
    'The key that signed this receipt was compromised, and nothing shows the receipt was signed before that.',
  ],
  key_trust_unavailable: [
    'KEY_TRUST_UNAVAILABLE',
    'The key history could not be read, so the receipt was not checked.',
  ],
  key_withdrawn: [
    'KEY_WITHDRAWN',
    'The key that signed this receipt is no longer published, so the receipt cannot be checked.',
  ],
});

/** A key-standing refusal as the throwing verifiers report it: kind receipt_verification. */
export function keyStandingError(reason: KeyStandingRejection): SessError {
  const [code, message] = STANDING_ERRORS[reason];
  return verificationError(code, message);
}
