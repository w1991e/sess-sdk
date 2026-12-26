// sess_receipts (sess-mcp-tools/10) and sess_export_receipts (sess-mcp-tools/14): two read-only
// tools over the five evidence reads Sess answers for a connection holding the receipts scope, in
// its own workspace only. sess_receipts: the list (metadata), one record's status (no decision),
// one decision bundle and the receipt PDF of a record's whole session. sess_export_receipts: the
// export of an explicit, bounded range. Each refuses the other's call, naming it, before sending.
//
// Every request uses the connection's own credential (hosted: the server-held one), read for each
// request; an API key is never asked for, taken from an argument or used in its place. A refusal is
// reported as it is, never retried with another credential. The local (stdio) server has no
// evidence reads at all, so the tool is never listed there and a call is refused before anything is
// sent.
//
// Sess's limits, pages, range labels, custody exceptions and restricted, deleted or purged states
// are returned as Sess gives them. A file (a bundle, a PDF, an export) is returned in the result
// only up to MAX_RETURNED_FILE_BYTES, the bound sess_answer returns a signed file under; above it
// the result says so and returns no file. Nothing is written to disk or kept for a later fetch, and
// no file content, ID or cursor reaches a diagnostic.
//
// A returned file can be larger than this connection's sess_verify takes (a hosted connection's
// is bounded by its request body, VerifyBounds), so each says whether it can be checked here as
// returned (verifiable_here), and one that cannot says where it can be: on Verify or with
// `npx @sess.si/sdk verify`. An export is not a file sess_verify reads, so it never can.
import { createHash } from 'node:crypto';
import { SessError, type SessOptions } from '@sess.si/sdk';
import { MAX_RETURNED_FILE_BYTES } from './answer.js';
import { AdapterError, type Diagnostics } from './errors.js';
import { RECEIPT_MESSAGES as M, RECEIPTS_NOTES as N } from './receipt-words.js';
import { EVENT_ID_PATTERN, plainJson, type JsonObject, type JsonValue } from './validate.js';
import type { VerifyBounds } from './verify.js';

/** Every operation a result names: sess_receipts' four and sess_export_receipts' export. */
export const RECEIPT_OPERATIONS = ['list', 'status', 'bundle', 'pdf', 'export'] as const;
export type ReceiptOperation = (typeof RECEIPT_OPERATIONS)[number];
/** sess_receipts' operations (sess-mcp-tools/14); export is sess_export_receipts'. */
export const RECEIPT_READ_OPERATIONS = ['list', 'status', 'bundle', 'pdf'] as const;

/** Sess's own bounds (the evidence view's EVIDENCE_LIMITS), checked here before anything is sent. */
export const RECEIPT_LIMITS = Object.freeze({
  /** The largest list page, and the most records one export holds. */
  maxLimit: 100,
  /** One export's serialized size bound at Sess (8 MiB). */
  exportMaxBytes: 8 * 1024 * 1024,
  /** The most of one answer this connector reads: Sess's export bound and room for its envelope. */
  readCapBytes: 9 * 1024 * 1024,
  /** The largest file a result returns (sess_answer's bound). */
  returnedFileBytes: MAX_RETURNED_FILE_BYTES,
  argumentBytes: 4 * 1024,
});

const SESSION_ID = /^ses_[0-9A-HJKMNP-TV-Z]{26}$/;
const TARGET_ID = /^tgt_[0-9A-HJKMNP-TV-Z]{26}$/;
const CURSOR = /^[A-Za-z0-9_-]{1,400}$/;
/** A UTC instant at millisecond precision at most, as Sess takes it (finer is refused there). */
export const UTC_INSTANT = /^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(?:\.[0-9]{1,3})?Z$/;
const CUSTODY = ['archival', 'exception'] as const;

// ---- Arguments ----------------------------------------------------------------------------------

export type ReceiptsArgs =
  | { operation: 'list'; query: Record<string, string> }
  | { operation: 'status' | 'pdf'; eventId: string }
  | { operation: 'bundle'; sessionId: string; eventId: string }
  | { operation: 'export'; body: JsonObject };

