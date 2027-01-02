import { VERSION } from './version.js';

/**
 * Adapter errors are reported to the MCP client as tool execution errors (`isError: true`) with a
 * stable code and a fixed, secret-free message. They never carry SESS response bodies, request
 * secrets, human URLs or local storage paths. The one exception is the inbox (sess_inbox and
 * sess_response's inbox selector): there a refusal relays Sess's own message for an agent, which
 * the SDK passes on only as plain text with no link, credential or token, and which is checked
 * again here (relayedMessage in operations.ts).
 */
export const ADAPTER_ERROR_CODES = [
  'INVALID_ARGUMENTS',
  'NOT_CONFIGURED',
  'HANDLE_NOT_FOUND',
  'BINDING_MISMATCH',
  'REVISION_MISMATCH',
  'RESPONSE_MISMATCH',
  'INVALID_STATE',
  'PENDING_MUTATION_DIFFERS',
  'MUTATION_PENDING',
  'CREATE_OUTCOME_UNKNOWN',
  'CREATE_REJECTED',
  'PLAN_LIMIT_REACHED',
  'CREATED_NOT_SAVED',
  'OUTCOME_UNKNOWN',
  'MUTATION_REJECTED',
  'RECOVERY_BLOCKED',
  'VERIFICATION_FAILED',
  'RECEIPT_NEWER',
  'SESS_UNAVAILABLE',
  'SESS_PROTOCOL_ERROR',
  'STATE_STORE_ERROR',
  'STATE_STORE_FULL',
  // The inbox (sess-mcp-tools/8): Sess refused it, nothing changed.
  /** The connection may not use inboxes, the inbox is retired, or the account is not one that may. */
  'NOT_ALLOWED',
  /** This workspace has no inbox with that ID or name. */
  'NOT_FOUND',
  /** The name, or one that reads like it, is already in use. */
  'NAME_TAKEN',
  /** Too many calls of this kind for now; the same call may succeed after a wait. */
  'RATE_LIMITED',
  // sess_answer (sess-mcp-tools/9): nothing was sent for the call.
  /** The question changed after it was read: read it again. */
  'STALE_REVISION',
  /** The link takes no answer here now: waiting, completed, or answered on its page. */
  'NOT_ANSWERABLE',
  /** A different answer to this revision is saved and pending, accepted or unknown. */
  'ANSWER_CONFLICT',
  // sess_agent and sess_invoke (sess-mcp-tools/10).
  /** The agent is not ready for this: unverified, turned off, or not open to this connection. */
  'NOT_READY',
  /** Sess could not verify that the agent's owner controls the agent's site. */
  'AGENT_VERIFICATION_FAILED',
  /** The agent changed after this connection was allowed to start it. */
  'VERSION_CONFLICT',
  /** This start_id was used for a different agent or input; nothing was sent. */
  'START_CONFLICT',
  /** An earlier start of this agent from this connection is not resolved. */
  'START_UNRESOLVED',
  /** Sess did not confirm the start; only the identical call can tell, or nothing can. */
  'START_UNCERTAIN',
  /** The start was definitely not made, and its start_id is spent. */
  'START_NOT_MADE',
  // sess_receipts (sess-mcp-tools/10).
  /** Sess refused the read: the workspace is switched off. */
  'WORKSPACE_SUSPENDED',
  // sess_publish, sess_complete, and sess_receipts' files: Sess's own codes for a known refusal.
  /** A receipt of the exchange is restricted. The refusal lasts while the restriction does. */
  'EVIDENCE_RESTRICTED',
  /** A receipt of the exchange was deleted. The refusal is permanent. */
  'EVIDENCE_DELETED',
] as const;
export type AdapterErrorCode = (typeof ADAPTER_ERROR_CODES)[number];

/**
 * A value over its length limit: a JSON pointer to it in the tool arguments (or, from Sess, in the
 * request body), the most it may have and what it has, in Unicode code points.
 */
export interface LengthDetail {
  field: string;
  limit: number;
  length: number;
}

/**
 * The shorten rule's approval exception, added at the end of Sess's sentence for a value over its
 * limit (`lengthMessage`, `fallbackLabelMessage`).
 */
