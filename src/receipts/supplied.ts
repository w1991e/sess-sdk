// checkReceiptFile: an independent check of a receipt file someone supplies, with the SDK's own
// verifiers and the trusted issuer's published key material only. It is the check `sess verify`
// makes, given bytes rather than a path, and returned as one typed result with no sentences.
//
// Genuine and usable are two checks, reported apart:
// - Genuine when signed (`genuine_at_signing`): the historical checks, checkReceiptAuthenticity and
//   checkClosingAuthenticity, under the issuer's receipt key history, judged at the receipt's own
//   signed time. A receipt signed by a key since retired is genuine when the history shows the key
//   active then; a key the history does not hold is not; a history that cannot be had is
//   unavailable, never a refusal.
// - Usable now (`eligible_now`): verifyDecisionBundle under the issuer's currently published keys at
//   the given time. A retired key is no longer among them, so its receipt is genuine but not usable.
//
// - A decision bundle: both checks.
// - A kept file (keep-v1 to keep-v4), read by the same reader `sess verify` uses: each round with
//   content as a decision bundle, and keep-v4's closing receipt with checkClosingAuthenticity over
//   the file's round receipts in their order (complete round coverage).
// - A receipt PDF from Sess: the one kept file embedded in it, read by the bounded receipt PDF
//   extractor. The visible pages are never read, so no text around the record is treated as signed.
// - A closing receipt alone: checkClosingAuthenticity, with no round set to compare.
// - A receipt record (archival envelope): Sess's public check at the trusted issuer, POST
//   /v1/receipts/verify-archival, with no credential. The record is first checked against its
//   contract's shape (size, fields, types); one that does not have it is refused and nothing is
//   sent. What is sent is the checked record, re-serialized: exactly its contract's fields, the
//   parts the contract leaves open (the signed core or projection, the revision envelope, each
//   evidence entry) as supplied. A record Sess made holds no question or answer.
//
// Keys inside a file are never used. Nothing named in the file is fetched or read: the only
// requests are one GET each of `<issuer>/.well-known/sess-receipt-key-history.json` and
// `<issuer>/.well-known/sess-receipt-keys.json`, or, for a receipt record, that one POST. A file
// refused before its check sends nothing. A receipt shows what Sess accepted from someone holding
// the link, never who answered or that anything was done afterwards.
import { isKeptFile, MAX_KEPT_FILE_BYTES, readKeptFile, type KeptRead } from '../cli/kept.js';
import { fetchPublishedKeys, keySetUrl, type FetchKeys } from '../cli/keys.js';
import {
  checkClosingAuthenticity,
  checkReceiptAuthenticity,
  type ClosingAuthenticityCheck,
} from './authenticity.js';
import { verifyDecisionBundle, type ExpectedBundleContext } from './bundle.js';
import { fetchReceiptKeyHistory, type ReceiptKeyHistory } from './key-history.js';
import { extractReceiptPdfRecord } from './pdf-extract.js';
import type { ReceiptKeySet } from './verify.js';

/** What the file is, as the check read it. */
export type ReceiptFileKind =
  'decision_bundle' | 'kept_file' | 'receipt_pdf' | 'closing_receipt' | 'archival_envelope' | 'unrecognized';
/**
 * `verified`: everything in the file was checked and nothing failed. `invalid`: something checked
 * failed. `partially_checked`: nothing failed, but not everything could be checked (no content).
 * `unsupported`: not a file this check reads, or newer than it. `unavailable`: the keys or the
 * public check could not be had; nothing was judged.
 */
export type ReceiptFileOutcome = 'verified' | 'invalid' | 'partially_checked' | 'unsupported' | 'unavailable';
export type ReceiptFileGenuine = 'yes' | 'no' | 'not_checked';
export type ReceiptFileEligible = 'yes' | 'expired' | 'no' | 'not_applicable' | 'not_checked';

/** One answer of the file. */
export interface ReceiptFileAnswer {
  /** Its position in the file, from 1. */
  answer: number;
  outcome: 'verified' | 'invalid' | 'unsupported' | 'not_checked';
  reason: string | null;
  /** Genuine, judged at the moment Sess signed it. */
  genuine_at_signing: ReceiptFileGenuine;
  /** Valid now: an old genuine receipt can be expired. */
  eligible_now: ReceiptFileEligible;
  content: 'verified' | 'mismatch' | 'not_included' | 'not_checked';
  /** When Sess says it accepted the answer: only when the receipt is genuine. */
  signed_at?: string;
  /** The accepted action and data: only when the content verified against the receipt. */
  decision?: { action: string; data: unknown };
}

