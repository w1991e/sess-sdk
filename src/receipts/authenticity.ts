// The historical check (Sess's receipt key history; Decision 0009 Amendment 14, gates 1 to 3, and
// its §3 and §4 item 5): "is this record genuine?", answered at the moment the receipt was
// signed. It is a function of its own beside the live checks, which are unchanged:
// verifyDecisionReceipt, verifyDecisionBundle and receipts.verifyResponse keep refusing a receipt
// at its `exp` ("may I act on this now?"). It mirrors Sess's own historical check
// (checkReceiptAuthenticity in Sess's security package) and its result's meaning.
//
// - No caller passes a clock. The check reads the receipt's own signed `iat` and judges every
//   check there: the pinned algorithm, a known key, the type, the signature, the trusted issuer,
//   the audience or context, the canonical claims, the revision envelope and the disclosed
//   contents against the receipt's hashes. Crossing `exp` therefore never changes the result for
//   unchanged evidence and keys (gate 1), and nothing about the receipt is relaxed (gate 3).
// - The one wall-clock comparison is the refusal of a receipt signed in the future (its `iat`
//   later than the moment of the check by more than CLOCK_TOLERANCE_S), made only once the
//   signature verified, so a forgery is still reported as a forgery.
// - Live eligibility (`exp`, and whether it has passed) is reported as a typed field and never
//   feeds the verdict. The signing time is Sess's own assertion: a decision bundle carries no
//   public timestamp, so `public_timestamp_verified` is false (gate 4).
// - With the issuer's key history the receipt is verified under the history's published material
//   for the issuer, then its key's standing is judged at the signed `iat`: an active key from
//   `activated_at`, a retired one inside activated_at..retired_at (`key_window` outside it), a
//   compromised one never (a bundle carries no independent evidence: `key_compromised`), withdrawn
//   material `key_withdrawn`, and a history that cannot be had `key_trust_unavailable`. Each is a
//   refusal (`valid: false`); there is no third verdict. The result carries the signing key's
//   status and dates as typed fields, with no sentence (Amendment 14 §3).
import {
  BUNDLE_LIMITS,
  CLOCK_TOLERANCE_S,
  verifyDecisionBundleWith,
  type BundleCheckWithHistory,
  type BundleRejection,
  type DecisionBundleVerification,
  type ExpectedBundleContext,
} from './bundle.js';
import { SessError } from '../errors.js';
import type { DeepReadonly } from './json.js';
import {
  verifyClosingReceiptWith,
  type ClosingReceiptClaims,
  type VerifyClosingReceiptInput,
} from './closing.js';
import {
  keyHistoryLoader,
  signingKeyFor,
  type KeyHistoryLoader,
  type KeyHistorySource,
  type KeyStandingRejection,
  type ReceiptKeyHistoryOption,
  type ReceiptSigningKey,
} from './key-history.js';
import {
  isKeyLookupError,
  KEY_SET_MESSAGES,
  resolvedKeySetError,
  validateKeySet,
  type ReceiptKeySet,
} from './verify.js';

/** What the historical check answers, as its result names it. */
export const RECEIPT_AUTHENTICITY_CHECK = 'authenticity_at_signing';

export interface CheckReceiptAuthenticityOptions {
  /** The issuer the caller trusts (the receipt's `iss`). */
  issuer: string;
  /**
   * The issuer's public verification keys the caller trusts. Keys inside a bundle are never used.
   * Required without `keyHistory`; with it, the history's published material is used instead.
   */
  trustedKeys?: ReceiptKeySet;
  /**
   * The issuer's receipt key history: `'fetch'` reads
   * `<issuer>/.well-known/sess-receipt-key-history.json` once (the issuer must then be a bare
   * https origin), or pass a history you hold. Without it the trusted keys alone decide and no
   * key's standing is judged.
   */
  keyHistory?: ReceiptKeyHistoryOption;
  /** Application context from the caller's trusted configuration, never from the bundle. */
  expectedContext?: ExpectedBundleContext;
  signal?: AbortSignal;
}

/** Every reason the historical check gives: the bundle check's, and a key's standing. */
export type ReceiptAuthenticityRejection = BundleRejection | KeyStandingRejection;

/**
 * The historical check's result: the bundle check's members, judged at the receipt's own signing
 * time, plus typed fields. `checked_at` is the moment the check ran. A refusal is a result, never
 * an exception; `valid` is false for every reason, key-standing reasons included.
 */
