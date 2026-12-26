import { createHash, createHmac, randomBytes, randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, open, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { AdapterError } from './errors.js';
import { canonicalJson } from './internal/shared.js';
import {
  EVENT_ID_PATTERN,
  HANDLE_PATTERN,
  isRecentPosition,
  recentTimeKey,
  type JsonObject,
  type RecentPosition,
} from './validate.js';

export type { RecentPosition } from './validate.js';

/** Recovery state names shared with the companion adapter contract. */
export const STATES = [
  'create_intent',
  'create_unknown',
  'waiting',
  'answered',
  'publish_pending',
  'complete_pending',
  'completed',
  'needs_resume',
  'blocked',
] as const;
export type RecoveryState = (typeof STATES)[number];

/**
 * The owner-private boundary a stdio handle is bound to. stdio has no authenticated conversation
 * identity, so the boundary is the configured profile, API origin and credential generation.
 * The credential generation is a keyed digest local to the profile; the raw key is never stored.
 * This is the on-disk shape of record schema 2 and is unchanged.
 */
export interface ProfileBinding {
  profile: string;
  origin: string;
  credentialGeneration: string;
}

/**
 * The boundary a hosted handle is bound to: the server-resolved workspace, user or service
 * principal, client (agent host) and consent grant with its stable generation. A token refresh
 * keeps the generation, so handles survive it; a revoked or re-issued grant has a new generation
 * and its earlier handles are refused. `credentialGeneration` is an unkeyed digest of the other
 * fields (no secret is involved); pending mutations record it, as for the profile binding.
 */
export interface GrantBinding {
  kind: 'grant';
  origin: string;
  workspaceId: string;
  principalId: string;
  clientId: string;
  grantId: string;
  grantGeneration: string;
  credentialGeneration: string;
}

export type Binding = ProfileBinding | GrantBinding;

/** The authority fields of a hosted binding, as resolved server-side for one request. */
export type GrantAuthority = Omit<GrantBinding, 'kind' | 'credentialGeneration'>;

export const WORKSPACE_ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;
/** Principal, client, grant and generation identifiers: printable ASCII, bounded. */
export const AUTHORITY_ID_PATTERN = /^[\x21-\x7e]{1,2048}$/;
const ORIGIN_PATTERN = /^https?:\/\/[\x21-\x7e]{1,2048}$/;

function grantDigest(a: GrantAuthority): string {
  const fields = {
    origin: a.origin,
    workspaceId: a.workspaceId,
    principalId: a.principalId,
    clientId: a.clientId,
    grantId: a.grantId,
    grantGeneration: a.grantGeneration,
  };
  const digest = createHash('sha256').update(canonicalJson(fields), 'utf8').digest('base64url');
  return `cg1_${digest.slice(0, 22)}`;
}

/** Builds the binding for one server-resolved authority; throws a TypeError if a field is malformed. */
export function grantBinding(authority: GrantAuthority): GrantBinding {
  const ok =
    typeof authority.origin === 'string' &&
    ORIGIN_PATTERN.test(authority.origin) &&
    typeof authority.workspaceId === 'string' &&
    WORKSPACE_ID_PATTERN.test(authority.workspaceId) &&
    [authority.principalId, authority.clientId, authority.grantId, authority.grantGeneration].every(
      (value) => typeof value === 'string' && AUTHORITY_ID_PATTERN.test(value),
    );
  if (!ok) throw new TypeError('Invalid hosted authority: malformed origin or identifier.');
  return {
    kind: 'grant',
    origin: authority.origin,
    workspaceId: authority.workspaceId,
    principalId: authority.principalId,
    clientId: authority.clientId,
    grantId: authority.grantId,
    grantGeneration: authority.grantGeneration,
    credentialGeneration: grantDigest(authority),
  };
}

/** True when two bindings name exactly the same authority. */
export function sameBinding(a: Binding, b: Binding): boolean {
  try {
    assertBindingAccess(a, b);
    return true;
  } catch {
    return false;
  }
}

/**
 * Access check for a loaded record against the authority of the current call. A profile binding
 * must match exactly (BINDING_MISMATCH, as before). For a hosted binding there are three cases:
 * - a record of another origin, workspace, principal, client or grant is reported as an unknown
 *   handle (HANDLE_NOT_FOUND), so its existence is not disclosed; on Sess's hosted connector every
 *   authorization is a new grant, so this is what an earlier connection's handle answers;
 * - a token refresh keeps the grant and its generation, so the handles load as before;
 * - the same grant at another generation is BINDING_MISMATCH. The hosted connector changes a
 *   generation only by revoking the grant, and a revoked grant's token is refused before any
 *   handle is loaded, so this answer guards the store rather than one a hosted user meets.
 */
export function assertBindingAccess(record: Binding, expected: Binding): void {
  if (!('kind' in expected)) {
    if (
      'kind' in record ||
      record.profile !== expected.profile ||
      record.origin !== expected.origin ||
      record.credentialGeneration !== expected.credentialGeneration
    )
      throw new AdapterError(
        'BINDING_MISMATCH',
        'This exchange belongs to a different Sess profile, API origin or credential. It was not accessed.',
      );
    return;
  }
  if (
    !('kind' in record) ||
    record.kind !== 'grant' ||
    record.origin !== expected.origin ||
    record.workspaceId !== expected.workspaceId ||
    record.principalId !== expected.principalId ||
    record.clientId !== expected.clientId ||
    record.grantId !== expected.grantId
  )
    throw new AdapterError('HANDLE_NOT_FOUND', 'Unknown exchange handle.');
  if (
    record.grantGeneration !== expected.grantGeneration ||
    record.credentialGeneration !== expected.credentialGeneration
  )
    throw new AdapterError(
      'BINDING_MISMATCH',
      'This exchange belongs to an earlier authorization of this agent host. It was not accessed.',
    );
}

export interface VerifiedAnswer {
  revision: number;
  eventId: string;
  actionId: string;
  data: JsonObject;
}

export interface PendingMutation {
  operation: 'publish' | 'complete';
  sessionId: string;
  ifMatch: string;
  idempotencyKey: string;
  credentialGeneration: string;
  expectedRevision: number;
  responseEventId: string;
  /**
   * Exact publish body, or a complete's body when it carries the agent's result; replay sends
   * this JSON value unchanged.
   */
  body?: JsonObject;
}

/**
 * sess_invoke (sess-mcp-tools/10): one start of an agent this connection asked for, kept under the
 * caller's `start_id` (its record's handle is derived from it, startHandle; the raw ID is not
 * stored). Saved before anything is sent, with the grant it is sent with, the request ID minted
 * for it and the exact canonical input: every send of this start, after a timeout, a lost reply or
 * a restart, is exactly that combination, so Sess answers it with the same run (its replay key is
 * the grant and the request ID). A start is never sent with another grant or request ID, and a
 * changed agent or input under the same `start_id` conflicts (the record's `requestDigest`).
 *
 * `intent`: not known to be admitted; `sendBegun` once a send may have left, `uncertain` once a send
 * ended without a definite answer (then only the identical resend can tell, and while the grant
 * lives). `admitted`: Sess admitted it; the run and the credential that reads and cancels it are
 * kept, the grant and the input are not. `refused`: Sess definitely admitted nothing and this start
 * cannot be made as it is (its grant ended, the agent changed, the input was refused); a spent
 * marker. A record whose run has ended keeps no credential, only what the run returned.
 */
export interface PendingStart {
  targetId: string;
  grantId: string;
  /** The grant's audience: the exact origin every send of this start comes from. */
  audience: string;
  grantExpiresAt: string;
  status: 'intent' | 'admitted' | 'refused';
  /** The request ID this start is sent with, every time (22 base64url characters, 128 bits). */
  requestId: string;
  /** The grant's secret, while the start is an intent: sealed in a hosted store, never shown. */
  grantSecret?: string;
  /** The exact canonical input, while the start is an intent. */
  input?: JsonObject;
  sendBegun: boolean;
  uncertain: boolean;
  /** With `refused`: why (a Sess code, or GRANT_ENDED when the grant ended before any send). */
  refusal?: string;
  invocationId?: string;
  /** The run's participant credential, while the run has not ended: sealed in a hosted store, never shown. */
  participantCredential?: string;
  /** The run as last read: its status, reason, times and, once completed, its result. */
  run?: StartedRun;
}

/** A run as Sess last described it (`GET /v1/invocations/{id}`), never a credential. */
export interface StartedRun {
  status: (typeof RUN_STATUSES)[number];
  reason: string | null;
  targetVersion: number;
  createdAt: string;
  expiresAt: string;
  finishedAt: string | null;
  result: JsonObject | null;
}

/** A run's statuses; the last four are final. */
export const RUN_STATUSES = [
  'admitted',
  'dispatching',
  'dispatched',
  'unknown',
  'completed',
  'failed',
  'cancelled',
  'expired',
] as const;
export const FINAL_RUN_STATUSES: readonly string[] = ['completed', 'failed', 'cancelled', 'expired'];

/**
 * sess_invoke: this connection's permission to start one agent (a start grant it issued, one per
 * agent, as Sess keeps one live grant per connection and agent). Its secret is never shown, and a
 * hosted store seals it. `open` lists the starts sent with it whose admission is not settled, so a
 * new grant (which revokes this one) is refused while one of them could still be resolved with it.
 */
export interface HeldStartGrant {
  targetId: string;
  grantId: string;
  secret: string;
  audience: string;
  targetVersion: number;
  expiresAt: string;
  open: string[];
}

/** The most starts one held grant lists as unsettled (each also holds a place of its own). */
export const MAX_OPEN_STARTS = 100;

/** The handle of the record kept for `key` of `kind`, under this authority (128 bits, HANDLE_PATTERN). */
function derivedHandle(binding: Binding, kind: 'start' | 'grant', key: string): string {
  const digest = createHash('sha256')
    .update(`sess.mcp.${kind}.v1\u0000${binding.credentialGeneration}\u0000${key}`, 'utf8')
    .digest();
  return `sh_${digest.subarray(0, 16).toString('base64url')}`;
}
/** The record of the start a caller named `startId` on this authority. */
export function startHandle(binding: Binding, startId: string): string {
  return derivedHandle(binding, 'start', startId);
}
/** The record of this authority's start grant for agent `targetId`. */
export function startGrantHandle(binding: Binding, targetId: string): string {
  return derivedHandle(binding, 'grant', targetId);
}
/** What a repeat of a start must match: its agent and its exact canonical input. */
export function startDigest(targetId: string, input: JsonObject): string {
  return createHash('sha256')
    .update(canonicalJson({ agent: targetId, input }), 'utf8')
    .digest('hex');
}
/** A held grant's record digest (records need one; a grant record has no request). */
export function startGrantDigest(targetId: string): string {
  return createHash('sha256').update(`sess.mcp.grant.v1\u0000${targetId}`, 'utf8').digest('hex');
}
/** The record state a start is kept in: what the store counts and the hosted row shows. */
export function startState(start: PendingStart): RecoveryState {
  if (start.status === 'intent') return start.uncertain ? 'create_unknown' : 'create_intent';
  if (start.status === 'refused') return 'completed';
  return start.run && FINAL_RUN_STATUSES.includes(start.run.status) ? 'completed' : 'waiting';
}

/**
 * A confirmed publish or complete, keyed by the accepted event it consumed. Exact replays of the
 * same call are recognized only when operation, expected revision and the canonical body digest
 * (a publish's body; a complete's when it carried a result) all match.
 */
export interface ProcessedTransition {
  eventId: string;
  operation: 'publish' | 'complete';
  expectedRevision: number;
  /** SHA-256 of the canonical publish body, or of a complete's body with a result; else absent. */
  bodyDigest?: string;
}

/** Current record schema. Records of any other schema stop with STATE_STORE_ERROR before dispatch. */
export const RECORD_SCHEMA = 2;

export interface HandleRecord {
  schema: typeof RECORD_SCHEMA;
  handle: string;
  binding: Binding;
  state: RecoveryState;
  createdAt: string;
  updatedAt: string;
  /** SHA-256 of the canonical create request; a create intent never stores a second body. */
  requestDigest: string;
  sessionId?: string;
  /**
   * An Ask (sess_ask with respondents) instead of one Session: no sessionId, answer or pending
   * mutation; `waiting` until it is closed and no more answers can come, then `completed`.
   */
  askId?: string;
  /**
   * With `askId` only: SHA-256 of round one's canonical interaction as each respondent's Session
   * stores it. A respondent's answer is released only when its verified surface has this digest.
   * Optional in record schema 2: records without an Ask never carry it.
   */
  askSurfaceDigest?: string;
  /**
   * The person's link (a bearer capability) from the create reply. It is written at create and
   * deleted only when the record is completed (a confirmed sess_complete, a group closed, or a
   * group question's final read); the connector never reads it back: a result's link comes from
   * the create call's own reply. A local profile store keeps it in its owner-private file until
   * then, so a blocked record (an expired link's included) and an exchange never seen ending keep
   * it there. The hosted store removes it before sealing on every save, so the hosted record of a
   * created exchange never holds it. Getting a continuation link back is a separate path, not this
   * field: a public start's private link is saved in its answer intent (sealed in a hosted store)
   * (`privateLink`, src/answer-store.ts); for an agent started through its address, the run's
   * participant credential reads the run until the agent's first question is ready, and then
   * `privateLink` holds that question's private link, in the same intent and kept the same way.
   */
  humanUrl?: string;
  /** The revision the agent is currently waiting on or has an answer for. */
  revision: number;
  /** ETag of the snapshot that contained the verified answer; the If-Match for the next write. */
  etag?: string;
  answer?: VerifiedAnswer;
  pending?: PendingMutation;
  /** Accepted events already consumed by a confirmed publish or complete. */
  processed: ProcessedTransition[];
  blockedReason?: string;
  /**
   * sess_invoke: a start (its record holds nothing else: no Session, Ask, answer or mutation).
   * Optional in record schema 2: records of the earlier tools never carry it.
   */
  start?: PendingStart;
  /** sess_invoke: a held start grant (alone in its record, as a start is). */
  startGrant?: HeldStartGrant;
}

const SESSION_ID = /^ses_[0-9A-HJKMNP-TV-Z]{26}$/;
const ASK_ID = /^ask_[0-9A-HJKMNP-TV-Z]{26}$/;
const ETAG = /^"[\x21\x23-\x7e\x80-\xff]{0,1024}"$/;
const IDEMPOTENCY_KEY = /^[A-Za-z0-9_.:-]{1,128}$/;
const GENERATION = /^cg1_[A-Za-z0-9_-]{22}$/;
const MAX_RECORD_BYTES = 256 * 1024;

function corrupt(): never {
  throw new AdapterError(
    'STATE_STORE_ERROR',
    'A saved exchange record is unreadable or inconsistent. It was left unchanged for manual inspection.',
  );
}
function str(value: unknown, regex?: RegExp): value is string {
  return typeof value === 'string' && (!regex || regex.test(value));
}
function obj(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) corrupt();
  return value as Record<string, unknown>;
}