/** The result: each dimension on its own, and what was sent. JSON-serializable. */
export interface ReceiptFileCheck {
  kind: ReceiptFileKind;
  outcome: ReceiptFileOutcome;
  /** A stable word for the first reason the outcome is not `verified`, else null. */
  reason: string | null;
  genuine_at_signing: ReceiptFileGenuine;
  eligible_now: ReceiptFileEligible;
  content: 'verified' | 'mismatch' | 'partial' | 'not_included' | 'not_checked';
  /** Whether the file holds exactly the answers its closing receipt signs, in their order. */
  rounds: 'complete' | 'mismatch' | 'not_established' | 'not_applicable' | 'not_checked';
  answers: ReceiptFileAnswer[];
  /** The verified Session's identifiers (and, from a closing receipt, how it ended). */
  session?: {
    session_id: string;
    workspace_id: string;
    ended_at?: string;
    end_cause?: string;
    answers_signed?: number;
  };
  issuer: string;
  checked_at: string;
  /**
   * What left this process: nothing; `key_request`, the GETs of the issuer's receipt key history
   * and published keys (no credential); or `record_to_issuer`, a receipt record to the issuer's
   * public check (no credential). A record is sent only once it has its contract's shape, and
   * what is sent is the record as checked here (re-serialized from what was checked, so no field
   * outside its contract, and no duplicate of a checked field, ever leaves). The parts the
   * contract leaves open (the signed core or projection, the revision envelope and each evidence
   * entry) are sent as supplied. A record that does not have its shape sends nothing.
   */
  sent: 'nothing' | 'key_request' | 'record_to_issuer';
}

/** What the caller expects the receipt to be for: each value given must match. */
export interface ReceiptFileExpectation {
  workspace_id?: string;
  session_id?: string;
  /** One answer only (a decision bundle or a receipt record); otherwise `expected_one_answer`. */
  event_id?: string;
  revision?: number;
  action_id?: string;
}

/**
 * What to do with a supplied receipt record (archival envelope), the one kind checked by sending
 * it to the issuer's public check. `check` (the default): every kind is checked. `refuse`: a
 * record is refused here and nothing is sent; every other kind is checked. `only`: only a record
 * is checked; anything else is refused here and nothing is sent.
 */
export type ArchivalRecordMode = 'check' | 'refuse' | 'only';

/** The reason of a record refused under `archivalRecord: 'refuse'` (nothing sent). */
export const ARCHIVAL_RECORD_REFUSED = 'archival_record_refused';
/** The reason of anything but a record refused under `archivalRecord: 'only'` (nothing sent). */
export const ARCHIVAL_RECORD_REQUIRED = 'archival_record_required';

const ARCHIVAL_RECORD_MODES: ReadonlySet<unknown> = new Set(['check', 'refuse', 'only']);

export interface CheckReceiptFileOptions {
  /** The trusted issuer, an https origin from your own configuration, never from the file. */
  issuer: string;
  expected?: ReceiptFileExpectation;
  /** The fetch for the keys and the public record check (default: the global fetch). */
  fetch?: FetchKeys;
  /** The time eligibility is judged at (default: now). */
  now?: Date;
  /** Sent as User-Agent on the public record check. */
  userAgent?: string;
  /**
   * Whether a supplied receipt record may be checked, or is the only kind that may (default
   * `check`). A file refused by it is `unsupported`, with the reason ARCHIVAL_RECORD_REFUSED or
   * ARCHIVAL_RECORD_REQUIRED, and nothing is sent.
   */
  archivalRecord?: ArchivalRecordMode;
}

const PDF_MAGIC = '%PDF-';
const COMPACT_JWS = /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/;
const SESS_TYP = /^sess-[a-z0-9]+(?:-[a-z0-9]+)*\+jwt$/;
const QR_VERIFY_LINK = 'https://sess.si/verify#';
const ARCHIVAL_TYPES = new Set(['sess.archival-envelope', 'sess.archival-person-envelope']);
const ARCHIVAL_PATH = '/v1/receipts/verify-archival';
const ARCHIVAL_TIMEOUT_MS = 5_000;
const MAX_ARCHIVAL_RESPONSE_BYTES = 256 * 1024;

type Answer = ReceiptFileAnswer;
type Base = { issuer: string; checked_at: string };

const isRecord = (v: unknown): v is Record<string, unknown> =>
  v !== null && typeof v === 'object' && !Array.isArray(v);

/** A compact JWS's header or payload member, unverified (only to route the check). */
function peek(jws: string, part: 0 | 1, member: string): unknown {
  try {
    const v = JSON.parse(
      Buffer.from(jws.split('.')[part] as string, 'base64url').toString('utf8'),
    ) as unknown;
    return isRecord(v) ? v[member] : undefined;
  } catch {
    return undefined;
  }
}
function decodeUtf8(bytes: Uint8Array): string | undefined {
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    return undefined;
  }
}
function parseJson(text: string): { ok: true; value: unknown } | { ok: false } {
  try {
    return { ok: true, value: JSON.parse(text) as unknown };
  } catch {
    return { ok: false };
  }
}