const LIST_KEYS = ['custody', 'target_id', 'accepted_from', 'accepted_to', 'limit', 'cursor'];
const EXPORT_KEYS = [...LIST_KEYS, 'from_sequence', 'to_sequence'];
const READ_KEYS = ['operation', 'event_id', 'session_id', ...LIST_KEYS];

function invalid(path: string, problem: string): never {
  throw new AdapterError('INVALID_ARGUMENTS', `${path}: ${problem}`);
}
function only(a: JsonObject, operation: string, allowed: readonly string[]): void {
  for (const key of Object.keys(a))
    if (key !== 'operation' && !allowed.includes(key)) invalid(key, `does not go with ${operation}`);
}
function need(a: JsonObject, key: string, operation: string): JsonValue {
  if (a[key] === undefined) invalid('arguments', `missing required property "${key}" for ${operation}`);
  return a[key] as JsonValue;
}
function matching(value: JsonValue | undefined, key: string, re: RegExp, what: string): string {
  if (typeof value !== 'string' || !re.test(value)) invalid(key, `must be ${what}`);
  return value;
}
function instant(value: JsonValue | undefined, key: string): string {
  const v = matching(value, key, UTC_INSTANT, 'a UTC time such as 2026-12-01T00:00:00Z');
  if (Number.isNaN(Date.parse(v))) invalid(key, 'must be a real UTC time');
  return v;
}
function positive(value: JsonValue | undefined, key: string, max = Number.MAX_SAFE_INTEGER): number {
  if (!Number.isSafeInteger(value) || (value as number) < 1 || (value as number) > max)
    invalid(key, `must be an integer from 1 to ${max}`);
  return value as number;
}

/** The filters list and export share, checked; each present one as Sess takes it. */
function filters(a: JsonObject): JsonObject {
  const out: JsonObject = {};
  if (a.custody !== undefined) {
    if (!(CUSTODY as readonly JsonValue[]).includes(a.custody))
      invalid('custody', 'must be archival or exception');
    out.custody = a.custody;
  }
  if (a.target_id !== undefined)
    out.target_id = matching(a.target_id, 'target_id', TARGET_ID, 'an agent ID (tgt_…)');
  if (a.accepted_from !== undefined) out.accepted_from = instant(a.accepted_from, 'accepted_from');
  if (a.accepted_to !== undefined) out.accepted_to = instant(a.accepted_to, 'accepted_to');
  if (a.limit !== undefined) out.limit = positive(a.limit, 'limit', RECEIPT_LIMITS.maxLimit);
  if (a.cursor !== undefined)
    out.cursor = matching(a.cursor, 'cursor', CURSOR, 'next_cursor as Sess gave it');
  if (
    typeof out.accepted_from === 'string' &&
    typeof out.accepted_to === 'string' &&
    Date.parse(out.accepted_from) >= Date.parse(out.accepted_to)
  )
    invalid('accepted_to', 'must be later than accepted_from');
  return out;
}

/** An object of arguments within the bound, before anything is read or sent. */
function argumentsOf(raw: unknown): JsonObject {
  const a = plainJson(raw ?? {}, '');
  if (a === null || typeof a !== 'object' || Array.isArray(a)) invalid('arguments', 'must be an object');
  if (Buffer.byteLength(JSON.stringify(a)) > RECEIPT_LIMITS.argumentBytes)
    invalid('arguments', `serialized size exceeds ${RECEIPT_LIMITS.argumentBytes} bytes`);
  return a;
}

/**
 * sess_receipts' arguments, checked before anything is read or sent (sess-mcp-tools/14: list,
 * status, bundle and pdf). An export is sess_export_receipts': refused here, naming it, before
 * anything else is read.
 */
export function parseReceiptsArgs(raw: unknown): ReceiptsArgs {
  const a = argumentsOf(raw);
  if (a.operation === 'export') throw new AdapterError('INVALID_ARGUMENTS', M.exportElsewhere);
  for (const key of Object.keys(a))
    if (!READ_KEYS.includes(key)) invalid(key, 'is not an argument of this tool');
  const operation = a.operation;
  if (typeof operation !== 'string' || !(RECEIPT_READ_OPERATIONS as readonly string[]).includes(operation))
    invalid('operation', `must be one of ${RECEIPT_READ_OPERATIONS.join(', ')}`);
  return parsed(a, operation as ReceiptOperation);
}