/**
 * The persisted shape of a binding, checked: a hosted grant (its generation digest recomputed) or a
 * profile. Any other shape is STATE_STORE_ERROR. Shared by the handle and answer records.
 */
export function checkBinding(value: unknown): void {
  const b = obj(value);
  if (b.kind === 'grant') {
    if (
      !str(b.origin, ORIGIN_PATTERN) ||
      !str(b.workspaceId, WORKSPACE_ID_PATTERN) ||
      !str(b.principalId, AUTHORITY_ID_PATTERN) ||
      !str(b.clientId, AUTHORITY_ID_PATTERN) ||
      !str(b.grantId, AUTHORITY_ID_PATTERN) ||
      !str(b.grantGeneration, AUTHORITY_ID_PATTERN) ||
      !str(b.credentialGeneration, GENERATION) ||
      b.credentialGeneration !== grantDigest(b as unknown as GrantAuthority)
    )
      corrupt();
  } else if (!str(b.profile) || !str(b.origin) || !str(b.credentialGeneration, GENERATION)) corrupt();
}

/**
 * Version-checked decode of a persisted record: before any network dispatch, and again when a record
 * is loaded after one. So neither refusal says whether anything was sent.
 */
export function decodeRecord(raw: unknown, expectedHandle: string): HandleRecord {
  const r = obj(raw);
  if (r.schema !== RECORD_SCHEMA)
    throw new AdapterError(
      'STATE_STORE_ERROR',
      'A saved exchange record uses an unsupported format version. It was left unchanged for manual inspection.',
    );
  if (r.handle !== expectedHandle || !str(r.handle, HANDLE_PATTERN)) corrupt();
  checkBinding(r.binding);
  if (!STATES.includes(r.state as RecoveryState)) corrupt();
  if (!str(r.createdAt) || !str(r.updatedAt) || !str(r.requestDigest, /^[0-9a-f]{64}$/)) corrupt();
  if (!Number.isSafeInteger(r.revision) || (r.revision as number) < 1) corrupt();
  if (!Array.isArray(r.processed)) corrupt();
  const seen = new Set<string>();
  for (const item of r.processed) {
    const t = obj(item);
    if (
      !str(t.eventId, EVENT_ID_PATTERN) ||
      seen.has(t.eventId) ||
      (t.operation !== 'publish' && t.operation !== 'complete') ||
      !Number.isSafeInteger(t.expectedRevision) ||
      (t.expectedRevision as number) < 1 ||
      (t.operation === 'publish'
        ? !str(t.bodyDigest, /^[0-9a-f]{64}$/)
        : t.bodyDigest !== undefined && !str(t.bodyDigest, /^[0-9a-f]{64}$/))
    )
      corrupt();
    seen.add(t.eventId);
  }
  const state = r.state as RecoveryState;
  if (r.start !== undefined || r.startGrant !== undefined) {
    checkStartRecord(r, state);
    return JSON.parse(JSON.stringify(r)) as HandleRecord;
  }
  if (r.sessionId !== undefined && !str(r.sessionId, SESSION_ID)) corrupt();
  if (r.askId !== undefined) {
    if (
      !str(r.askId, ASK_ID) ||
      !str(r.askSurfaceDigest, /^[0-9a-f]{64}$/) ||
      r.sessionId !== undefined ||
      r.answer !== undefined ||
      r.pending !== undefined ||
      r.etag !== undefined ||
      r.revision !== 1 ||
      (state !== 'waiting' && state !== 'completed')
    )
      corrupt();
  } else if (r.askSurfaceDigest !== undefined) corrupt();
  if (r.humanUrl !== undefined && !str(r.humanUrl, /^https?:\/\/[\x21-\x7e]{1,4096}$/)) corrupt();
  if (r.etag !== undefined && !str(r.etag, ETAG)) corrupt();
  if (
    state !== 'create_intent' &&
    state !== 'create_unknown' &&
    state !== 'blocked' &&
    !r.sessionId &&
    !r.askId
  )
    corrupt();
  if (r.answer !== undefined) {
    const a = obj(r.answer);
    if (
      !Number.isSafeInteger(a.revision) ||
      !str(a.eventId, EVENT_ID_PATTERN) ||
      !str(a.actionId, /^[a-z][a-z0-9_]{0,31}$/)
    )
      corrupt();
    obj(a.data);
  }
  if ((state === 'answered' || state === 'publish_pending' || state === 'complete_pending') && !r.answer)
    corrupt();
  if (r.pending !== undefined) {
    const p = obj(r.pending);
    // Saved replay identity is checked as primitive data before credential lookup or dispatch.
    for (const key of ['ifMatch', 'idempotencyKey', 'credentialGeneration', 'sessionId'] as const) {
      const d = Object.getOwnPropertyDescriptor(p, key);
      if (!d || !('value' in d) || typeof d.value !== 'string') corrupt();
    }
    if (
      (p.operation !== 'publish' && p.operation !== 'complete') ||
      !str(p.sessionId, SESSION_ID) ||
      p.sessionId !== r.sessionId ||
      !str(p.ifMatch, ETAG) ||
      !str(p.idempotencyKey, IDEMPOTENCY_KEY) ||
      !str(p.credentialGeneration, GENERATION) ||
      !Number.isSafeInteger(p.expectedRevision) ||
      !str(p.responseEventId, EVENT_ID_PATTERN)
    )
      corrupt();
    if (p.operation === 'publish') obj(p.body);
    // A complete carries no body, or one with only the agent's result.
    else if (p.body !== undefined) {
      const body = obj(p.body);
      if (Object.keys(body).length !== 1 || !('result' in body)) corrupt();
      obj(body.result);
    }
  }
  // A pending mutation is required while pending, kept as evidence when blocked, otherwise absent.
  if ((state === 'publish_pending' || state === 'complete_pending') && r.pending === undefined) corrupt();
  if (r.pending !== undefined && !['publish_pending', 'complete_pending', 'blocked'].includes(state))
    corrupt();
  if (state === 'publish_pending' && (r.pending as PendingMutation).operation !== 'publish') corrupt();
  if (state === 'complete_pending' && (r.pending as PendingMutation).operation !== 'complete') corrupt();
  // Detached plain-data copy; prototype-bearing or accessor values cannot survive.
  return JSON.parse(JSON.stringify(r)) as HandleRecord;
}