type Classified =
  | { kind: 'decision_bundle'; bundle: unknown }
  | { kind: 'kept_file' | 'receipt_pdf'; file: Record<string, unknown> }
  | { kind: 'closing_receipt'; receipt: string }
  | { kind: 'archival_envelope'; text: string }
  | { kind: ReceiptFileKind; refused: ReceiptFileOutcome; reason: string };

/** What the supplied bytes are. Reads nothing else and sends nothing. */
function classify(bytes: Uint8Array, given: string | undefined): Classified {
  if (bytes.length > MAX_KEPT_FILE_BYTES)
    return { kind: 'unrecognized', refused: 'unsupported', reason: 'too_large' };
  if (Buffer.from(bytes.subarray(0, PDF_MAGIC.length)).toString('latin1') === PDF_MAGIC) {
    // The embedded record only: the extractor never reads the pages.
    const extracted = extractReceiptPdfRecord(bytes);
    if (!extracted.ok)
      return { kind: 'receipt_pdf', refused: 'unsupported', reason: `pdf_${extracted.reason}` };
    const json = parseJson(extracted.text);
    if (!json.ok || !isKeptFile(json.value))
      return { kind: 'receipt_pdf', refused: 'unsupported', reason: 'pdf_no_record' };
    return { kind: 'receipt_pdf', file: json.value };
  }
  const text = given ?? decodeUtf8(bytes);
  if (text === undefined) return { kind: 'unrecognized', refused: 'unsupported', reason: 'unrecognized' };
  const trimmed = text.trim();
  if (COMPACT_JWS.test(trimmed)) {
    const typ = peek(trimmed, 0, 'typ');
    if (typ === 'sess-closing-receipt+jwt') return { kind: 'closing_receipt', receipt: trimmed };
    // One answer's receipt without its content: its question and answer cannot be checked.
    if (typ === 'sess-receipt+jwt' || typ === 'sess-receipt-2+jwt')
      return { kind: 'unrecognized', refused: 'unsupported', reason: 'receipt_without_content' };
    if (typeof typ === 'string' && SESS_TYP.test(typ))
      return { kind: 'unrecognized', refused: 'unsupported', reason: 'newer' };
  }
  if (trimmed.startsWith(QR_VERIFY_LINK) || /^[A-Za-z0-9_-]{32,}$/.test(trimmed))
    return { kind: 'unrecognized', refused: 'unsupported', reason: 'receipt_code' };
  const json = parseJson(text);
  if (!json.ok) return { kind: 'unrecognized', refused: 'unsupported', reason: 'unrecognized' };
  if (isKeptFile(json.value)) return { kind: 'kept_file', file: json.value };
  const value = json.value;
  if (!isRecord(value)) return { kind: 'unrecognized', refused: 'unsupported', reason: 'unrecognized' };
  if (typeof value.type === 'string' && ARCHIVAL_TYPES.has(value.type))
    return { kind: 'archival_envelope', text };
  if (value.type === 'sess.decision-bundle') return { kind: 'decision_bundle', bundle: value };
  return { kind: 'unrecognized', refused: 'unsupported', reason: 'unrecognized' };
}

const roundOnly = (e: ReceiptFileExpectation) =>
  e.event_id !== undefined || e.revision !== undefined || e.action_id !== undefined;

function contextOf(e: ReceiptFileExpectation, oneAnswer: boolean): ExpectedBundleContext | undefined {
  const c: ExpectedBundleContext = {};
  if (e.workspace_id !== undefined) {
    c.audience = e.workspace_id;
    c.workspaceId = e.workspace_id;
  }
  if (e.session_id !== undefined) c.sessionId = e.session_id;
  if (oneAnswer) {
    if (e.event_id !== undefined) c.eventId = e.event_id;
    if (e.revision !== undefined) c.revision = e.revision;
    if (e.action_id !== undefined) c.actionId = e.action_id;
  }
  return Object.keys(c).length > 0 ? c : undefined;
}

function refused(
  kind: ReceiptFileKind,
  outcome: ReceiptFileOutcome,
  reason: string,
  base: Base,
  sent: ReceiptFileCheck['sent'],
  genuine: ReceiptFileGenuine = 'not_checked',
): ReceiptFileCheck {
  return {
    kind,
    outcome,
    reason,
    genuine_at_signing: genuine,
    eligible_now: 'not_checked',
    content: 'not_checked',
    rounds: 'not_checked',
    answers: [],
    ...base,
    sent,
  };
}

/**
 * Checks a receipt file someone supplies (its bytes, or its text) against the trusted issuer's
 * published keys. Never throws for anything about the file: a file it cannot read, or one that
 * fails, is a result. Throws a TypeError only when the issuer is not an https origin, or when
 * `archivalRecord` is given and is not one of its values.
 */