/**
 * sess_export_receipts' arguments: a range, and the list's filters; there is no operation. A call
 * naming an operation is sess_receipts': refused here, naming it, before anything else is read.
 */
export function parseExportArgs(raw: unknown): Extract<ReceiptsArgs, { operation: 'export' }> {
  const a = argumentsOf(raw);
  if (Object.hasOwn(a, 'operation')) throw new AdapterError('INVALID_ARGUMENTS', M.readsElsewhere);
  for (const key of Object.keys(a))
    if (!EXPORT_KEYS.includes(key)) invalid(key, 'is not an argument of this tool');
  return parsed(a, 'export') as Extract<ReceiptsArgs, { operation: 'export' }>;
}

function parsed(a: JsonObject, operation: ReceiptOperation): ReceiptsArgs {
  const eventId = (key = 'event_id') =>
    matching(need(a, key, operation), key, EVENT_ID_PATTERN, "a receipt's event ID (evt_…)");
  switch (operation as ReceiptOperation) {
    case 'list': {
      only(a, operation, LIST_KEYS);
      const query: Record<string, string> = {};
      for (const [k, v] of Object.entries(filters(a))) query[k] = String(v);
      return { operation: 'list', query };
    }
    case 'status':
    case 'pdf':
      only(a, operation, ['event_id']);
      return { operation: operation as 'status' | 'pdf', eventId: eventId() };
    case 'bundle':
      only(a, operation, ['event_id', 'session_id']);
      return {
        operation: 'bundle',
        sessionId: matching(
          need(a, 'session_id', operation),
          'session_id',
          SESSION_ID,
          'a session ID (ses_…)',
        ),
        eventId: eventId(),
      };
    case 'export': {
      only(a, operation, EXPORT_KEYS);
      const body = filters(a);
      const dates = body.accepted_from !== undefined || body.accepted_to !== undefined;
      const sequences = a.from_sequence !== undefined || a.to_sequence !== undefined;
      if (dates && (body.accepted_from === undefined || body.accepted_to === undefined))
        invalid('arguments', 'accepted_from and accepted_to go together');
      if (sequences) {
        if (a.from_sequence === undefined || a.to_sequence === undefined)
          invalid('arguments', 'from_sequence and to_sequence go together');
        if (body.custody === 'exception') invalid('from_sequence', 'goes with archival custody only');
        body.from_sequence = positive(a.from_sequence, 'from_sequence');
        body.to_sequence = positive(a.to_sequence, 'to_sequence');
        if (body.from_sequence > body.to_sequence) invalid('to_sequence', 'must not be before from_sequence');
      }
      if (!dates && !sequences)
        invalid(
          'arguments',
          'export needs a range: accepted_from and accepted_to, or from_sequence and to_sequence. Nothing was sent.',
        );
      return { operation: 'export', body };
    }
  }
  return invalid('operation', `must be one of ${RECEIPT_OPERATIONS.join(', ')}`);
}

// ---- The reads (the connection's own credential) ------------------------------------------------

export interface EvidenceRequest {
  method: 'GET' | 'POST';
  /** One of the five evidence paths, built here from checked IDs only. */
  path: string;
  query?: Record<string, string>;
  body?: JsonObject;
}
export interface EvidenceReply {
  status: number;
  /** The media type, lower case, without parameters. */
  contentType: string;
  /** The body, at most readCapBytes; empty when `over`. */
  body: Buffer;
  /** True when the body was longer than readCapBytes (then it is not kept). */
  over: boolean;
  /** Content-Length as Sess declared it, when it did. */
  declaredBytes?: number;
  /** Retry-After in seconds, on a 429. */
  retryAfterS?: number;
}
/** The five evidence reads, with one connection's credential, origin and User-Agent. */
export interface EvidenceReads {
  read(request: EvidenceRequest, signal?: AbortSignal): Promise<EvidenceReply>;
  /** The workspace the connection's authority was resolved to, when the composition names it. */
  workspaceId?: string;
}

const READ_TIMEOUT_MS = 30_000;

