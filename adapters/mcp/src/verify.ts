// sess_verify: an independent check of a receipt the user supplies, over the SDK's
// `checkReceiptFile` (@sess.si/sdk 0.12.0): the check `sess verify` makes, given bytes. It checks a
// decision bundle, a kept file, a receipt PDF from Sess (by the signed record embedded in it, never
// its pages), a closing receipt or a receipt record, under the trusted issuer's published keys only.
//
// Trust comes from the server's configuration only (the receipt issuer); keys inside a file are
// never used. Input is the supplied bytes only, bounded here: no link is followed and no path is
// read. No workspace credential exists here: nothing is looked up, before or after a failed check,
// and nothing is granted, answered or started. Answer-time checking (sess_answer's binding of a
// saved file to the answer it sent) is a separate check, unchanged.
//
// `checkReceiptFile` is looked up on the SDK at run time, as sess_answer's link operations are: on
// an SDK without it (0.11.0 has none; the pinned 0.12.0 has it) sess_verify is not listed, and a
// call is refused before anything is read or sent.
//
// sess-mcp-tools/14: a receipt record, the one kind checked by sending it, is sess_verify_record's
// alone. sess_verify never forwards a supplied record: with the SDK's `archivalRecord` option
// (0.12.1) it asks the SDK to refuse one; on an SDK without the option its fetch allows GETs only,
// so a record's request is refused before it leaves; either way the call is refused, nothing sent.
// sess_verify_record is listed only where the SDK has the option, and asks it to check a record
// only. Which kind a file is stays the SDK's to say.
import * as sdk from '@sess.si/sdk';
import { AdapterError } from './errors.js';
import { USER_AGENT } from './user-agent.js';
import {
  RECEIPT_BOUNDARY,
  VERIFY_MAX_BYTES,
  VERIFY_MESSAGES,
  VERIFY_NOTES,
  VERIFY_OUTCOME_LINES,
  VERIFY_RECORD_MAX_BYTES,
  VERIFY_RECORD_MESSAGES,
  verifyTextTooLong,
  verifyTooLarge,
  type VerifySizes,
} from './verify-words.js';

/** The SDK export sess_verify uses (@sess.si/sdk 0.12.0). */
export const VERIFY_EXPORT = 'checkReceiptFile';

/** True when `ns` (the SDK by default) has `checkReceiptFile`. */
export function verifyingAvailable(ns: unknown = sdk): boolean {
  return typeof (ns as Partial<Record<string, unknown>> | undefined)?.[VERIFY_EXPORT] === 'function';
}

/**
 * The SDK's exports that come with checkReceiptFile's `archivalRecord` option (@sess.si/sdk
 * 0.12.1): the reasons of its two refusals. Their presence is how this package knows the option is
 * there; their values are the SDK's, never copied here.
 */
export const RECORD_OPTION_EXPORTS = {
  refused: 'ARCHIVAL_RECORD_REFUSED',
  required: 'ARCHIVAL_RECORD_REQUIRED',
} as const;

/** The two refusal reasons of `ns`'s `archivalRecord` option, or undefined without the option. */
function recordOption(ns: unknown): { refused: string; required: string } | undefined {
  if (!verifyingAvailable(ns)) return undefined;
  const n = ns as Partial<Record<string, unknown>>;
  const refused = n[RECORD_OPTION_EXPORTS.refused];
  const required = n[RECORD_OPTION_EXPORTS.required];
  return typeof refused === 'string' && typeof required === 'string' && refused !== required
    ? { refused, required }
    : undefined;
}

/**
 * True when `ns` (the SDK by default) has checkReceiptFile with its `archivalRecord` option:
 * sess_verify_record is listed only then.
 */
export function recordCheckingAvailable(ns: unknown = sdk): boolean {
  return recordOption(ns) !== undefined;
}

// ---- Arguments ------------------------------------------------------------------------------

export interface VerifyArgs {
  /** The supplied file's bytes, at most VERIFY_MAX_BYTES. */
  bytes: Uint8Array;
  /** The supplied text exactly as given (content), or undefined (content_base64). */
  text?: string;
  expected: {
    workspace_id?: string;
    session_id?: string;
    event_id?: string;
    revision?: number;
    action_id?: string;
  };
}

/** The base64 length that decodes to at most VERIFY_MAX_BYTES. */
export const VERIFY_MAX_BASE64_CHARS = Math.ceil(VERIFY_MAX_BYTES / 3) * 4;