export async function checkReceiptFile(
  file: Uint8Array | string,
  options: CheckReceiptFileOptions,
): Promise<ReceiptFileCheck> {
  const issuer = options?.issuer;
  const keysUrl = typeof issuer === 'string' ? keySetUrl(issuer) : undefined;
  if (keysUrl === undefined || typeof issuer !== 'string')
    throw new TypeError('checkReceiptFile needs a trusted issuer that is an https origin');
  // Only an absent option takes the default: null, like any other value, is refused.
  const mode = options.archivalRecord === undefined ? 'check' : options.archivalRecord;
  if (!ARCHIVAL_RECORD_MODES.has(mode))
    throw new TypeError("checkReceiptFile's archivalRecord is 'check', 'refuse' or 'only'");
  const fetchImpl: FetchKeys = options.fetch ?? ((url, init) => globalThis.fetch(url, init));
  const now = options.now ?? new Date();
  const expected = options.expected ?? {};
  const base: Base = { issuer, checked_at: now.toISOString() };
  const text = typeof file === 'string' ? file : undefined;
  const bytes = typeof file === 'string' ? Buffer.from(file, 'utf8') : file;

  // The file first: a file refused here never causes a request.
  const c = classify(bytes, text);
  // Which kinds the caller lets through, before anything else about the file: a record where
  // records are refused, or anything else where only a record is checked, sends nothing.
  if (mode === 'refuse' && c.kind === 'archival_envelope')
    return refused(c.kind, 'unsupported', ARCHIVAL_RECORD_REFUSED, base, 'nothing');
  if (mode === 'only' && c.kind !== 'archival_envelope')
    return refused(c.kind, 'unsupported', ARCHIVAL_RECORD_REQUIRED, base, 'nothing');
  if ('refused' in c) return refused(c.kind, c.refused, c.reason, base, 'nothing');
  if (
    (c.kind === 'kept_file' || c.kind === 'receipt_pdf' || c.kind === 'closing_receipt') &&
    roundOnly(expected)
  )
    return refused(c.kind, 'unsupported', 'expected_one_answer', base, 'nothing');
  if (c.kind === 'archival_envelope') {
    // The record goes to the issuer, so it is checked against the contract's shape first: a record
    // over the contract's size, an unexpected field, a wrong type or a missing one is refused
    // here, and nothing is sent. What is sent is the checked value, re-serialized: a field the
    // parser dropped (a duplicate key) or anything beside the JSON never leaves.
    if (Buffer.byteLength(c.text, 'utf8') > ARCHIVAL_RECORD_MAX_BYTES)
      return refused(c.kind, 'unsupported', 'too_large', base, 'nothing');
    const parsed = parseJson(c.text);
    if (!parsed.ok || archivalEnvelopeProblem(parsed.value) !== undefined)
      return refused(c.kind, 'invalid', 'malformed', base, 'nothing');
    return archival(JSON.stringify(parsed.value), expected, issuer, fetchImpl, base, options.userAgent);
  }

  // A kept file is read before anything is fetched: one that cannot be read sends nothing.
  let kept: Extract<KeptRead, { ok: true }> | undefined;
  if (c.kind === 'kept_file' || c.kind === 'receipt_pdf') {
    const read = readKeptFile(c.file);
    if (!read.ok)
      return read.reason === 'newer'
        ? refused(c.kind, 'unsupported', 'newer', base, 'nothing')
        : refused(c.kind, 'invalid', 'kept_malformed', base, 'nothing');
    kept = read;
  }

  // The key history decides "genuine when signed"; without it nothing is judged (never a refusal).
  const read = await fetchReceiptKeyHistory(issuer, { fetch: fetchImpl });
  if (!read.ok) return refused(c.kind, 'unavailable', 'key_trust_unavailable', base, 'key_request');
  const history = read.history;
  // The currently published keys decide "usable now".
  const published = await fetchPublishedKeys(keysUrl, fetchImpl);
  if (!published.ok) return refused(c.kind, 'unavailable', `keys_${published.why}`, base, 'key_request');
  const keys = published.keys;

  if (c.kind === 'decision_bundle') {
    const round = await checkRound(c.bundle, 1, issuer, history, keys, now, contextOf(expected, true));
    const a = round.answer;
    return {
      kind: c.kind,
      outcome:
        a.reason === 'key_trust_unavailable'
          ? 'unavailable'
          : a.outcome === 'not_checked'
            ? 'partially_checked'
            : a.outcome,
      reason: a.reason,
      genuine_at_signing: a.genuine_at_signing,
      eligible_now: a.eligible_now,
      content: a.content,
      rounds: 'not_applicable',
      answers: [a],
      ...(round.bound
        ? { session: { session_id: round.bound.session_id, workspace_id: round.bound.workspace_id } }
        : {}),
      ...base,
      sent: 'key_request',
    };
  }

  if (c.kind === 'closing_receipt') {
    const closing = await checkClosing(c.receipt, issuer, history, expected, undefined);
    const genuine = closing.valid;
    const newer = closing.reason === 'newer';
    const untrusted = closing.reason === 'key_trust_unavailable';
    return {
      kind: c.kind,
      outcome: genuine ? 'partially_checked' : newer ? 'unsupported' : untrusted ? 'unavailable' : 'invalid',
      reason: genuine ? 'content_not_included' : closing.reason,
      genuine_at_signing: genuine ? 'yes' : notJudged(closing.reason) ? 'not_checked' : 'no',
      eligible_now: genuine ? 'not_applicable' : 'not_checked',
      content: genuine ? 'not_included' : 'not_checked',
      rounds: genuine ? 'not_established' : 'not_checked',
      answers: [],
      ...(closing.claims ? { session: closingSession(closing.claims) } : {}),
      ...base,
      sent: 'key_request',
    };
  }

  // A kept file, on its own or from a receipt PDF.
  const fileRead = kept as Extract<KeptRead, { ok: true }>;
  const context = contextOf(expected, false);
  const rounds: RoundCheck[] = [];
  for (const [i, r] of fileRead.rounds.entries())
    rounds.push(
      r.bundle === null
        ? {
            answer: {
              answer: i + 1,
              outcome: 'not_checked',
              reason: 'content_not_included',
              genuine_at_signing: 'not_checked',
              eligible_now: 'not_checked',
              content: 'not_included',
            },
          }
        : await checkRound(r.bundle, i + 1, issuer, history, keys, now, context),
    );
  const answers = rounds.map((r) => r.answer);
  let roundsStatus: ReceiptFileCheck['rounds'] = 'not_established';
  let closingReason: string | null = null;
  let session: ReceiptFileCheck['session'];
  if (typeof fileRead.closing === 'string') {
    const closing = await checkClosing(
      fileRead.closing,
      issuer,
      history,
      expected,
      fileRead.rounds.map((r) => r.receipt),
    );
    if (closing.valid && closing.claims) {
      const cl = closing.claims;
      // Every answer checked must be of the closing receipt's issuer, workspace and Session.
      const foreign = rounds.some(
        (r) =>
          r.bound &&
          (r.bound.issuer !== cl.iss ||
            r.bound.workspace_id !== cl.workspace_id ||
            r.bound.session_id !== cl.session_id),
      );
      if (foreign) {
        roundsStatus = 'mismatch';
        closingReason = 'round_context';
      } else {
        roundsStatus = 'complete';
        session = closingSession(cl);
      }
    } else if (closing.reason === 'rounds') {
      roundsStatus = 'mismatch';
      closingReason = 'rounds';
    } else {
      roundsStatus = 'not_checked';
      closingReason =
        closing.reason === 'newer' || closing.reason === 'key_trust_unavailable'
          ? closing.reason
          : `closing_${closing.reason ?? 'receipt_malformed'}`;
    }
  }
  const first = rounds.find((r) => r.bound)?.bound;
  if (!session && first) session = { session_id: first.session_id, workspace_id: first.workspace_id };
  const failed = answers.find((a) => a.outcome === 'invalid');
  const closingFailed =
    closingReason !== null && closingReason !== 'newer' && closingReason !== 'key_trust_unavailable';
  const untrusted =
    closingReason === 'key_trust_unavailable' || answers.some((a) => a.reason === 'key_trust_unavailable');
  const outcome: ReceiptFileOutcome =
    failed || closingFailed
      ? 'invalid'
      : untrusted
        ? 'unavailable'
        : answers.some((a) => a.outcome === 'unsupported') || closingReason === 'newer'
          ? 'unsupported'
          : answers.some((a) => a.outcome === 'not_checked')
            ? 'partially_checked'
            : 'verified';
  const checked = answers.filter((a) => a.genuine_at_signing !== 'not_checked');
  const genuine: ReceiptFileGenuine = checked.some((a) => a.genuine_at_signing === 'no')
    ? 'no'
    : checked.length > 0
      ? 'yes'
      : 'not_checked';
  const eligible: ReceiptFileEligible =
    genuine !== 'yes'
      ? 'not_checked'
      : checked.some((a) => a.eligible_now === 'expired')
        ? 'expired'
        : checked.some((a) => a.eligible_now === 'no')
          ? 'no'
          : 'yes';
  const content: ReceiptFileCheck['content'] = answers.some((a) => a.content === 'mismatch')
    ? 'mismatch'
    : answers.every((a) => a.content === 'verified')
      ? 'verified'
      : answers.every((a) => a.content === 'not_included')
        ? 'not_included'
        : answers.some((a) => a.content === 'not_included')
          ? 'partial'
          : 'not_checked';
  const reason =
    outcome === 'invalid'
      ? (failed?.reason ?? closingReason)
      : outcome === 'unavailable'
        ? 'key_trust_unavailable'
        : outcome === 'unsupported'
          ? 'newer'
          : outcome === 'partially_checked'
            ? 'content_not_included'
            : null;
  return {
    kind: c.kind,
    outcome,
    reason,
    genuine_at_signing: genuine,
    eligible_now: eligible,
    content,
    rounds: roundsStatus,
    answers,
    ...(session ? { session } : {}),
    ...base,
    sent: 'key_request',
  };
}