async function bounded(response: Response, cap: number): Promise<{ body: Buffer; over: boolean }> {
  if (!response.body) return { body: Buffer.alloc(0), over: false };
  const reader = response.body.getReader();
  const chunks: Buffer[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > cap) {
      await reader.cancel().catch(() => undefined);
      return { body: Buffer.alloc(0), over: true };
    }
    chunks.push(Buffer.from(value));
  }
  return { body: Buffer.concat(chunks), over: false };
}

/**
 * The five evidence reads over fetch, with the client's own credential (read for each request),
 * origin and User-Agent, and nothing else: no other key is looked up, and a refusal is returned as
 * it is. Redirects are refused. A transport failure is a SessError with no credential in it.
 */
export function evidenceReads(
  options: Pick<SessOptions, 'apiKey' | 'baseUrl' | 'userAgent' | 'expectedWorkspaceId'>,
  fetchImpl: typeof fetch = fetch,
): EvidenceReads {
  const base = (options.baseUrl ?? 'https://api.sess.si').replace(/\/+$/, '');
  return {
    ...(options.expectedWorkspaceId ? { workspaceId: options.expectedWorkspaceId } : {}),
    async read(request, signal) {
      let key: string | undefined;
      try {
        key = typeof options.apiKey === 'function' ? await options.apiKey() : options.apiKey;
      } catch {
        key = undefined;
      }
      if (typeof key !== 'string' || key.length === 0)
        throw new SessError('configuration', 'No credential for this request.', { outcome: 'not_sent' });
      const deadline = AbortSignal.any([AbortSignal.timeout(READ_TIMEOUT_MS), ...(signal ? [signal] : [])]);
      const query = request.query ? new URLSearchParams(request.query).toString() : '';
      let response: Response;
      try {
        response = await fetchImpl(`${base}${request.path}${query ? `?${query}` : ''}`, {
          method: request.method,
          headers: {
            accept: request.path.endsWith('/pdf') ? 'application/pdf, application/json' : 'application/json',
            authorization: `Bearer ${key}`,
            ...(request.body ? { 'content-type': 'application/json' } : {}),
            ...(options.userAgent ? { 'user-agent': options.userAgent } : {}),
          },
          ...(request.body ? { body: JSON.stringify(request.body) } : {}),
          redirect: 'error',
          signal: deadline,
        });
      } catch {
        throw new SessError(deadline.aborted ? 'timeout' : 'transport', 'Sess could not be reached.');
      }
      let read: { body: Buffer; over: boolean };
      try {
        read = await bounded(response, RECEIPT_LIMITS.readCapBytes);
      } catch {
        throw new SessError(deadline.aborted ? 'timeout' : 'transport', 'Sess could not be reached.');
      }
      const length = Number(response.headers.get('content-length'));
      const retry = Number(response.headers.get('retry-after'));
      return {
        status: response.status,
        contentType: (response.headers.get('content-type') ?? '').split(';')[0]!.trim().toLowerCase(),
        ...read,
        ...(Number.isSafeInteger(length) && length >= 0 && response.headers.has('content-length')
          ? { declaredBytes: length }
          : {}),
        ...(Number.isSafeInteger(retry) && retry > 0 && retry <= 86_400 ? { retryAfterS: retry } : {}),
      };
    },
  };
}

// ---- Results ------------------------------------------------------------------------------------

export type ReceiptState = 'ok' | 'not_found' | 'restricted' | 'deleted' | 'pdf_unavailable' | 'too_large';

/** A file returned in the result: a bundle or an export as text, a PDF as base64. */
export interface ReturnedFile {
  name: string;
  media_type: 'application/json' | 'application/pdf';
  encoding: 'utf8' | 'base64';
  bytes: number;
  sha256: string;
  content: string;
  /**
   * Whether this connection's sess_verify takes this file exactly as returned: a PDF as
   * content_base64, a bundle as content. False for an export, which sess_verify does not read, and
   * where sess_verify is not offered.
   */
  verifiable_here: boolean;
}