export interface ReceiptAuthenticityCheck extends Omit<DecisionBundleVerification, 'reason'> {
  reason: ReceiptAuthenticityRejection | null;
  /** What was asked: always `authenticity_at_signing`. */
  check: typeof RECEIPT_AUTHENTICITY_CHECK;
  /** The instant every check was judged at: the receipt's signed `iat` (UTC); null without one. */
  judged_at: string | null;
  /**
   * Live eligibility, reported and never part of the verdict: the receipt's `exp` and whether it
   * has passed at `checked_at` (when `exp` is at or before that second, as the live check
   * decides). Null unless the result is valid.
   */
  live_eligibility: { expires_at: string; expired: boolean } | null;
  /**
   * When Sess says the answer was accepted, and whether a public timestamp confirms it. A decision
   * bundle carries no witness evidence, so this check never verifies one: the time is Sess's own
   * record. Null unless the result is valid.
   */
  signing_time: { answered_at: string; public_timestamp_verified: false } | null;
  /**
   * The signing key's status and dates as the key history holds them: for a valid result checked
   * with a key history, and for a refusal for the key (`key_window`, `key_compromised`,
   * `key_withdrawn`). Null otherwise: no key history, none to be had (`key_trust_unavailable`), a
   * key the issuer never used, or a refusal for any other reason.
   */
  signing_key: ReceiptSigningKey | null;
}

const COMPACT_JWS = /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]*$/;
const isObject = (v: unknown): v is Record<string, unknown> =>
  v !== null && typeof v === 'object' && !Array.isArray(v);

/**
 * The receipt's `iat` as its payload states it (unverified), read once and bounded: a compact JWS
 * within the bundle's receipt bound, whose payload's `iat` is a nonnegative safe integer that names
 * a valid Date. Null for anything else.
 */
function signedIssuedAt(jws: unknown): number | null {
  if (typeof jws !== 'string' || jws.length > BUNDLE_LIMITS.receiptChars) return null;
  if (!COMPACT_JWS.test(jws)) return null;
  try {
    const payload = JSON.parse(
      Buffer.from(jws.split('.')[1] as string, 'base64url').toString('utf8'),
    ) as unknown;
    const iat = isObject(payload) ? payload.iat : undefined;
    if (typeof iat !== 'number' || !Number.isSafeInteger(iat) || iat < 0) return null;
    return Number.isNaN(new Date(iat * 1000).getTime()) ? null : iat;
  } catch {
    return null;
  }
}

/**
 * Without a readable `iat` the receipt cannot verify here; the epoch, a valid sentinel, is passed so
 * the bundle check returns its ordinary typed rejection and no live clock decides.
 */
const SIGNING_SENTINEL = new Date(0);

/** Reasons the bundle check gives only once the receipt's own signature and claims verified. */
const AFTER_RECEIPT: ReadonlySet<ReceiptAuthenticityRejection> = new Set([
  'key_window',
  'key_compromised',
  'surface_mismatch',
  'input_mismatch',
  'context_mismatch',
]);

/**
 * The named historical check of a decision bundle (bundle-v1 or bundle-v2). It runs the bundle
 * check at the receipt's own signed `iat`, so every check (shape and bounds, the receipt, the key's
 * standing, the contents, the caller's expected context) is judged at signing time, and refuses a
 * receipt signed in the future (`not_yet_valid`). Crossing `exp` never changes its verdict.
 * Never throws for anything about the bundle; throws a TypeError only for invalid options.
 */