interface RoundCheck {
  answer: Answer;
  /** The verified receipt's issuer, workspace and Session, when genuine. */
  bound?: { issuer: string; workspace_id: string; session_id: string };
}

/**
 * Reasons that leave "genuine when signed" undecided rather than refused: no key history to judge
 * by, a key whose public material is withdrawn, or a newer format.
 */
const notJudged = (reason: string | null) =>
  reason === 'key_trust_unavailable' ||
  reason === 'key_withdrawn' ||
  reason === 'newer' ||
  reason === 'unsupported_version';

/**
 * One answer's bundle: genuine at signing under the issuer's key history (checkReceiptAuthenticity),
 * then usable now under its currently published keys (verifyDecisionBundle).
 */
async function checkRound(
  bundle: unknown,
  n: number,
  issuer: string,
  history: ReceiptKeyHistory,
  keys: ReceiptKeySet,
  now: Date,
  context: ExpectedBundleContext | undefined,
): Promise<RoundCheck> {
  const ctx = context ? { expectedContext: context } : {};
  const auth = await checkReceiptAuthenticity(bundle, { issuer, keyHistory: history, ...ctx });
  if (!auth.valid || !auth.receipt) {
    const newer = auth.reason === 'unsupported_version';
    const untrusted = auth.reason === 'key_trust_unavailable';
    return {
      answer: {
        answer: n,
        outcome: newer ? 'unsupported' : untrusted ? 'not_checked' : 'invalid',
        reason: newer ? 'newer' : (auth.reason ?? 'malformed'),
        genuine_at_signing: notJudged(auth.reason) ? 'not_checked' : 'no',
        eligible_now: 'not_checked',
        content: auth.content === 'mismatch' ? 'mismatch' : 'not_checked',
      },
    };
  }
  // Usable now: the same bundle under the keys the issuer publishes today. A key since retired is
  // not among them, so a receipt it signed is genuine but not usable.
  const live = await verifyDecisionBundle(bundle, { issuer, trustedKeys: keys, ...ctx, now });
  const receipt = auth.receipt;
  const input = isRecord(bundle) && isRecord(bundle.content) ? bundle.content.input : undefined;
  return {
    answer: {
      answer: n,
      outcome: 'verified',
      reason: null,
      genuine_at_signing: 'yes',
      eligible_now: live.valid
        ? 'yes'
        : live.reason === 'expired' || auth.live_eligibility?.expired === true
          ? 'expired'
          : 'no',
      content: 'verified',
      signed_at: receipt.accepted_at,
      decision: { action: receipt.action.id, data: input },
    },
    bound: { issuer: receipt.issuer, workspace_id: receipt.workspace_id, session_id: receipt.session_id },
  };
}