export interface ReceiptsResult {
  operation: ReceiptOperation;
  state: ReceiptState;
  note: string;
  /** What a file covers: one decision, the whole session, or the range given. */
  coverage?: 'one_decision' | 'whole_session' | 'range';
  /** Sess's code for a custody state (EVIDENCE_RESTRICTED, …), as it gave it. */
  code?: string;
  reason?: string;
  scope?: JsonObject;
  records?: JsonObject[];
  next_cursor?: string | null;
  record?: JsonObject;
  range?: JsonObject;
  disclosure?: string;
  /** Export: how many records Sess no longer keeps the question and answer of (purged). */
  content_purged?: number;
  file?: ReturnedFile;
  /** too_large: the file's size when known, and the bound. */
  size_bytes?: number | null;
  limit_bytes?: number;
  /** too_large export: a limit whose file would likely fit, from this one's size. */
  suggested_limit?: number;
}

/** The metadata a list record may carry: never a receipt, content or archival core. */
const RECORD_FIELDS = [
  'event_id',
  'session_id',
  'custody',
  'sequence',
  'accepted_at',
  'preserved_at',
  'origin',
  'witness',
  'target_id',
  'exception',
  'content_retained',
] as const;
const STATUS_FIELDS = ['event_id', 'status', 'custody', 'restriction', 'deletion'] as const;
const SCOPE_FIELDS = ['label', 'complete_history', 'custody', 'filters'] as const;
const RANGE_FIELDS = ['count', 'first_sequence', 'last_sequence', 'truncated', 'next_cursor'] as const;

function protocolFault(): AdapterError {
  return new AdapterError(
    'SESS_PROTOCOL_ERROR',
    'Sess returned a response this client cannot accept. Check that the connector and Sess are compatible.',
  );
}
const isObject = (v: unknown): v is Record<string, unknown> =>
  v !== null && typeof v === 'object' && !Array.isArray(v);
function pick(source: unknown, fields: readonly string[]): JsonObject {
  if (!isObject(source)) throw protocolFault();
  const out: JsonObject = {};
  for (const f of fields) if (source[f] !== undefined) out[f] = plainJsonOrFault(source[f]);
  return out;
}
function plainJsonOrFault(v: unknown): JsonValue {
  try {
    return plainJson(v, 'response');
  } catch {
    throw protocolFault();
  }
}
function jsonOf(reply: EvidenceReply): unknown {
  if (reply.over || reply.contentType !== 'application/json') throw protocolFault();
  try {
    return JSON.parse(reply.body.toString('utf8'));
  } catch {
    throw protocolFault();
  }
}
/** The scope label every list and export carries: never a complete history. */
function scopeOf(value: unknown): JsonObject {
  const scope = pick(value, SCOPE_FIELDS);
  if (typeof scope.label !== 'string' || typeof scope.complete_history !== 'boolean') throw protocolFault();
  return scope;
}
const sha256 = (bytes: Buffer) => `sha256:${createHash('sha256').update(bytes).digest('hex')}`;
/** A Sess code or reason, only in its stable public shape. */
const safe = (v: unknown, re: RegExp) => (typeof v === 'string' && re.test(v) ? v : undefined);

/** The code and reason of a refusal in Sess's error shape; neither, for any other body. */
function refusalOf(reply: EvidenceReply): { code?: string; reason?: string } {
  let error: { code?: unknown; reason?: unknown } = {};
  if (!reply.over && reply.contentType === 'application/json') {
    try {
      const parsed = JSON.parse(reply.body.toString('utf8')) as { error?: unknown };
      if (isObject(parsed?.error)) error = parsed.error;
    } catch {
      // A body that is not Sess's error shape: the status alone decides.
    }
  }
  return { code: safe(error.code, /^[A-Z_]{1,64}$/), reason: safe(error.reason, /^[a-z_]{1,64}$/) };
}
/** Exactly Sess's two evidence refusals. */
function evidenceState(reply: EvidenceReply): 'restricted' | 'deleted' | undefined {
  if (reply.status === 409 && refusalOf(reply).code === 'EVIDENCE_RESTRICTED') return 'restricted';
  if (reply.status === 410 && refusalOf(reply).code === 'EVIDENCE_DELETED') return 'deleted';
  return undefined;
}

// ---- The tool -----------------------------------------------------------------------------------

export interface ReceiptsContext {
  /** Present only where the connection may read receipts (hosted, with the scope and the feature on). */
  reads?: EvidenceReads;
  /** The sizes this connection's sess_verify takes, when it offers sess_verify; else absent. */
  verify?: VerifyBounds;
  diagnostics: Diagnostics;
}