const TARGET_ID = /^tgt_[0-9A-HJKMNP-TV-Z]{26}$/;
const GRANT_ID = /^tgr_[0-9A-HJKMNP-TV-Z]{26}$/;
const INVOCATION_ID = /^inv_[0-9A-HJKMNP-TV-Z]{26}$/;
const GRANT_SECRET = /^sess_gr_[A-Za-z0-9_-]{43}$/;
const PARTICIPANT = /^sess_pc_[A-Za-z0-9_-]{43}$/;
const REQUEST_ID = /^[A-Za-z0-9_-]{22}$/;
const START_ORIGIN = /^https?:\/\/[\x21-\x7e]{1,300}$/;
const CODE = /^[A-Z_]{1,64}$/;
const REASON = /^[a-z_]{1,40}$/;
const iso = (value: unknown) => str(value) && value.length <= 40 && Number.isFinite(Date.parse(value));

/** A held start grant or a start, alone in its record, consistent with the record's state. */
function checkStartRecord(r: Record<string, unknown>, state: RecoveryState): void {
  // Nothing of an exchange rides with it.
  for (const key of ['sessionId', 'askId', 'askSurfaceDigest', 'humanUrl', 'etag', 'answer', 'pending'])
    if (r[key] !== undefined) corrupt();
  if (r.revision !== 1 || (r.processed as unknown[]).length !== 0 || r.blockedReason !== undefined) corrupt();
  if (r.start !== undefined && r.startGrant !== undefined) corrupt();
  if (r.startGrant !== undefined) {
    const g = obj(r.startGrant);
    if (
      !str(g.targetId, TARGET_ID) ||
      !str(g.grantId, GRANT_ID) ||
      !str(g.secret, GRANT_SECRET) ||
      !str(g.audience, START_ORIGIN) ||
      !Number.isSafeInteger(g.targetVersion) ||
      (g.targetVersion as number) < 1 ||
      !iso(g.expiresAt) ||
      !Array.isArray(g.open) ||
      g.open.length > MAX_OPEN_STARTS ||
      !g.open.every((h) => str(h, HANDLE_PATTERN)) ||
      new Set(g.open).size !== g.open.length ||
      // A held grant never takes a place: its record is kept as a settled one.
      state !== 'completed' ||
      r.requestDigest !== startGrantDigest(g.targetId)
    )
      corrupt();
    return;
  }
  const s = obj(r.start);
  if (
    !str(s.targetId, TARGET_ID) ||
    !str(s.grantId, GRANT_ID) ||
    !str(s.audience, START_ORIGIN) ||
    !iso(s.grantExpiresAt) ||
    !str(s.requestId, REQUEST_ID) ||
    typeof s.sendBegun !== 'boolean' ||
    typeof s.uncertain !== 'boolean' ||
    (s.uncertain && !s.sendBegun) ||
    !['intent', 'admitted', 'refused'].includes(s.status as string)
  )
    corrupt();
  const has = (key: string) => s[key] !== undefined;
  if (s.status === 'intent') {
    // Everything an identical resend needs, and nothing of a run.
    if (
      !str(s.grantSecret, GRANT_SECRET) ||
      has('refusal') ||
      has('invocationId') ||
      has('participantCredential') ||
      has('run')
    )
      corrupt();
    if (r.requestDigest !== startDigest(s.targetId as string, obj(s.input) as JsonObject)) corrupt();
  } else {
    // Settled: the grant and the input are no longer kept.
    if (has('grantSecret') || has('input')) corrupt();
    if (!str(r.requestDigest, /^[0-9a-f]{64}$/)) corrupt();
  }
  if (s.status === 'refused') {
    if (!str(s.refusal, CODE) || has('invocationId') || has('participantCredential') || has('run')) corrupt();
  }
  if (s.status === 'admitted') {
    if (!str(s.invocationId, INVOCATION_ID) || has('refusal')) corrupt();
    const run = obj(s.run);
    if (
      !(RUN_STATUSES as readonly unknown[]).includes(run.status) ||
      (run.reason !== null && !str(run.reason, REASON)) ||
      !Number.isSafeInteger(run.targetVersion) ||
      !iso(run.createdAt) ||
      !iso(run.expiresAt) ||
      (run.finishedAt !== null && !iso(run.finishedAt))
    )
      corrupt();
    if (run.result !== null) obj(run.result);
    // The credential is kept exactly while the run has not ended.
    const ended = FINAL_RUN_STATUSES.includes(run.status as string);
    if (ended ? has('participantCredential') : !str(s.participantCredential, PARTICIPANT)) corrupt();
  }
  if (state !== startState(s as unknown as PendingStart)) corrupt();
}