/**
 * A closing receipt, genuine at signing under the issuer's key history, against the file's round
 * receipts when given.
 */
async function checkClosing(
  receipt: string,
  issuer: string,
  history: ReceiptKeyHistory,
  expected: ReceiptFileExpectation,
  rounds: readonly string[] | undefined,
): Promise<ClosingAuthenticityCheck> {
  // Without an expected workspace, the receipt's own signed workspace (as `sess verify` does).
  const declared = peek(receipt, 1, 'aud');
  const audience = expected.workspace_id ?? (typeof declared === 'string' && declared ? declared : '-');
  return checkClosingAuthenticity(
    {
      receipt,
      issuer,
      audience,
      ...(expected.session_id !== undefined ? { expected: { sessionId: expected.session_id } } : {}),
      ...(rounds !== undefined ? { rounds } : {}),
    },
    { keyHistory: history },
  );
}

function closingSession(
  cl: NonNullable<ClosingAuthenticityCheck['claims']>,
): NonNullable<ReceiptFileCheck['session']> {
  return {
    session_id: cl.session_id,
    workspace_id: cl.workspace_id,
    ended_at: cl.effective_end_at,
    end_cause: cl.terminal.cause,
    answers_signed: cl.commitments.find((x) => x.scope === 'accepted_rounds')?.count ?? 0,
  };
}