/** sess_receipts over one connection's evidence reads. */
export class ReceiptTools {
  readonly #c: ReceiptsContext;
  constructor(context: ReceiptsContext) {
    this.#c = context;
  }

  async receipts(args: ReceiptsArgs, signal?: AbortSignal): Promise<ReceiptsResult> {
    const reads = this.#c.reads;
    // No evidence reads, no request: never another credential in their place.
    if (!reads) throw new AdapterError('NOT_ALLOWED', M.notAllowed);
    const request = requestOf(args);
    let reply: EvidenceReply;
    try {
      reply = await reads.read(request, signal);
    } catch (error) {
      if (error instanceof SessError && (error.kind === 'configuration' || error.outcome === 'not_sent'))
        throw new AdapterError(
          'NOT_CONFIGURED',
          'The Sess client refused the request before sending it. Nothing was sent.',
        );
      throw new AdapterError('SESS_UNAVAILABLE', M.unavailable, true);
    }
    const held = args.operation === 'bundle' || args.operation === 'pdf' ? evidenceState(reply) : undefined;
    const result =
      reply.status >= 200 && reply.status < 300
        ? this.#ok(args, reply, reads)
        : held && 'eventId' in args
          ? await this.#fileHeld(args, held, reads, signal)
          : this.#refused(args, reply);
    this.#c.diagnostics('receipts_read', { operation: args.operation, state: result.state });
    return result;
  }