/** How large a file a server takes: decoded bytes, `content` characters and `content_base64` length. */
export interface VerifyBounds extends VerifySizes {
  maxBase64Chars: number;
}

/** A local server (stdio): VERIFY_MAX_BYTES either way (the public check routes' own bound). */
export const LOCAL_VERIFY_BOUNDS: VerifyBounds = Object.freeze({
  maxBytes: VERIFY_MAX_BYTES,
  maxContentChars: VERIFY_MAX_BYTES,
  maxBase64Chars: VERIFY_MAX_BASE64_CHARS,
});

/**
 * Room a hosted request body keeps for everything but the file: the JSON-RPC envelope, the tool's
 * name, `expected` (five values of at most 128 characters) and a host's `_meta`.
 */
export const HOSTED_ENVELOPE_BYTES = 16 * 1024;
/** JSON writes one UTF-16 code unit as at most six bytes (`\uXXXX`). */
const JSON_BYTES_PER_CHAR = 6;

/**
 * The bounds a hosted connection takes, from its transport's request body bound (maxBodyBytes),
 * so that any call within them reaches the tool and is never refused by the transport: base64
 * within the room left after the envelope, and text whose JSON form, at six bytes a character at
 * worst, fits it too. Never more than a local server's. Undefined when the room is too small to be
 * of use (sess_verify is then not offered).
 */
export function hostedVerifyBounds(maxBodyBytes: number): VerifyBounds | undefined {
  const room = maxBodyBytes - HOSTED_ENVELOPE_BYTES;
  if (!Number.isSafeInteger(room) || room < 4 * 1024) return undefined;
  const maxBase64Chars = Math.min(VERIFY_MAX_BASE64_CHARS, Math.floor(room / 4) * 4);
  return Object.freeze({
    maxBytes: Math.min(VERIFY_MAX_BYTES, (maxBase64Chars / 4) * 3),
    maxContentChars: Math.min(VERIFY_MAX_BYTES, Math.floor(room / JSON_BYTES_PER_CHAR)),
    maxBase64Chars,
  });
}

const ID = /^[A-Za-z0-9_-]{1,128}$/;
const BASE64 = /^[A-Za-z0-9+/]*={0,2}$/;
const ARGUMENT_KEYS = ['content', 'content_base64', 'expected'];
const RECORD_ARGUMENT_KEYS = ['content', 'expected'];
const EXPECTED_KEYS = ['workspace_id', 'session_id', 'event_id', 'revision', 'action_id'];

function invalid(message: string): never {
  throw new AdapterError('INVALID_ARGUMENTS', message);
}
const isPlain = (v: unknown): v is Record<string, unknown> =>
  v !== null && typeof v === 'object' && !Array.isArray(v) && Object.getPrototypeOf(v) === Object.prototype;
const label = (key: string) => (/^[A-Za-z0-9_]{1,40}$/.test(key) ? key : '?');

/** Reads sess_verify's arguments; refuses anything else before any byte is checked or sent. */
export function parseVerifyArgs(raw: unknown, bounds: VerifyBounds = LOCAL_VERIFY_BOUNDS): VerifyArgs {
  const a = raw === undefined ? {} : raw;
  if (!isPlain(a)) invalid('arguments: must be an object');
  for (const key of Object.keys(a))
    if (!ARGUMENT_KEYS.includes(key)) invalid(`arguments: unknown property "${label(key)}"`);
  const given = ['content', 'content_base64'].filter((k) => a[k] !== undefined);
  if (given.length !== 1) invalid(VERIFY_MESSAGES.oneInput);
  const tooLarge = verifyTooLarge(bounds.maxBytes);
  let bytes: Uint8Array;
  let text: string | undefined;
  if (a.content !== undefined) {
    if (typeof a.content !== 'string' || a.content.length === 0)
      invalid('content: must be a non-empty string');
    // Over the text size: as base64 only when that would fit, never a second refusal for size.
    if (a.content.length > bounds.maxContentChars)
      invalid(
        bounds.maxContentChars < bounds.maxBytes && Buffer.byteLength(a.content, 'utf8') <= bounds.maxBytes
          ? verifyTextTooLong(bounds.maxContentChars)
          : tooLarge,
      );
    // A string's UTF-8 length is at most three bytes a code unit: count only when it may be over.
    if (a.content.length * 3 > bounds.maxBytes && Buffer.byteLength(a.content, 'utf8') > bounds.maxBytes)
      invalid(tooLarge);
    text = a.content;
    bytes = Buffer.from(text, 'utf8');
  } else {
    const b64 = a.content_base64;
    if (typeof b64 !== 'string' || b64.length === 0) invalid('content_base64: must be a non-empty string');
    // Bounded before anything is decoded or allocated.
    if (b64.length > bounds.maxBase64Chars) invalid(tooLarge);
    if (b64.length % 4 !== 0 || !BASE64.test(b64)) invalid(VERIFY_MESSAGES.badBase64);
    bytes = Buffer.from(b64, 'base64');
    if (bytes.length > bounds.maxBytes) invalid(tooLarge);
  }
  return { bytes, ...(text !== undefined ? { text } : {}), expected: expectedOf(a) };
}