export async function syncDirectory(path: string): Promise<void> {
  if (process.platform === 'win32') return;
  const directory = await open(path, 'r');
  try {
    await directory.sync();
  } finally {
    await directory.close();
  }
}

/** write-temp + fsync + rename + directory fsync; the temp file never replaces on failure. */
export async function atomicWrite(path: string, directory: string, content: string): Promise<void> {
  const temporary = join(directory, `.${randomUUID()}.tmp`);
  try {
    await writeFile(temporary, content, { mode: 0o600, flag: 'wx', flush: true });
    await rename(temporary, path);
    await syncDirectory(directory);
  } finally {
    await rm(temporary, { force: true });
  }
}

export const MAX_ACTIVE_RECORDS = 100;

/**
 * The local handle store's admission step: one at a time per profile directory, across every store
 * view in this process (one server process per profile is the supported boundary). It is entered
 * from inside a handle's `withLock` and takes no other lock and makes no request, so it never waits
 * on a handle lock: no cycle.
 */
const admissions = new Map<string, Promise<void>>();
async function admitted<T>(directory: string, fn: () => Promise<T>): Promise<T> {
  const previous = admissions.get(directory) ?? Promise.resolve();
  let release!: () => void;
  const current = new Promise<void>((resolve) => (release = resolve));
  const chained = previous.then(() => current);
  admissions.set(directory, chained);
  await previous;
  try {
    return await fn();
  } finally {
    release();
    if (admissions.get(directory) === chained) admissions.delete(directory);
  }
}