  /**
   * A bundle or PDF Sess refuses because of a receipt of its exchange. That can be another receipt
   * than the one named, which Sess still keeps: so the named receipt's own status is read, once, and
   * only that says it is restricted or deleted. Otherwise (it is available, or its status could not
   * be read) the refusal is of the file, and nothing is said of the receipt.
   */
  async #fileHeld(
    args: Extract<ReceiptsArgs, { eventId: string }>,
    held: 'restricted' | 'deleted',
    reads: EvidenceReads,
    signal?: AbortSignal,
  ): Promise<ReceiptsResult> {
    let own: unknown;
    try {
      const reply = await reads.read(requestOf({ operation: 'status', eventId: args.eventId }), signal);
      own =
        evidenceState(reply) ??
        (reply.status === 200 ? pick(jsonOf(reply), STATUS_FIELDS).status : undefined);
    } catch {
      // The file's own refusal stands; the receipt's state is not known here.
    }
    // A restricted receipt's file refused for good is a refusal of the file, not of a state that ends.
    if (own === 'deleted' || (own === 'restricted' && held === 'restricted'))
      return {
        operation: args.operation,
        state: own,
        note: own === 'deleted' ? N.deleted : N.restricted,
        code: own === 'deleted' ? 'EVIDENCE_DELETED' : 'EVIDENCE_RESTRICTED',
      };
    const code = held === 'deleted' ? 'EVIDENCE_DELETED' : 'EVIDENCE_RESTRICTED';
    this.#c.diagnostics('receipts_refused', { operation: args.operation, code });
    throw new AdapterError(code, held === 'deleted' ? M.fileDeleted : M.fileRestricted);
  }

  #refused(args: ReceiptsArgs, reply: EvidenceReply): ReceiptsResult {
    const { code, reason } = refusalOf(reply);
    const custody = (
      state: ReceiptState,
      note: string,
      extra: Partial<ReceiptsResult> = {},
    ): ReceiptsResult => ({
      operation: args.operation,
      state,
      note,
      ...(code ? { code } : {}),
      ...extra,
    });
    const one = args.operation === 'status' || args.operation === 'bundle' || args.operation === 'pdf';
    // Custody states are answers about the record, returned as Sess gives them.
    // A bundle is read on its exchange's own route: a 404 there can mean the exchange was removed
    // while its receipt is still kept.
    if (one && reply.status === 404)
      return custody('not_found', args.operation === 'bundle' ? N.bundleNotFound : N.notFound);
    if (one && reply.status === 409 && code === 'EVIDENCE_RESTRICTED')
      return custody('restricted', N.restricted);
    if (one && reply.status === 410 && code === 'EVIDENCE_DELETED') return custody('deleted', N.deleted);
    if (args.operation === 'pdf' && reply.status === 409 && code === 'RECEIPT_PDF_UNAVAILABLE') {
      const why = reason === 'writing_system' || reason === 'too_long' ? reason : undefined;
      return custody('pdf_unavailable', N.pdfUnavailable(why), why ? { reason: why } : {});
    }
    // Refusals: reported, never retried with another credential.
    const refusal = (e: AdapterError): never => {
      this.#c.diagnostics('receipts_refused', { operation: args.operation, code: e.code });
      throw e;
    };
    if (reply.status === 401) return refusal(new AdapterError('NOT_ALLOWED', M.refused));
    if (reply.status === 403 && code === 'WORKSPACE_SUSPENDED')
      return refusal(new AdapterError('WORKSPACE_SUSPENDED', M.suspended));
    if (reply.status === 403) return refusal(new AdapterError('NOT_ALLOWED', M.refused));
    if (reply.status === 429)
      return refusal(new AdapterError('RATE_LIMITED', M.rateLimited(reply.retryAfterS), true));
    if (reply.status === 400 || reply.status === 413 || reply.status === 422)
      return refusal(
        new AdapterError(
          'INVALID_ARGUMENTS',
          M.invalid([code ?? `HTTP ${reply.status}`, reason].filter(Boolean).join(', ')),
        ),
      );
    return refusal(new AdapterError('SESS_UNAVAILABLE', M.unavailable, true));
  }

  #ok(args: ReceiptsArgs, reply: EvidenceReply, reads: EvidenceReads): ReceiptsResult {
    switch (args.operation) {
      case 'list': {
        const body = jsonOf(reply);
        if (!isObject(body) || !Array.isArray(body.records)) throw protocolFault();
        const next = body.next_cursor;
        if (next !== null && typeof next !== 'string') throw protocolFault();
        const records = body.records.map((r) => {
          const record = pick(r, RECORD_FIELDS);
          if (typeof record.event_id !== 'string' || typeof record.session_id !== 'string')
            throw protocolFault();
          return record;
        });
        return {
          operation: 'list',
          state: 'ok',
          note: N.list,
          scope: scopeOf(body.scope),
          records,
          next_cursor: next,
        };
      }
      case 'status': {
        const record = pick(jsonOf(reply), STATUS_FIELDS);
        if (!['available', 'restricted', 'deleted'].includes(record.status as string)) throw protocolFault();
        return { operation: 'status', state: 'ok', note: N.status, record };
      }
      case 'bundle': {
        if (reply.over || reply.body.byteLength > RECEIPT_LIMITS.returnedFileBytes)
          return this.#tooLarge('bundle', reply, 'one_decision');
        if (!isObject(jsonOf(reply))) throw protocolFault();
        const file = fileOf(`sess-decision-${args.eventId}.json`, 'application/json', reply.body);
        return {
          operation: 'bundle',
          state: 'ok',
          note: this.#checkNote(N.bundle, file),
          coverage: 'one_decision',
          file,
        };
      }
      case 'pdf': {
        if (
          !reply.over &&
          (reply.contentType !== 'application/pdf' || !reply.body.subarray(0, 5).equals(PDF_MAGIC))
        )
          throw protocolFault();
        if (reply.over || reply.body.byteLength > RECEIPT_LIMITS.returnedFileBytes)
          return this.#tooLarge('pdf', reply, 'whole_session');
        const file = fileOf(`sess-receipt-${args.eventId}.pdf`, 'application/pdf', reply.body);
        return {
          operation: 'pdf',
          state: 'ok',
          note: this.#checkNote(N.pdf, file),
          coverage: 'whole_session',
          file,
        };
      }
      case 'export': {
        if (reply.over) return this.#tooLarge('export', reply, 'range');
        const doc = jsonOf(reply);
        if (!isObject(doc) || doc.type !== 'sess.evidence-export' || !Array.isArray(doc.records))
          throw protocolFault();
        // The file must be this connection's own workspace's, as the server resolved it.
        if (reads.workspaceId !== undefined && doc.workspace_id !== reads.workspaceId) throw protocolFault();
        const range = pick(doc.range, RANGE_FIELDS);
        if (typeof range.count !== 'number' || typeof range.truncated !== 'boolean') throw protocolFault();
        const summary = {
          scope: scopeOf(doc.scope),
          range,
          ...(typeof doc.disclosure === 'string' && doc.disclosure.length <= 1000
            ? { disclosure: doc.disclosure }
            : {}),
          content_purged: doc.records.filter(
            (r) => isObject(r) && isObject(r.content) && r.content.status === 'unavailable',
          ).length,
        };
        if (reply.body.byteLength > RECEIPT_LIMITS.returnedFileBytes) {
          const count = range.count;
          const fits = Math.floor((count * RECEIPT_LIMITS.returnedFileBytes) / reply.body.byteLength);
          return {
            ...this.#tooLarge('export', reply, 'range'),
            ...summary,
            ...(count > 1 ? { suggested_limit: Math.max(1, Math.min(fits, count - 1)) } : {}),
          };
        }
        return {
          operation: 'export',
          state: 'ok',
          note: N.export,
          coverage: 'range',
          ...summary,
          file: fileOf('sess-evidence-export.json', 'application/json', reply.body),
        };
      }
    }
  }

  /**
   * A bundle or a PDF: whether this connection's sess_verify takes it as returned, and, when it
   * does not, the note says where it can be checked.
   */
  #checkNote(note: string, file: ReturnedFile): string {
    const bounds = this.#c.verify;
    file.verifiable_here = verifiableHere(file, bounds);
    if (file.verifiable_here) return note;
    return `${note} ${N.notCheckableHere(file.encoding === 'utf8' ? 'text' : 'bytes', bounds)}`;
  }

  #tooLarge(
    what: 'bundle' | 'pdf' | 'export',
    reply: EvidenceReply,
    coverage: NonNullable<ReceiptsResult['coverage']>,
  ): ReceiptsResult {
    const size = reply.over ? reply.declaredBytes : reply.body.byteLength;
    this.#c.diagnostics('receipts_file_too_large', { operation: what });
    return {
      operation: what,
      state: 'too_large',
      note: N.tooLarge(what, size, RECEIPT_LIMITS.returnedFileBytes),
      coverage,
      size_bytes: size ?? null,
      limit_bytes: RECEIPT_LIMITS.returnedFileBytes,
    };
  }
}