export async function checkReceiptAuthenticity(
  bundle: unknown,
  options: CheckReceiptAuthenticityOptions,
): Promise<ReceiptAuthenticityCheck> {
  if (typeof options?.issuer !== 'string' || options.issuer.length === 0)
    throw new TypeError('checkReceiptAuthenticity needs a non-empty trusted issuer');
  let loader: KeyHistoryLoader | undefined;
  try {
    loader = keyHistoryLoader(options.keyHistory);
  } catch {
    throw new TypeError("keyHistory must be 'fetch' or the issuer's receipt key history");
  }
  if (loader === undefined && !options.trustedKeys)
    throw new TypeError('checkReceiptAuthenticity needs trustedKeys or a keyHistory');
  const checkedAt = new Date();
  const iat = signedIssuedAt(isObject(bundle) ? bundle.receipt : undefined);
  const judged_at = iat === null ? null : new Date(iat * 1000).toISOString();
  // Invalid trusted keys or context throw the bundle check's TypeError; a cancelled check stays
  // cancelled. Nothing about the bundle throws.
  const verdict: BundleCheckWithHistory = await verifyDecisionBundleWith(
    bundle,
    {
      issuer: options.issuer,
      ...(options.trustedKeys ? { trustedKeys: options.trustedKeys } : {}),
      ...(options.expectedContext !== undefined ? { expectedContext: options.expectedContext } : {}),
      now: iat === null ? SIGNING_SENTINEL : new Date(iat * 1000),
    },
    loader,
    options.signal,
  );
  const { signing_key: verdictKey, ...rest } = verdict;
  const base = { ...rest, checked_at: checkedAt.toISOString() };
  const result = (
    v: Omit<
      ReceiptAuthenticityCheck,
      'check' | 'judged_at' | 'live_eligibility' | 'signing_time' | 'signing_key'
    >,
    signing_key: ReceiptSigningKey | null,
  ): ReceiptAuthenticityCheck => ({
    ...v,
    check: RECEIPT_AUTHENTICITY_CHECK,
    judged_at,
    live_eligibility: null,
    signing_time: null,
    signing_key,
  });
  const refused = (reason: ReceiptAuthenticityRejection) =>
    result(
      {
        ...base,
        valid: false,
        reason,
        content: 'not_checked',
        context: { status: 'not_checked', checked: verdict.context.checked, mismatches: [] },
        application_purpose: 'unchecked',
        actor: null,
        receipt: null,
      },
      null,
    );
  // At its own signing time a receipt cannot have expired: `expired` means `exp` is not after
  // `iat`, claims out of the form Sess signs.
  if (verdict.reason === 'expired') return refused('claims');
  const receiptVerified = verdict.valid || (verdict.reason !== null && AFTER_RECEIPT.has(verdict.reason));
  // A receipt that verified at the sentinel was not judged at its signing time: out of form.
  if (receiptVerified && iat === null) return refused('claims');
  if (receiptVerified && iat !== null && iat > Math.floor(checkedAt.getTime() / 1000) + CLOCK_TOLERANCE_S)
    return refused('not_yet_valid');
  if (!verdict.valid || verdict.receipt === null) return result(base, verdictKey ?? null);
  return {
    ...base,
    check: RECEIPT_AUTHENTICITY_CHECK,
    judged_at,
    live_eligibility: {
      expires_at: verdict.receipt.expires_at,
      expired:
        Math.floor(Date.parse(verdict.receipt.expires_at) / 1000) <= Math.floor(checkedAt.getTime() / 1000),
    },
    signing_time: { answered_at: verdict.receipt.accepted_at, public_timestamp_verified: false },
    signing_key: verdictKey ?? null,
  };
}

// ------------------------------------------------------------------------------------------------
// The closing receipt (Decision 0016 §5: Amendment 14's authenticity interface and key history
// apply to it)
// ------------------------------------------------------------------------------------------------

/**
 * What the closing receipt is checked against: verifyClosingReceipt's input, the caller's trusted
 * issuer, workspace and optional Session, closure and round-set bindings. With `keyHistory` the
 * caller's `keys` or `keyResolver` may be left out (the history's published material decides).
 */
export type CheckClosingAuthenticityInput = Omit<VerifyClosingReceiptInput, 'keys' | 'keyResolver'> &
  Partial<Pick<VerifyClosingReceiptInput, 'keys' | 'keyResolver'>>;

export interface CheckClosingAuthenticityOptions {
  /**
   * The issuer's receipt key history: `'fetch'` reads
   * `<issuer>/.well-known/sess-receipt-key-history.json` once, or pass a history you hold. Without
   * it the caller's keys alone decide and no key's standing is judged.
   */
  keyHistory?: ReceiptKeyHistoryOption;
  signal?: AbortSignal;
}

/** Why a closing receipt is refused: its own check's first failure, or its key's standing. */
export type ClosingAuthenticityRejection =
  | 'receipt_malformed'
  | 'algorithm'
  | 'header'
  | 'unknown_kid'
  | 'type'
  | 'signature'
  | 'issuer'
  | 'audience'
  | 'unsupported'
  | 'claims'
  /** The receipt does not name the Session or closure the caller expected. */
  | 'context_mismatch'
  /** The supplied round receipts are not exactly the set the closing receipt signs. */
  | 'rounds'
  /** A later closing-receipt format than this release reads: update @sess.si/sdk. */
  | 'newer'
  /**
   * Its verified `iat` is later than the moment of the check by more than the clock tolerance
   * (CLOCK_TOLERANCE_S, as checkReceiptAuthenticity): signed in the future.
   */
  | 'not_yet_valid'
  | KeyStandingRejection;