/** The most characters sess_verify_record's content takes on a server with these bounds. */
export const recordMaxChars = (bounds: VerifyBounds) =>
  Math.min(VERIFY_RECORD_MAX_BYTES, bounds.maxContentChars);

/**
 * Reads sess_verify_record's arguments: the record's text (at most VERIFY_RECORD_MAX_BYTES, and
 * the characters this server takes) and `expected`; refuses anything else before anything is
 * checked or sent. Whether the text is a receipt record is the SDK's to say, never this parser's.
 */
export function parseVerifyRecordArgs(
  raw: unknown,
  bounds: VerifyBounds = LOCAL_VERIFY_BOUNDS,
): VerifyArgs & { text: string } {
  const a = raw === undefined ? {} : raw;
  if (!isPlain(a)) invalid('arguments: must be an object');
  for (const key of Object.keys(a))
    if (!RECORD_ARGUMENT_KEYS.includes(key)) invalid(`arguments: unknown property "${label(key)}"`);
  if (typeof a.content !== 'string' || a.content.length === 0) invalid('content: must be a non-empty string');
  const maxChars = recordMaxChars(bounds);
  if (a.content.length > maxChars)
    invalid(
      maxChars < VERIFY_RECORD_MAX_BYTES && Buffer.byteLength(a.content, 'utf8') <= VERIFY_RECORD_MAX_BYTES
        ? VERIFY_RECORD_MESSAGES.tooLong(maxChars)
        : VERIFY_RECORD_MESSAGES.tooLarge,
    );
  if (Buffer.byteLength(a.content, 'utf8') > VERIFY_RECORD_MAX_BYTES)
    invalid(VERIFY_RECORD_MESSAGES.tooLarge);
  return { bytes: Buffer.from(a.content, 'utf8'), text: a.content, expected: expectedOf(a) };
}

function expectedOf(a: Record<string, unknown>): VerifyArgs['expected'] {
  const expected: VerifyArgs['expected'] = {};
  if (a.expected !== undefined) {
    const e = a.expected;
    if (!isPlain(e)) invalid('expected: must be an object');
    for (const key of Object.keys(e))
      if (!EXPECTED_KEYS.includes(key)) invalid(`expected: unknown property "${label(key)}"`);
    for (const key of ['workspace_id', 'session_id', 'event_id', 'action_id'] as const) {
      const v = e[key];
      if (v === undefined) continue;
      if (typeof v !== 'string' || !ID.test(v)) invalid(`expected.${key}: has an invalid format`);
      expected[key] = v;
    }
    if (e.revision !== undefined) {
      if (
        typeof e.revision !== 'number' ||
        !Number.isSafeInteger(e.revision) ||
        e.revision < 1 ||
        e.revision > 999_999_999
      )
        invalid('expected.revision: must be an integer from 1 to 999999999');
      expected.revision = e.revision;
    }
  }
  return expected;
}

// ---- The result -----------------------------------------------------------------------------

export type VerifyKind =
  'decision_bundle' | 'kept_file' | 'receipt_pdf' | 'closing_receipt' | 'archival_envelope' | 'unrecognized';
export type VerifyOutcome = 'verified' | 'invalid' | 'partially_checked' | 'unsupported' | 'unavailable';
type Genuine = 'yes' | 'no' | 'not_checked';
type Eligible = 'yes' | 'expired' | 'no' | 'not_applicable' | 'not_checked';

export interface VerifiedAnswer {
  answer: number;
  outcome: 'verified' | 'invalid' | 'unsupported' | 'not_checked';
  reason: string | null;
  genuine_at_signing: Genuine;
  eligible_now: Eligible;
  content: 'verified' | 'mismatch' | 'not_included' | 'not_checked';
  signed_at?: string;
  decision?: { action: string; data: unknown };
}