/** A response body read up to MAX_ARCHIVAL_RESPONSE_BYTES, as JSON; throws past it or on bad JSON. */
async function boundedJson(response: Response): Promise<unknown> {
  if (!response.body) throw new Error('no body');
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > MAX_ARCHIVAL_RESPONSE_BYTES) {
      await reader.cancel().catch(() => undefined);
      throw new Error('too large');
    }
    chunks.push(value);
  }
  return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks))) as unknown;
}

/** The signing key's standing today, from the facts the public check reports for it. */
function keyStandingNow(facts: unknown): 'current' | 'not_current' | 'unknown' {
  if (!isRecord(facts)) return 'unknown';
  if (facts.status === 'retired' || facts.status === 'compromised' || facts.material === 'withdrawn')
    return 'not_current';
  if (facts.status === 'active' && facts.material === 'published' && facts.retired_at === null)
    return 'current';
  return 'unknown';
}

/**
 * The two receipt records' shapes, as the contract's ArchivalEnvelope and ArchivalPersonEnvelope
 * declare them (held to contract/openapi.json by tests/unit/archival-envelope.test.ts): their closed
 * objects take exactly these fields; the parts the contract leaves open (the signed core or
 * projection, the revision envelope, each evidence entry) need only be objects.
 */
export const ARCHIVAL_ENVELOPE_SHAPES = {
  'sess.archival-envelope': {
    signed: 'signed_core',
    signedType: 'sess.signed-archival-core',
    inner: 'core',
  },
  'sess.archival-person-envelope': {
    signed: 'signed_projection',
    signedType: 'sess.signed-archival-person-projection',
    inner: 'projection',
  },
} as const;
/** A receipt record's size bound, as the contract describes it: 65,536 bytes (64 KiB). */
export const ARCHIVAL_RECORD_MAX_BYTES = 65_536;
export const ARCHIVAL_RECEIPT_MAX = 32_768;
export const ARCHIVAL_EVIDENCE_MAX = 16;

/** The first field of a receipt record that its contract refuses, as a path; undefined when none. */
export function archivalEnvelopeProblem(value: unknown): string | undefined {
  if (!isRecord(value)) return '';
  const shape =
    typeof value.type === 'string'
      ? (
          ARCHIVAL_ENVELOPE_SHAPES as Record<
            string,
            (typeof ARCHIVAL_ENVELOPE_SHAPES)[keyof typeof ARCHIVAL_ENVELOPE_SHAPES]
          >
        )[value.type]
      : undefined;
  if (!shape) return '/type';
  const exactly = (o: Record<string, unknown>, allowed: string[], required: string[], at: string) => {
    for (const key of Object.keys(o)) if (!allowed.includes(key)) return `${at}/${key}`;
    for (const key of required) if (!(key in o)) return `${at}/${key}`;
    return undefined;
  };
  const top = exactly(
    value,
    ['type', 'version', 'receipt', 'revision_envelope', shape.signed, 'evidence'],
    ['type', 'version', 'receipt', shape.signed, 'evidence'],
    '',
  );
  if (top !== undefined) return top;
  if (value.version !== 1 && value.version !== 2) return '/version';
  if (typeof value.receipt !== 'string' || value.receipt.length > ARCHIVAL_RECEIPT_MAX) return '/receipt';
  // Absent or null beside a receipt v1, as the contract describes it; otherwise an object.
  if (
    value.revision_envelope !== undefined &&
    value.revision_envelope !== null &&
    !isRecord(value.revision_envelope)
  )
    return '/revision_envelope';
  const signed = value[shape.signed];
  const at = `/${shape.signed}`;
  if (!isRecord(signed)) return at;
  const inner = exactly(
    signed,
    ['type', 'version', shape.inner, 'signature'],
    ['type', 'version', shape.inner, 'signature'],
    at,
  );
  if (inner !== undefined) return inner;
  if (signed.type !== shape.signedType) return `${at}/type`;
  if (signed.version !== 1) return `${at}/version`;
  if (!isRecord(signed[shape.inner])) return `${at}/${shape.inner}`;
  const signature = signed.signature;
  if (!isRecord(signature)) return `${at}/signature`;
  const sig = exactly(signature, ['alg', 'kid', 'value'], ['alg', 'kid', 'value'], `${at}/signature`);
  if (sig !== undefined) return sig;
  if (signature.alg !== 'Ed25519') return `${at}/signature/alg`;
  if (typeof signature.kid !== 'string') return `${at}/signature/kid`;
  if (typeof signature.value !== 'string') return `${at}/signature/value`;
  const evidence = value.evidence;
  if (!Array.isArray(evidence) || evidence.length > ARCHIVAL_EVIDENCE_MAX) return '/evidence';
  const bad = evidence.findIndex((entry) => !isRecord(entry));
  if (bad >= 0) return `/evidence/${bad}`;
  return undefined;
}