export const APPROVE_UNCHANGED =
  'If it is something the person must approve, do not shorten it: put it unchanged in one or more text components.';

/**
 * Sess's own sentences for a length error (`field` is a JSON pointer), with the approval
 * exception; the title (sess_ask's question) and the result's rows (Sess copy RES-2) have their own.
 */
export function lengthMessage(field: string, limit: number, length: number): string {
  if (field === '/interaction/title' || field === '/question')
    return `The title can be at most ${limit} characters. Keep it to a short heading, about 40.`;
  if (field === '/result/rows')
    return `${field} has ${length} rows; the limit is ${limit}. Send at most ${limit}.`;
  return `${field} is ${length} characters; the limit is ${limit}. Shorten it to at most ${limit} characters. ${APPROVE_UNCHANGED}`;
}

/**
 * The line for an answer whose receipt is newer than this package can check (signed; its second
 * sentence is proposed, 26 December 2026). It is never a verification failure: nothing is released,
 * recorded or blocked, and the same answer verifies once the package is updated.
 */
export function receiptNewerMessage(): string {
  return `This receipt is newer than @sess.si/mcp ${VERSION}. A newer @sess.si/mcp checks it. No answer data was returned.`;
}

/** Sess's sentence for an enum ID with no option label, shown as its own label and too long. */
export function fallbackLabelMessage(field: string, limit: number, length: number): string {
  return `${field} is ${length} characters and has no option label, so it is shown as its label; the limit is ${limit}. Give it an option label of at most ${limit} characters, or shorten it. ${APPROVE_UNCHANGED}`;
}

/**
 * The fault a reader (sess_read_link, sess_read_agent, sess_read_run) raises if anything ever asks
 * it to write: it was given no way to, so nothing is sent. Never expected; a test holds that.
 */
export class ReaderHasNoWrite extends Error {
  constructor(operation: string) {
    super(`A reader has no ${operation}.`);
    this.name = 'ReaderHasNoWrite';
  }
}

export class AdapterError extends Error {
  readonly code: AdapterErrorCode;
  /** True when repeating the same call later may succeed without operator action. */
  readonly retryable: boolean;
  /** Set only for a value over its length limit: fix that value and call again. */
  readonly tooLong?: LengthDetail;
  constructor(code: AdapterErrorCode, message: string, retryable = false, tooLong?: LengthDetail) {
    super(message);
    this.name = 'AdapterError';
    this.code = code;
    this.retryable = retryable;
    if (tooLong) this.tooLong = tooLong;
  }
  /** `field`, `limit` and `length` appear beside the code only for a length error. */
  toJSON(): { code: AdapterErrorCode; message: string; retryable: boolean } & Partial<LengthDetail> {
    return {
      code: this.code,
      message: this.message,
      retryable: this.retryable,
      ...(this.tooLong ? { ...this.tooLong } : {}),
    };
  }
}

/**
 * Removes the configured secrets and any capability-shaped material from free text before it can
 * reach stderr. Human URLs are bearer capabilities; the owner key is a credential. Fail closed:
 * every run of 22 or more base64url characters is withheld, whatever its letter case, because a
 * short-link token is 22 such characters (128 bits) and a /s/ token 43, and either may arrive glued
 * to other token characters. Known codes and event names are kept only as structured diagnostic
 * values (stderrDiagnostics), never for their shape in free text.
 */