/** The SDK's ReceiptFileCheck, as this package reads it. */
export interface FileCheck {
  kind: VerifyKind;
  outcome: VerifyOutcome;
  reason: string | null;
  genuine_at_signing: Genuine;
  eligible_now: Eligible;
  content: 'verified' | 'mismatch' | 'partial' | 'not_included' | 'not_checked';
  rounds: 'complete' | 'mismatch' | 'not_established' | 'not_applicable' | 'not_checked';
  answers: VerifiedAnswer[];
  session?: {
    session_id: string;
    workspace_id: string;
    ended_at?: string;
    end_cause?: string;
    answers_signed?: number;
  };
  issuer: string;
  checked_at: string;
  sent: 'nothing' | 'key_request' | 'record_to_issuer';
}

/** The tool's result: the SDK's check, its summary and the boundary, in fixed words. */
export interface Verification extends FileCheck {
  summary: string;
  boundary: string;
}

export interface VerifyResult {
  verification: Verification;
}

type FetchLike = (input: string, init: RequestInit) => Promise<Response>;
type CheckReceiptFile = (
  file: Uint8Array | string,
  options: {
    issuer: string;
    expected?: VerifyArgs['expected'];
    fetch?: FetchLike;
    now?: Date;
    userAgent?: string;
    /** @sess.si/sdk 0.12.1's option; passed only where its exports are there (recordOption). */
    archivalRecord?: 'refuse' | 'only';
  },
) => Promise<FileCheck>;

// ---- The verifier ---------------------------------------------------------------------------

export interface ReceiptVerifierOptions {
  /** The trusted issuer, from the server's configuration (never from tool arguments). */
  issuer: () => string;
  /** The SDK namespace (default: the installed SDK). */
  sdk?: unknown;
  /** The fetch used for the keys and the public record check (default: the global fetch). */
  fetch?: FetchLike;
  /** The current time in milliseconds (default: Date.now). */
  now?: () => number;
  /** How large a file this server takes (default: a local server's, LOCAL_VERIFY_BOUNDS). */
  bounds?: VerifyBounds;
}

export class ReceiptVerifier {
  readonly #options: ReceiptVerifierOptions;
  readonly #sdk: unknown;
  constructor(options: ReceiptVerifierOptions) {
    this.#options = options;
    this.#sdk = options.sdk ?? sdk;
  }

  /** How large a file this server takes: its tool schema and its argument check use these. */
  get bounds(): VerifyBounds {
    return this.#options.bounds ?? LOCAL_VERIFY_BOUNDS;
  }