/** A receipt record, at the trusted issuer's public check: no credential, nothing else sent. */
async function archival(
  text: string,
  expected: ReceiptFileExpectation,
  issuer: string,
  fetchImpl: FetchKeys,
  base: Base,
  userAgent: string | undefined,
): Promise<ReceiptFileCheck> {
  const kind = 'archival_envelope';
  const sent = 'record_to_issuer';
  let body: unknown;
  try {
    const response = await fetchImpl(`${issuer}${ARCHIVAL_PATH}`, {
      method: 'POST',
      redirect: 'error',
      credentials: 'omit',
      cache: 'no-store',
      referrerPolicy: 'no-referrer',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json',
        ...(userAgent ? { 'user-agent': userAgent } : {}),
      },
      body: text,
      signal: AbortSignal.timeout(ARCHIVAL_TIMEOUT_MS),
    });
    if (response.status !== 200) {
      await response.body?.cancel().catch(() => undefined);
      const bad = response.status === 400 || response.status === 413;
      return refused(
        kind,
        bad ? 'invalid' : 'unavailable',
        bad ? 'malformed' : 'check_unavailable',
        base,
        sent,
      );
    }
    body = await boundedJson(response);
  } catch {
    return refused(kind, 'unavailable', 'check_unavailable', base, sent);
  }
  const r = isRecord(body) ? body : {};
  const part = (name: string) => (isRecord(r[name]) ? (r[name] as Record<string, unknown>) : undefined);
  const signature = part('signature');
  const keyTrust = part('key_trust');
  const liveExpiry = part('live_expiry');
  if (!signature || typeof signature.status !== 'string' || !keyTrust || typeof keyTrust.status !== 'string')
    return refused(kind, 'unavailable', 'check_unreadable', base, sent);
  const word = (v: unknown) => (typeof v === 'string' && /^[a-z_]{1,64}$/.test(v) ? v : 'unknown');
  if (signature.status === 'unsupported')
    return refused(kind, 'unsupported', word(signature.reason), base, sent);
  if (keyTrust.reason === 'key_trust_unavailable')
    return refused(kind, 'unavailable', 'key_trust_unavailable', base, sent);
  if (signature.status !== 'valid' || keyTrust.status !== 'valid')
    return refused(
      kind,
      'invalid',
      word(signature.status !== 'valid' ? signature.reason : keyTrust.reason),
      base,
      sent,
      'no',
    );
  // The verified claims, compared with what the caller expects.
  const claims = isRecord(r.claims) ? r.claims : {};
  const action = isRecord(claims.action) ? claims.action : {};
  const surface = isRecord(claims.surface) ? claims.surface : {};
  const mismatch =
    (expected.workspace_id !== undefined && claims.workspace_id !== expected.workspace_id) ||
    (expected.session_id !== undefined && claims.session_id !== expected.session_id) ||
    (expected.event_id !== undefined && claims.event_id !== expected.event_id) ||
    (expected.revision !== undefined && surface.revision !== expected.revision) ||
    (expected.action_id !== undefined && action.id !== expected.action_id);
  if (mismatch) return refused(kind, 'invalid', 'context_mismatch', base, sent, 'no');
  // Usable now needs more than an unexpired record: the public check's key trust is historical, so a
  // receipt signed by a key since retired passes it. Only the signing key's facts as the issuer
  // reports them today establish current use: active with its material published is usable; retired,
  // compromised or withdrawn is not; facts absent or unreadable leave it not checked.
  const keyNow = keyStandingNow(r.signing_key);
  const eligible: ReceiptFileEligible =
    liveExpiry?.reason === 'expired'
      ? 'expired'
      : keyNow === 'not_current'
        ? 'no'
        : liveExpiry?.status === 'valid' && keyNow === 'current'
          ? 'yes'
          : 'not_checked';
  return {
    kind,
    outcome: 'partially_checked',
    reason: 'content_not_included',
    genuine_at_signing: 'yes',
    eligible_now: eligible,
    // A record carries no question or answer: their text cannot be established from it.
    content: 'not_included',
    rounds: 'not_applicable',
    answers: [
      {
        answer: 1,
        outcome: 'not_checked',
        reason: 'content_not_included',
        genuine_at_signing: 'yes',
        eligible_now: eligible,
        content: 'not_included',
        ...(typeof claims.accepted_at === 'string' ? { signed_at: claims.accepted_at } : {}),
      },
    ],
    ...(typeof claims.session_id === 'string' && typeof claims.workspace_id === 'string'
      ? { session: { session_id: claims.session_id, workspace_id: claims.workspace_id } }
      : {}),
    ...base,
    sent,
  };
}