/** A new opaque interaction handle (128 random bits) matching HANDLE_PATTERN. */
export function generateHandle(): string {
  return `sh_${randomBytes(16).toString('base64url')}`;
}

/** The fixed page size of a recent-work listing (sess_response's `recent`). */
export const RECENT_PAGE_SIZE = 10;

/** A recent-work listing's query: the first page, or the page after `before`. */
export interface RecentQuery {
  before?: RecentPosition;
}

/**
 * One listed item: identifying metadata only, never a link, answer, Session/Ask/target ID, raw
 * record, authority ID, ETag or credential. `state` and `linkExpired` are the record's as last
 * saved (cached: only the read of the selected item is current); `updatedAt` is when it was last
 * saved. Times are ISO 8601 UTC with up to microseconds.
 */
export interface RecentWork {
  handle: string;
  kind: 'exchange' | 'group_ask';
  createdAt: string;
  revision: number;
  state: string;
  linkExpired: boolean;
  updatedAt: string;
}

/**
 * A page of at most RECENT_PAGE_SIZE items, newest first (creation time, then handle, both
 * descending). `next` is null when nothing follows; it may be set on a page shorter than the page
 * size, when the store skipped records it examined.
 */
export interface RecentPage {
  items: RecentWork[];
  next: RecentPosition | null;
}