export function redact(text: string, secrets: readonly string[] = []): string {
  let out = text;
  for (const secret of [...secrets].filter((s) => s && s.length >= 8).sort((a, b) => b.length - a.length)) {
    out = out.split(secret).join('[redacted]');
  }
  return out
    .replace(/https?:\/\/[^\s"'<>]+/gi, '[url]')
    .replace(/\/[sn]\/[^\s"'<>?#]*/g, '[capability-path]')
    .replace(/sess_(?:sk|mg|tk|mk|gr|pc|cb|hk)_[A-Za-z0-9_-]+/g, '[key]')
    .replace(/Bearer\s+[^\s"']+/gi, 'Bearer [redacted]')
    .replace(/[A-Za-z0-9_-]{22,}/g, '[token]');
}

/**
 * Every diagnostic event name. The Diagnostics type admits only these, so this list is the source
 * of the names; stderrDiagnostics prints a listed name as it is and redacts anything else.
 */
export const DIAGNOSTIC_EVENTS = [
  'configured',
  'create_rejected',
  'create_recovered',
  'create_unknown',
  'created',
  'verification_deferred',
  'verification_not_configured',
  'verification_failed',
  'receipt_newer',
  'answered',
  'currentness_read_failed',
  'answer_superseded',
  'expired',
  'block_skipped_stale',
  'blocked',
  'publish_failed',
  'complete_failed',
  'complete_readback_failed',
  'completed',
  'published',
  'tool_error',
  'tool_internal_error',
  'http_protocol_rejected',
  'http_rejected',
  'http_auth_error',
  'http_principal_invalid',
  'http_internal_error',
  // The inbox: a create Sess confirmed, and a change Sess refused. Never the inbox's name or address.
  'inbox_created',
  'inbox_refused',
  // sess_answer: never the link, the secret or the answer's data.
  'answer_read',
  'answer_read_failed',
  'answer_refused',
  'answer_unknown',
  'answer_accepted',
  'answer_file_pending',
  'answer_file_rejected',
  // sess_agent and sess_invoke: never an agent's endpoint, a grant, a credential or an input.
  'agent_registered',
  'agent_refused',
  'grant_issued',
  'grant_revoked',
  'start_admitted',
  'start_recovered',
  'start_unknown',
  'start_refused',
  // sess_receipts: the operation and the state or code only; never an ID, a cursor or a file.
  'receipts_read',
  'receipts_refused',
  'receipts_file_too_large',
  // sess_complete's close_group: what closed the group, or the code; never the Ask's ID.
  'group_closed',
  'group_close_refused',
  'group_close_unknown',
  // The question returned with an answer (sess-mcp-tools/11): why it is null, and the code; never
  // its text, an ID or a handle.
  'question_unavailable',
] as const;
export type DiagnosticEvent = (typeof DIAGNOSTIC_EVENTS)[number];

/** The SDK's error kinds (SessErrorKind in @sess.si/sdk): the prefix of a `kind/CODE` value. */
export const SESS_ERROR_KINDS = [
  'configuration',
  'api',
  'transport',
  'timeout',
  'aborted',
  'protocol',
  'unknown_outcome',
  'receipt_verification',
  'receipt_newer',
  'wait_ended',
] as const;

/**
 * Sess error codes: the API's Error code enum (contract/openapi.json, components.schemas.Error)
 * and the codes the SDK raises itself (`code: '...'` in the SDK's src/). tests/config.test.ts keeps
 * this list in step with both sources in this repository.
 */
export const SESS_ERROR_CODES = [
  'ACTION_NOT_ALLOWED',
  'ACTION_NOT_FOUND',
  'CREDENTIAL_PROVIDER_FAILED',
  'EVIDENCE_DELETED',
  'EVIDENCE_RESTRICTED',
  'FILE_NOT_SAVED',
  'FILE_NOT_VERIFIED',
  'GRANT_MISMATCH',
  'HOLDER_ENROLLMENT_REFUSED',
  'IDEMPOTENCY_CONFLICT',
  'INTERNAL',
  'INVALID_ANSWER',
  'INVALID_API_KEY',
  'INVALID_API_ORIGIN',
  'INVALID_ETAG',
  'INVALID_GRANT',
  'INVALID_GRANT_FILE',
  'INVALID_IF_MATCH',
  'INVALID_JSON',
  'INVALID_LINK',
  'INVALID_OUT',
  'INVALID_QUESTION',
  'INVALID_RESPONSE',
  'INVALID_RUN',
  'INVALID_SCHEMA',
  'INVALID_WAIT',
  'INVALID_WORKSPACE_CONTEXT',
  'INVOCATION_TERMINAL',
  'LINK_NOT_ACTIVE',
  'LINK_PAGE_ONLY',
  'LINK_VERSION_NOT_SERVED',
  'NOT_FOUND',
  'OUT_EXISTS',
  'PAYLOAD_TOO_LARGE',
  'PAYMENT_IN_PROGRESS',
  'PLAN_LIMIT_REACHED',
  'PRECONDITION_REQUIRED',
  'RATE_LIMITED',
  'READ_INCONSISTENT',
  'RECEIPT_NEWER',
  'RECEIPT_PDF_UNAVAILABLE',
  'RECORD_BINDING_MISMATCH',
  'REDIRECT_REFUSED',
  'RESPONDENT_NOT_LISTED',
  'RESPONSE_LIMIT_REACHED',
  'RESPONSE_TOO_LARGE',
  'RUN_NOT_RECOVERED',
  'SDK_OUT_OF_DATE',
  'SERVICE_UNAVAILABLE',
  'SESSION_COMPLETED',
  'SESSION_ENDED',
  'SESSION_NOT_FOUND',
  'SESSION_REVISION_CONFLICT',
  'SESSION_ROUND_LIMIT',
  'SIGN_IN_UNAVAILABLE',
  'START_CARD',
  'START_CARD_EXPECTED',
  'SUBSCRIPTION_EXISTS',
  'TARGET_INVALID_CAPABILITY',
  'TARGET_INVALID_URL',
  'TARGET_NAME_TAKEN',
  'TARGET_VERIFICATION_FAILED',
  'TARGET_VERSION_CONFLICT',
  'TRIAL_UNAVAILABLE',
  'UNAUTHORIZED',
  'UNKNOWN_COMPONENT',
  'VALIDATION_FAILED',
  'WAIT_TIMEOUT',
  'WEBHOOK_INVALID_URL',
  'WEBHOOK_NOT_CONFIGURED',
  'WEBHOOK_VERIFICATION_FAILED',
  'WORKSPACE_SUSPENDED',
] as const;

/** The adapter's own reasons for blocking a handle (operations.ts #block), besides Sess codes. */
export const BLOCK_REASONS = [
  'NOT_INTERACTIVE',
  'CLOSED_WITHOUT_RESPONSE',
  'REVISION_SUPERSEDED',
  'WAIT_ENDED',
  'UNEXPECTED_PROGRESS',
  'LINK_EXPIRED',
  'COMPLETE_NOT_CONFIRMED',
  'PUBLISH_NOT_CONFIRMED',
  'SDK_CONFIGURATION',
  'UNEXPECTED',
] as const;

const KNOWN_EVENTS: ReadonlySet<string> = new Set(DIAGNOSTIC_EVENTS);
const KNOWN_KINDS: ReadonlySet<string> = new Set(SESS_ERROR_KINDS);
const KNOWN_CODES: ReadonlySet<string> = new Set([
  ...ADAPTER_ERROR_CODES,
  ...SESS_ERROR_CODES,
  ...BLOCK_REASONS,
]);

/**
 * A structured diagnostic value that is exactly a known code: an adapter or Sess code, a block
 * reason, or `kind/CODE` (sessCode in operations.ts) from a known kind and a known code. Exact
 * matches against the lists above only; nothing is kept for its shape.
 */
export function isKnownCode(value: string): boolean {
  if (KNOWN_CODES.has(value)) return true;
  const slash = value.indexOf('/');
  return slash > 0 && KNOWN_KINDS.has(value.slice(0, slash)) && KNOWN_CODES.has(value.slice(slash + 1));
}

export type Diagnostics = (
  event: DiagnosticEvent,
  fields?: Record<string, string | number | boolean>,
) => void;

/**
 * Line-oriented stderr diagnostics. Only fixed event names and primitive, already-safe fields are
 * accepted. A listed event name, and a string field value that is exactly a known code, are printed
 * as they are; every other part still passes through redact() with the known secrets. stdout
 * belongs to the MCP protocol and is never written here.
 */
export function stderrDiagnostics(
  write: (line: string) => void,
  secrets: () => readonly string[],
): Diagnostics {
  return (event, fields = {}) => {
    try {
      const known = secrets();
      const parts = [`sess-mcp: ${KNOWN_EVENTS.has(event) ? event : redact(String(event), known)}`];
      for (const [key, value] of Object.entries(fields)) {
        parts.push(
          typeof value === 'string' && isKnownCode(value)
            ? `${redact(key, known)}=${value}`
            : redact(`${key}=${String(value)}`, known),
        );
      }
      write(`${parts.join(' ')}\n`);
    } catch {
      // Diagnostics never affect protocol behavior.
    }
  };
}