/** verifyClosingReceipt's codes, as the historical check reports them (as `sess verify` does). */
const CLOSING_REASONS: Readonly<Record<string, ClosingAuthenticityRejection>> = Object.freeze({
  MALFORMED_RECEIPT: 'receipt_malformed',
  UNSUPPORTED_ALGORITHM: 'algorithm',
  UNSUPPORTED_HEADER: 'header',
  UNKNOWN_KEY_ID: 'unknown_kid',
  UNSUPPORTED_TYPE: 'type',
  INVALID_SIGNATURE: 'signature',
  ISSUER_MISMATCH: 'issuer',
  AUDIENCE_MISMATCH: 'audience',
  UNSUPPORTED_RECEIPT_VERSION: 'unsupported',
  INVALID_CLAIMS: 'claims',
  NON_CANONICAL_PAYLOAD: 'claims',
  RECORD_BINDING_MISMATCH: 'context_mismatch',
  CLOSING_ROUNDS_MISMATCH: 'rounds',
  RECEIPT_NEWER: 'newer',
  KEY_WINDOW: 'key_window',
  KEY_COMPROMISED: 'key_compromised',
  KEY_TRUST_UNAVAILABLE: 'key_trust_unavailable',
  KEY_WITHDRAWN: 'key_withdrawn',
});

/** The caller's input, not the receipt: these stay errors (TypeError). */
const CLOSING_INPUT_ERRORS = new Set(['VERIFICATION_CONTEXT_MISSING', 'INVALID_VERIFICATION_INPUT']);

/**
 * The historical check's result for a closing receipt. A refusal is a result, never an exception.
 * `valid` true says only that Sess's key signed this closing receipt, in its key's standing, with
 * the bindings the caller named; it is not a receipt for any one answer, and without supplied
 * rounds (`round_set` `not_checked`) it says nothing about which round receipts you hold.
 */
export interface ClosingAuthenticityCheck {
  valid: boolean;
  reason: ClosingAuthenticityRejection | null;
  /** What was asked: always `authenticity_at_signing`. */
  check: typeof RECEIPT_AUTHENTICITY_CHECK;
  /** The moment the check ran, RFC 3339 UTC. */
  checked_at: string;
  /** The closing receipt's signed `iat` (UTC) as its payload states it; null without one. */
  judged_at: string | null;
  /** Always null: a closing receipt has no `exp`, so it has no live eligibility to report. */
  live_eligibility: null;
  /**
   * The Session and closure bindings the caller supplied (`session_id`, `closure_id`): `verified`
   * when every one matched, `unchecked` when none was supplied, `mismatch` for a context refusal,
   * `not_checked` when the receipt was refused before them.
   */
  context: {
    status: 'verified' | 'unchecked' | 'mismatch' | 'not_checked';
    checked: ('session_id' | 'closure_id')[];
  };
  /**
   * `matched`: the supplied round receipts are exactly, in order, the set the closing receipt
   * signs. `not_checked`: none were supplied, or the receipt was refused before them.
   */
  round_set: 'matched' | 'not_checked';
  /** The verified claims; null unless valid. */
  claims: DeepReadonly<ClosingReceiptClaims> | null;
  /**
   * The signing key's status and dates as the key history holds them: for a valid result checked
   * with a key history, and for a refusal for the key (`key_window`, `key_compromised`,
   * `key_withdrawn`). Null otherwise.
   */
  signing_key: ReceiptSigningKey | null;
}

/** The protected header's kid, unverified; '' without one. */
function headerKid(jws: unknown): string {
  if (typeof jws !== 'string' || !COMPACT_JWS.test(jws)) return '';
  try {
    const header = JSON.parse(
      Buffer.from(jws.split('.')[0] as string, 'base64url').toString('utf8'),
    ) as unknown;
    return isObject(header) && typeof header.kid === 'string' ? header.kid : '';
  } catch {
    return '';
  }
}

/**
 * The named historical check of a closing receipt: verifyClosingReceipt's checks (format, key,
 * type, signature, issuer, workspace, claims, and the Session, closure and round-set bindings the
 * caller supplied), and with a key history the receipt checked under the history's published
 * material for the issuer, then its key's standing at its signed `iat`; once all of that passed, a
 * closing receipt signed in the future is refused as `not_yet_valid`. Every refusal is a typed
 * result; throws a TypeError only for invalid input or options (no trusted issuer or workspace,
 * malformed bindings or rounds, keys and a resolver both, no keys without a history, keys that are
 * not a key set), and passes on a cancellation, or a key resolver's failure
 * (`KEY_RESOLUTION_FAILED`, or the error of a key set it returned that is not one).
 */