/**
 * A record's listed projection, or undefined for a record a listing never shows: a start or held
 * start grant (they carry secrets), a create that failed or whose outcome is unknown, a record
 * with neither a Session nor an Ask (a blocked create), or one whose times are not listing times.
 */
export function recentWorkOf(record: HandleRecord): RecentWork | undefined {
  if (record.start !== undefined || record.startGrant !== undefined) return undefined;
  if (record.state === 'create_intent' || record.state === 'create_unknown') return undefined;
  if ((record.sessionId === undefined) === (record.askId === undefined)) return undefined;
  if (recentTimeKey(record.createdAt) === undefined || recentTimeKey(record.updatedAt) === undefined)
    return undefined;
  return {
    handle: record.handle,
    kind: record.askId !== undefined ? 'group_ask' : 'exchange',
    createdAt: record.createdAt,
    revision: record.revision,
    state: record.state,
    linkExpired: record.state === 'blocked' && record.blockedReason === 'LINK_EXPIRED',
    updatedAt: record.updatedAt,
  };
}

/** Newest first: creation time, then handle, both descending. */
function recentOrder(a: RecentPosition, b: RecentPosition): number {
  const ka = recentTimeKey(a.createdAt)!;
  const kb = recentTimeKey(b.createdAt)!;
  if (ka !== kb) return ka < kb ? 1 : -1;
  return a.handle === b.handle ? 0 : a.handle < b.handle ? 1 : -1;
}

/**
 * One page of `items` (already filtered to one authority) after `query.before`: the shared paging
 * of the stores that hold their records in this process. Refuses a malformed position with
 * INVALID_ARGUMENTS before anything is read.
 */