  /** Whether the tool can be listed: the SDK has `checkReceiptFile`. */
  ready(): boolean {
    return verifyingAvailable(this.#sdk);
  }

  /**
   * Whether sess_verify_record can be listed: the SDK has checkReceiptFile with its
   * `archivalRecord` option. Without it the tool is not listed, and sess_verify still never sends
   * a supplied record (its sending guard refuses the request before it leaves).
   */
  recordReady(): boolean {
    return recordCheckingAvailable(this.#sdk);
  }

  /**
   * sess_verify: every supplied kind but a receipt record, and never a request that sends anything
   * (only the GETs of the issuer's published keys and their history). With the SDK's option, a
   * record is refused by the SDK before anything is sent ('refuse'); on an SDK without it, the
   * sending guard below refuses the record's request before it leaves, and the result says so.
   * Either way the call is refused naming sess_verify_record (where it is offered), nothing sent.
   */
  async verify(args: VerifyArgs): Promise<VerifyResult> {
    if (!this.ready()) throw new AdapterError('NOT_CONFIGURED', VERIFY_MESSAGES.notAvailable);
    const option = recordOption(this.#sdk);
    const guard = sendingGuard(this.#options.fetch, (init) => (init.method ?? 'GET').toUpperCase() === 'GET');
    const result = await this.#check(args, guard.fetch, option ? { archivalRecord: 'refuse' } : {});
    const refused = option !== undefined && result.reason === option.refused;
    if (refused || guard.blocked > 0 || result.kind === 'archival_envelope') {
      // Nothing left: no request was made, or the one a record would have made was stopped here.
      throw new AdapterError(
        'INVALID_ARGUMENTS',
        option ? VERIFY_RECORD_MESSAGES.recordElsewhere : VERIFY_RECORD_MESSAGES.recordNotHere,
      );
    }
    return finish(result);
  }

  /**
   * sess_verify_record: a supplied receipt record only, sent whole to the trusted issuer's public
   * check by the SDK ('only'), with no credential; anything else is refused by the SDK before
   * anything is sent, and here naming sess_verify. Only a POST to the issuer leaves.
   */
  async verifyRecord(args: VerifyArgs & { text: string }): Promise<VerifyResult> {
    const option = recordOption(this.#sdk);
    if (!option) throw new AdapterError('NOT_CONFIGURED', VERIFY_RECORD_MESSAGES.notAvailable);
    const issuer = this.#options.issuer();
    const guard = sendingGuard(
      this.#options.fetch,
      (init, url) => (init.method ?? 'GET').toUpperCase() === 'POST' && url.startsWith(`${issuer}/`),
    );
    const result = await this.#check(args, guard.fetch, { archivalRecord: 'only' }, issuer);
    if (result.reason === option.required)
      throw new AdapterError('INVALID_ARGUMENTS', VERIFY_RECORD_MESSAGES.notARecord);
    // The guard stops anything but the record's own request; a stopped request is not a check.
    if (guard.blocked > 0) throw new AdapterError('SESS_UNAVAILABLE', VERIFY_OUTCOME_LINES.unavailable, true);
    return finish(result);
  }

  async #check(
    args: VerifyArgs,
    fetch: FetchLike,
    mode: { archivalRecord?: 'refuse' | 'only' },
    issuer: string = this.#options.issuer(),
  ): Promise<FileCheck> {
    const check = (this.#sdk as Record<typeof VERIFY_EXPORT, CheckReceiptFile>)[VERIFY_EXPORT];
    let result: FileCheck;
    try {
      result = await check(args.text ?? args.bytes, {
        issuer,
        expected: args.expected,
        now: new Date((this.#options.now ?? Date.now)()),
        userAgent: USER_AGENT,
        fetch,
        ...mode,
      });
    } catch (error) {
      // The one refusal before anything is read: an issuer that is not an https origin.
      if (error instanceof TypeError) throw new AdapterError('NOT_CONFIGURED', VERIFY_MESSAGES.notConfigured);
      throw error;
    }
    if (result.reason === 'expected_one_answer')
      throw new AdapterError('INVALID_ARGUMENTS', VERIFY_MESSAGES.oneAnswerOnly);
    return result;
  }
}

/**
 * The fetch a check is given: a request `allowed` refuses is never made (it throws here, before
 * anything leaves) and is counted in `blocked`. sess_verify allows only GETs; sess_verify_record
 * only a POST to the issuer.
 */
function sendingGuard(
  base: FetchLike | undefined,
  allowed: (init: RequestInit, url: string) => boolean,
): { fetch: FetchLike; readonly blocked: number } {
  const state = { blocked: 0 };
  const send: FetchLike = base ?? ((url, init) => globalThis.fetch(url, init));
  return {
    fetch: async (url, init = {}) => {
      if (!allowed(init, String(url))) {
        state.blocked += 1;
        throw new Error('refused before sending');
      }
      return send(url, init);
    },
    get blocked() {
      return state.blocked;
    },
  };
}

/** The summary and the boundary, from the result's own fields (fixed words only). */
function finish(v: FileCheck): VerifyResult {
  const lines: string[] = [VERIFY_OUTCOME_LINES[v.outcome]];
  if (v.reason === 'newer') lines.push(VERIFY_NOTES.newer);
  // A receipt record refused before anything left (an SDK that checks a record first): why. Where
  // the record was sent and the public check refused it, `sent` says so and no note is added.
  if (v.kind === 'archival_envelope' && v.sent === 'nothing') {
    if (v.reason === 'malformed') lines.push(VERIFY_NOTES.recordMalformed);
    if (v.reason === 'too_large') lines.push(VERIFY_NOTES.recordTooLarge);
  }
  if (v.eligible_now === 'expired') lines.push(VERIFY_NOTES.expired);
  if (v.eligible_now === 'no' && v.genuine_at_signing === 'yes') lines.push(VERIFY_NOTES.notUsable);
  if (v.content === 'not_included' || v.content === 'partial') lines.push(VERIFY_NOTES.noContent);
  if (v.rounds === 'not_established' && (v.kind === 'kept_file' || v.kind === 'receipt_pdf'))
    lines.push(VERIFY_NOTES.roundsNotEstablished);
  if (v.rounds === 'mismatch') lines.push(VERIFY_NOTES.roundsMismatch);
  return { verification: { ...v, summary: lines.join(' '), boundary: RECEIPT_BOUNDARY } };
}