const PDF_MAGIC = Buffer.from('%PDF-', 'latin1');

function fileOf(name: string, mediaType: ReturnedFile['media_type'], body: Buffer): ReturnedFile {
  const text = mediaType === 'application/json';
  return {
    name,
    media_type: mediaType,
    encoding: text ? 'utf8' : 'base64',
    bytes: body.byteLength,
    sha256: sha256(body),
    content: text ? body.toString('utf8') : body.toString('base64'),
    // Set for a bundle or a PDF by #checkNote; an export is not a file sess_verify reads.
    verifiable_here: false,
  };
}

/**
 * Whether sess_verify, with these bounds, takes a returned file exactly as returned: base64 as
 * content_base64, text as content, by the limits its argument check applies (parseVerifyArgs).
 * False without bounds: sess_verify is not offered on this connection.
 */
export function verifiableHere(
  file: Pick<ReturnedFile, 'encoding' | 'bytes' | 'content'>,
  bounds: VerifyBounds | undefined,
): boolean {
  if (!bounds || file.bytes > bounds.maxBytes) return false;
  return file.encoding === 'base64'
    ? file.content.length <= bounds.maxBase64Chars
    : file.content.length <= bounds.maxContentChars;
}

/** The one request each operation makes, to its own path, from checked IDs only. */
export function requestOf(args: ReceiptsArgs): EvidenceRequest {
  switch (args.operation) {
    case 'list':
      return { method: 'GET', path: '/v1/evidence', query: args.query };
    case 'status':
      return { method: 'GET', path: `/v1/evidence/records/${args.eventId}` };
    case 'bundle':
      return { method: 'GET', path: `/v1/sessions/${args.sessionId}/events/${args.eventId}/bundle` };
    case 'pdf':
      return { method: 'GET', path: `/v1/evidence/records/${args.eventId}/pdf` };
    case 'export':
      return { method: 'POST', path: '/v1/evidence/export', body: args.body };
  }
}