export function recentPage(items: RecentWork[], query: RecentQuery = {}): RecentPage {
  const before = query.before;
  const sorted = [...items].sort(recentOrder);
  const after = before === undefined ? sorted : sorted.filter((item) => recentOrder(item, before) > 0);
  const page = after.slice(0, RECENT_PAGE_SIZE);
  const last = page[page.length - 1];
  return {
    items: page,
    next: after.length > RECENT_PAGE_SIZE && last ? { createdAt: last.createdAt, handle: last.handle } : null,
  };
}

/** The position check every listing makes first: INVALID_ARGUMENTS, nothing read. */
export function assertRecentQuery(query: RecentQuery | undefined): void {
  if (query?.before !== undefined && !isRecentPosition(query.before))
    throw new AdapterError('INVALID_ARGUMENTS', 'The listing position is not valid. Nothing was read.');
}

/**
 * The handle store the operations use, injected by a composition. One instance is a view bound to
 * one authority (`binding`): `load` returns only records of that authority (checked with
 * `assertBindingAccess`) and every returned record has passed `decodeRecord`. The operations check
 * each loaded record against `binding` again, so a store that is keyed only by handle still cannot
 * hand one principal's record to another. `withLock` must serialize read-modify-write sections for
 * one handle across every process that shares the store. Failures are AdapterErrors
 * (`HANDLE_NOT_FOUND`, `STATE_STORE_ERROR`, `STATE_STORE_FULL`, `BINDING_MISMATCH`).
 */
export interface HandleStore {
  readonly binding: Binding;
  /** A new handle; `generateHandle()` unless the store has its own allocation. */
  newHandle(): string;
  load(handle: string): Promise<HandleRecord>;
  /**
   * Saves a record. Saving a NEW record that is not completed is the bounded admission, atomic per
   * authority: the count of its unfinished records and the insertion are one step, so two saves of
   * two different new handles can never both take the last place. At `MAX_ACTIVE_RECORDS` it refuses
   * `STATE_STORE_FULL` and saves nothing; it never evicts. Updating an existing record needs no place.
   */
  save(record: HandleRecord): Promise<void>;
  /** Deletes a record only for a create that authoritatively did not happen. */
  discard(handle: string): Promise<void>;
  /**
   * An early refusal before any other work (a reserved place, a dispatch): advisory only. It can pass
   * for two creates at the last place; `save` is what admits.
   */
  assertCapacity(): Promise<void>;
  withLock<T>(handle: string, fn: () => Promise<T>): Promise<T>;
  /**
   * Optional (sess_response's `recent`): this authority's exchanges and group Asks, newest first,
   * RECENT_PAGE_SIZE at a time, as metadata only (recentWorkOf). Records of any other authority or
   * generation, starts and held start grants, failed or ambiguous creates and unreadable records
   * are skipped, never reported. It takes no lock, writes nothing and makes no request. A
   * malformed position is INVALID_ARGUMENTS; a store may refuse WORKSPACE_SUSPENDED. A store
   * without it cannot list (sess_response refuses NOT_CONFIGURED).
   */
  list?(query: RecentQuery): Promise<RecentPage>;
}

/**
 * The local stdio store: one owner-private profile directory, `<stateDir>/profiles/<profile>/`.
 * Each handle has its own record file. A single server process per profile is the supported
 * boundary; within the process, writes to one handle are serialized.
 */
export class ProfileHandleStore implements HandleStore {
  readonly binding: ProfileBinding;
  readonly #handles: string;
  #locks = new Map<string, Promise<unknown>>();

  private constructor(binding: ProfileBinding, handles: string) {
    this.binding = binding;
    this.#handles = handles;
  }

  static async open(
    stateDir: string,
    profile: string,
    origin: string,
    apiKey: string,
  ): Promise<ProfileHandleStore> {
    const root = join(stateDir, 'profiles', profile);
    const handles = join(root, 'handles');
    try {
      await mkdir(handles, { recursive: true, mode: 0o700 });
      const profilePath = join(root, 'profile.json');
      let salt: Buffer | undefined;
      try {
        const saved = JSON.parse(await readFile(profilePath, 'utf8')) as { schema?: unknown; salt?: unknown };
        if (saved.schema !== 1 || typeof saved.salt !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(saved.salt))
          corrupt();
        salt = Buffer.from(saved.salt, 'base64url');
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      }
      if (!salt) {
        const fresh = randomBytes(32);
        const content = JSON.stringify({ schema: 1, profile, salt: fresh.toString('base64url') });
        try {
          await writeFile(profilePath, content, { mode: 0o600, flag: 'wx', flush: true });
          await syncDirectory(root);
          salt = fresh;
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
          return ProfileHandleStore.open(stateDir, profile, origin, apiKey);
        }
      }
      const digest = createHmac('sha256', salt)
        .update(`${origin}\n${apiKey}`)
        .digest('base64url')
        .slice(0, 22);
      return new ProfileHandleStore({ profile, origin, credentialGeneration: `cg1_${digest}` }, handles);
    } catch (error) {
      if (error instanceof AdapterError) throw error;
      throw new AdapterError('STATE_STORE_ERROR', 'The local state directory could not be prepared.');
    }
  }

  newHandle(): string {
    return generateHandle();
  }

  #path(handle: string): string {
    if (!HANDLE_PATTERN.test(handle)) throw new AdapterError('HANDLE_NOT_FOUND', 'Unknown exchange handle.');
    return join(this.#handles, `${handle}.json`);
  }