export async function checkClosingAuthenticity(
  input: CheckClosingAuthenticityInput,
  options: CheckClosingAuthenticityOptions = {},
): Promise<ClosingAuthenticityCheck> {
  let base: KeyHistoryLoader | undefined;
  try {
    base = keyHistoryLoader(options?.keyHistory);
  } catch {
    throw new TypeError("keyHistory must be 'fetch' or the issuer's receipt key history");
  }
  // The history the check used, kept for the signing key's facts.
  let source: KeyHistorySource | undefined;
  const loader: KeyHistoryLoader | undefined = base
    ? async (issuer, signal) => (source = await base(issuer, signal))
    : undefined;
  const checkedAtDate = new Date();
  const checkedAt = checkedAtDate.toISOString();
  const receipt = input?.receipt;
  const iat = signedIssuedAt(receipt);
  const judged_at = iat === null ? null : new Date(iat * 1000).toISOString();
  const issuer = input?.issuer;
  const rawExpected = input?.expected;
  const rounds = input?.rounds;
  const expected = rawExpected ?? {};
  const checked = [
    ...(expected.sessionId !== undefined ? (['session_id'] as const) : []),
    ...(expected.closureId !== undefined ? (['closure_id'] as const) : []),
  ];
  const rest = {
    check: RECEIPT_AUTHENTICITY_CHECK,
    checked_at: checkedAt,
    judged_at,
    live_eligibility: null,
  } as const;
  // The keys are trust input, never evidence (L-1062). Keys the caller supplies are checked first,
  // as checkReceiptAuthenticity checks its trusted keys: invalid ones are a TypeError.
  // Only this SDK's fixed text is used, never anything caught from the value itself.
  const suppliedKeys = input?.keys;
  let keys: ReceiptKeySet | undefined;
  if (suppliedKeys !== undefined)
    try {
      keys = validateKeySet(suppliedKeys);
    } catch (e) {
      const own = resolvedKeySetError(e);
      const message =
        own.code === 'KEY_RESOLUTION_FAILED'
          ? (KEY_SET_MESSAGES.INVALID_KEY_SET?.[0] as string)
          : own.message;
      throw new TypeError(`checkClosingAuthenticity: ${message}`);
    }
  try {
    // Each field read once, as the caller's object holds it (own or inherited), and the checked
    // keys in place of the supplied ones.
    const verified = await verifyClosingReceiptWith(
      {
        receipt,
        issuer,
        audience: input?.audience,
        expected: rawExpected,
        rounds,
        keys,
        keyResolver: input?.keyResolver,
      } as VerifyClosingReceiptInput,
      options?.signal ? { signal: options.signal } : {},
      loader,
    );
    // Signed in the future: refused only now, after the signature and claims
    // verified, so a forgery is still a forgery; the same tolerance as checkReceiptAuthenticity.
    if (verified.claims.iat > Math.floor(checkedAtDate.getTime() / 1000) + CLOCK_TOLERANCE_S)
      return {
        valid: false,
        reason: 'not_yet_valid',
        ...rest,
        context: { status: 'not_checked', checked },
        round_set: 'not_checked',
        claims: null,
        signing_key: null,
      };
    return {
      valid: true,
      reason: null,
      ...rest,
      context: { status: checked.length > 0 ? 'verified' : 'unchecked', checked },
      round_set: rounds !== undefined ? 'matched' : 'not_checked',
      claims: verified.claims,
      signing_key: verified.signingKey ?? null,
    };
  } catch (e) {
    if (!(e instanceof SessError) || (e.kind !== 'receipt_verification' && e.kind !== 'receipt_newer'))
      throw e;
    const code = e.code ?? '';
    if (CLOSING_INPUT_ERRORS.has(code) || code === 'INVALID_KEY_HISTORY')
      throw new TypeError(`checkClosingAuthenticity: ${e.message}`);
    // The keys could not be had (the resolver failed, or the set it returned is not one): nothing
    // about the receipt was judged, so no reason is given. Only the lookup's own fresh errors, with
    // this SDK's fixed text, are passed on; an imitation from anywhere else is not.
    if (isKeyLookupError(e)) throw e;
    const reason = CLOSING_REASONS[code] ?? 'receipt_malformed';
    const forTheKey = reason === 'key_window' || reason === 'key_compromised' || reason === 'key_withdrawn';
    return {
      valid: false,
      reason,
      ...rest,
      context: { status: reason === 'context_mismatch' ? 'mismatch' : 'not_checked', checked },
      round_set: 'not_checked',
      claims: null,
      signing_key: forTheKey ? signingKeyFor(source, issuer, headerKid(receipt)) : null,
    };
  }
}