  /** Loads a record owned by this profile. Records of another profile live elsewhere and are not found. */
  async load(handle: string): Promise<HandleRecord> {
    let text: string;
    try {
      text = await readFile(this.#path(handle), 'utf8');
    } catch (error) {
      if (error instanceof AdapterError) throw error;
      if ((error as NodeJS.ErrnoException).code === 'ENOENT')
        throw new AdapterError('HANDLE_NOT_FOUND', 'Unknown exchange handle for this Sess MCP profile.');
      throw new AdapterError('STATE_STORE_ERROR', 'The saved exchange could not be read.', true);
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      return corrupt();
    }
    const record = decodeRecord(parsed, handle);
    assertBindingAccess(record.binding, this.binding);
    return record;
  }

  async save(record: HandleRecord): Promise<void> {
    const snapshot = decodeRecord(JSON.parse(JSON.stringify(record)), record.handle);
    const content = JSON.stringify(snapshot);
    if (Buffer.byteLength(content) > MAX_RECORD_BYTES)
      throw new AdapterError('STATE_STORE_ERROR', 'The exchange record exceeds the local size limit.');
    const path = this.#path(record.handle);
    const write = async () => {
      try {
        await atomicWrite(path, this.#handles, content);
      } catch {
        throw new AdapterError('STATE_STORE_ERROR', 'The exchange state could not be saved durably.', true);
      }
    };
    if (snapshot.state === 'completed' || existsSync(path)) return write();
    // A new unfinished record: count and insert as one step per profile directory.
    await admitted(this.#handles, async () => {
      if (!existsSync(path)) await this.#refuseWhenFull(record.handle);
      await write();
    });
  }

  /** Deletes a record only for a create that authoritatively did not happen. */
  async discard(handle: string): Promise<void> {
    await rm(this.#path(handle), { force: true });
    await syncDirectory(this.#handles).catch(() => undefined);
  }

  /** The early, advisory refusal (`save` admits): refuse new work rather than evict a pending one. */
  async assertCapacity(): Promise<void> {
    return this.#refuseWhenFull();
  }

  /** Refuses STATE_STORE_FULL when the unfinished records (other than `except`) fill the bound. */
  async #refuseWhenFull(except?: string): Promise<void> {
    let names: string[];
    try {
      names = (await readdir(this.#handles)).filter(
        (n) => /^sh_[A-Za-z0-9_-]{22}\.json$/.test(n) && n !== `${except}.json`,
      );
    } catch {
      throw new AdapterError('STATE_STORE_ERROR', 'The local state directory could not be read.', true);
    }
    if (names.length < MAX_ACTIVE_RECORDS) return;
    let active = 0;
    for (const name of names) {
      try {
        const r = JSON.parse(await readFile(join(this.#handles, name), 'utf8')) as { state?: unknown };
        if (r.state !== 'completed') active++;
      } catch {
        active++;
      }
    }
    if (active >= MAX_ACTIVE_RECORDS)
      throw new AdapterError(
        'STATE_STORE_FULL',
        `At most ${MAX_ACTIVE_RECORDS} unfinished exchanges are kept per profile. A new one can start once one of them is completed or resolved.`,
      );
  }

  /**
   * This profile's exchanges and group Asks, newest first (HandleStore.list). It reads this
   * profile's own record files only: another profile's directory is never opened. A record of
   * another origin or key (a rotated key), a start or held grant, a failed or ambiguous create and
   * an unreadable or corrupt file are skipped without an error and left as they are. No lock, no
   * write, no request.
   */
  async list(query: RecentQuery = {}): Promise<RecentPage> {
    assertRecentQuery(query);
    let names: string[];
    try {
      names = (await readdir(this.#handles)).filter((n) => /^sh_[A-Za-z0-9_-]{22}\.json$/.test(n));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { items: [], next: null };
      throw new AdapterError('STATE_STORE_ERROR', 'The local state directory could not be read.', true);
    }
    const items: RecentWork[] = [];
    for (const name of names) {
      const handle = name.slice(0, -'.json'.length);
      try {
        const text = await readFile(join(this.#handles, name), 'utf8');
        if (Buffer.byteLength(text) > MAX_RECORD_BYTES) continue;
        const record = decodeRecord(JSON.parse(text), handle);
        if (!sameBinding(record.binding, this.binding)) continue;
        const item = recentWorkOf(record);
        if (item) items.push(item);
      } catch {
        // Unreadable, corrupt or of an unsupported format: not listed, left unchanged.
      }
    }
    return recentPage(items, query);
  }

  /** Serializes read-modify-write sections for one handle within this process. */
  async withLock<T>(handle: string, fn: () => Promise<T>): Promise<T> {
    const previous = this.#locks.get(handle) ?? Promise.resolve();
    let release!: () => void;
    const current = new Promise<void>((resolve) => (release = resolve));
    const chained = previous.then(() => current);
    this.#locks.set(handle, chained);
    await previous.catch(() => undefined);
    try {
      return await fn();
    } finally {
      release();
      if (this.#locks.get(handle) === chained) this.#locks.delete(handle);
    }
  }
}
