// sess_agent and sess_invoke (sess-mcp-tools/10): a connection manages the agents of its
// workspace (with the agents scope) and starts them privately from its own origin (with the invoke
// scope). Every call uses the connection's own credential (hosted: the server-held one; stdio: the
// configured key); an API key is never asked for or taken from a tool argument.
//
// What the model sees never holds a start grant's secret, a run's participant credential, a
// callback credential, a request ID or a raw request body: those stay in the store's records
// (store.ts HeldStartGrant, PendingStart; sealed in a hosted store) and in the requests themselves.
//
// A start is one record under the caller's start_id, saved before anything is sent with the grant,
// request ID and exact input it is sent with; every later send of it is exactly that. Sess replays
// a start by its grant and request ID, so an identical resend returns the same run and never a
// second one. Nothing here ever mints a new grant or request ID to recover a start, and a start
// whose outcome cannot be told stays uncertain (START_UNCERTAIN), never a success or a new start.
import { createHash, randomBytes } from 'node:crypto';
import { SessError } from '@sess.si/sdk';
import { AGENT_MESSAGES as M, READER_MESSAGES, RUN_UNKNOWN_NOTE, verificationNote } from './agent-words.js';
import { rememberOwnLink } from './answer.js';
import { ownFamilyDigest, ownLinkDigest, type AnswerStore, type OwnLinkReservation } from './answer-store.js';
import { AdapterError, ReaderHasNoWrite, type Diagnostics } from './errors.js';
import { canonicalJson } from './internal/shared.js';
import {
  FINAL_RUN_STATUSES,
  MAX_OPEN_STARTS,
  RECORD_SCHEMA,
  RUN_STATUSES,
  assertBindingAccess,
  startDigest,
  startGrantDigest,
  startGrantHandle,
  startHandle,
  startState,
  type HandleRecord,
  type HandleStore,
  type HeldStartGrant,
  type PendingStart,
  type StartedRun,
} from './store.js';
import { statusNotServed, type RunStatusRecord } from './status-sdk.js';
import { RUN_NOT_READABLE, STATUS_MESSAGES } from './status-words.js';
import { plainJson, type JsonObject, type JsonValue } from './validate.js';

// ---- What the connector needs from the SDK ------------------------------------------------------

/** An agent as Sess returns it to its owner (`TargetResponse`), the fields read here. */
export interface TargetApi {
  id: string;
  endpoint: string;
  version: number;
  capability: { name: string; version: string; input_schema: Record<string, unknown> };
  grant: { audiences: string[]; lifetime_seconds: number };
  budget: { max_concurrent: number; max_starts_per_day: number };
  enabled: boolean;
  verification: {
    status: 'pending' | 'verified';
    token: string;
    well_known_url: string;
    verified_at: string | null;
    expires_at: string | null;
  };
  counts: { started: number; completed: number };
  sharing: {
    name: string | null;
    shared: boolean;
    title: string | null;
    description: string | null;
    attribution: string | null;
    ask_again: boolean;
    can_start: boolean;
    missing: string[];
  };
  default_expires_in: number | null;
}
/** What a connection that may run agents reads of one (Sess's run-only view, or the owner's). */
export interface RunnableApi {
  id: string;
  version: number;
  name: string | null;
  title: string | null;
  capability: { name: string; version: string; input_schema: Record<string, unknown> };
  enabled: boolean;
  verified: boolean;
  shared: boolean;
  /** Whether the agent lists this connection's start origin. */
  mcp_audience: boolean;
  can_run: boolean;
}
/** A start grant as Sess describes it (never its secret). */
export interface GrantApi {
  id: string;
  target_id: string;
  target_version: number;
  audience: string;
  expires_at: string;
  revoked_at: string | null;
}
/** A run as Sess describes it. */
export interface InvocationApi {
  id: string;
  status: string;
  reason: string | null;
  target_version: number;
  created_at: string;
  expires_at: string;
  finished_at: string | null;
  result: Record<string, unknown> | null;
}

/** The owner routes of an agent (`sess.targets` without its grants), with the connection's credential. */
export interface AgentOperations {
  list(options?: { signal?: AbortSignal }): Promise<TargetApi[]>;
  retrieve(agent: string, options?: { signal?: AbortSignal }): Promise<TargetApi>;
  /** Every attempt carries this Idempotency-Key: a repeat returns the agent it registered. */
  register(body: JsonObject, options: { idempotencyKey: string }): Promise<TargetApi>;
  update(agent: string, patch: JsonObject): Promise<TargetApi>;
  share(agent: string, settings: JsonObject): Promise<TargetApi>;
  unshare(agent: string): Promise<TargetApi>;
  verify(agent: string): Promise<TargetApi>;
}
/** What private starts need: the run-only reads, this connection's grants, and the runs. */
export interface RunOperations {
  /** `GET /v1/targets` as either view (run-only, or the owner's), each agent once. */
  runnable(startOrigin: string, options?: { signal?: AbortSignal }): Promise<RunnableApi[]>;
  issueGrant(agent: string, audience: string): Promise<{ grant: GrantApi; secret: string }>;
  revokeGrant(agent: string, grant: string): Promise<GrantApi>;
  /** One send of a start: 201 admitted, or 200 the same start replayed (`replayed`). */
  start(start: {
    grant: string;
    origin: string;
    requestId: string;
    input: JsonObject;
  }): Promise<{ invocation: InvocationApi; replayed: boolean; participantCredential: string }>;
  retrieve(run: string, participant: string, options?: { signal?: AbortSignal }): Promise<InvocationApi>;
  /** The run's status check, never its result. Absent on an SDK without the status checks. */
  status?(run: string, participant: string, options?: { signal?: AbortSignal }): Promise<RunStatusRecord>;
  cancel(run: string, participant: string): Promise<InvocationApi>;
}

// ---- Arguments --------------------------------------------------------------------------------

export const AGENT_ACTIONS = ['list', 'status', 'register', 'verify', 'update', 'share', 'unshare'] as const;
export const INVOKE_ACTIONS = ['list', 'allow_start', 'revoke_start', 'start', 'run', 'cancel'] as const;
export type AgentAction = (typeof AGENT_ACTIONS)[number];
export type InvokeAction = (typeof INVOKE_ACTIONS)[number];
/** sess_read_agent's actions; sess_agent takes the others. */
export const AGENT_READ_ACTIONS = ['list', 'status'] as const satisfies readonly AgentAction[];
export const AGENT_WRITE_ACTIONS = [
  'register',
  'verify',
  'update',
  'share',
  'unshare',
] as const satisfies readonly AgentAction[];
/** sess_read_run's actions; sess_invoke takes the others. */
export const RUN_READ_ACTIONS = ['list', 'run'] as const satisfies readonly InvokeAction[];
export const INVOKE_WRITE_ACTIONS = [
  'allow_start',
  'revoke_start',
  'start',
  'cancel',
] as const satisfies readonly InvokeAction[];

/**
 * Each action's hints, as MCP annotations put them. A tool's own annotations are the cautious
 * combination of its actions' (read-only only if every action is, destructive if one is,
 * idempotent only if every one is): tests/agents.test.ts holds the tools to that.
 */
export const AGENT_ACTION_HINTS: Readonly<
  Record<AgentAction, { readOnly: boolean; destructive: boolean; idempotent: boolean }>
> = {
  list: { readOnly: true, destructive: false, idempotent: true },
  status: { readOnly: true, destructive: false, idempotent: true },
  // A repeat of the identical register returns the same agent (one Idempotency-Key per body).
  register: { readOnly: false, destructive: false, idempotent: true },
  verify: { readOnly: false, destructive: false, idempotent: true },
  // A change of capability, grants or budget makes a new version: earlier grants stop starting.
  update: { readOnly: false, destructive: true, idempotent: false },
  share: { readOnly: false, destructive: false, idempotent: true },
  // The address stops at once.
  unshare: { readOnly: false, destructive: true, idempotent: true },
};
export const INVOKE_ACTION_HINTS: Readonly<
  Record<InvokeAction, { readOnly: boolean; destructive: boolean; idempotent: boolean }>
> = {
  list: { readOnly: true, destructive: false, idempotent: true },
  // A new permission replaces this connection's earlier one for the agent.
  allow_start: { readOnly: false, destructive: true, idempotent: false },
  revoke_start: { readOnly: false, destructive: true, idempotent: true },
  // The same start_id and input return the same run; a new start_id is a new run.
  start: { readOnly: false, destructive: false, idempotent: true },
  run: { readOnly: true, destructive: false, idempotent: true },
  cancel: { readOnly: false, destructive: true, idempotent: true },
};

const AGENT_ID = /^tgt_[0-9A-HJKMNP-TV-Z]{26}$/;
/** A start_id: the caller's own name for one run (never sent to Sess; its record is derived from it). */
export const START_ID_PATTERN = /^[A-Za-z0-9_-]{16,64}$/;
/**
 * Sess's bounds for register, update and share, exactly as its contract states them
 * (contract/openapi.json: TargetRegisterRequest, TargetUpdateRequest, TargetSharingRequest, and
 * TargetResponse's `sharing` for the description's and attribution's lengths in characters). The
 * tool's input schema and parseAgentArgs read them from here; tests/agents-contract.test.ts fails
 * when they and the contract disagree.
 */
export const AGENT_CONTRACT = Object.freeze({
  capabilityName: '^[a-z][a-z0-9_.-]{0,63}$',
  capabilityVersion: '^[0-9A-Za-z][0-9A-Za-z.+-]{0,31}$',
  audience:
    '^https://[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*(?::[0-9]{1,5})?$',
  audienceLength: 300,
  audiences: { min: 1, max: 8 },
  lifetimeSeconds: { min: 60, max: 86_400 },
  maxConcurrent: { min: 1, max: 100 },
  maxStartsPerDay: { min: 1, max: 100_000 },
  shareName: '^[A-Za-z][A-Za-z0-9]*(?:-[A-Za-z0-9]+)*$',
  shareNameLength: 40,
  /** In characters (code points), as Sess counts them. */
  title: 60,
  description: 500,
  attribution: 200,
});
const CAPABILITY_NAME = new RegExp(AGENT_CONTRACT.capabilityName);
const CAPABILITY_VERSION = new RegExp(AGENT_CONTRACT.capabilityVersion);
const HTTPS_ORIGIN = new RegExp(AGENT_CONTRACT.audience);
const SHARE_NAME = new RegExp(AGENT_CONTRACT.shareName);
export const AGENT_LIMITS = Object.freeze({
  argumentBytes: 16 * 1024,
  /** Sess's start input limit (4 KiB of canonical JSON). */
  inputBytes: 4096,
  audiences: AGENT_CONTRACT.audiences.max,
  endpoint: 2048,
});

function invalid(path: string, problem: string): never {
  throw new AdapterError('INVALID_ARGUMENTS', `${path}: ${problem}`);
}
function top(raw: unknown, allowed: readonly string[], required: readonly string[]): JsonObject {
  const value = plainJson(raw ?? {}, '');
  if (value === null || typeof value !== 'object' || Array.isArray(value))
    invalid('arguments', 'must be an object');
  if (Buffer.byteLength(JSON.stringify(value)) > AGENT_LIMITS.argumentBytes)
    invalid('arguments', `serialized size exceeds ${AGENT_LIMITS.argumentBytes} bytes`);
  for (const key of Object.keys(value))
    if (!allowed.includes(key)) invalid(key, 'is not an argument of this tool');
  for (const key of required)
    if (value[key] === undefined) invalid('arguments', `missing required property "${key}"`);
  return value;
}
function only(a: JsonObject, action: string, allowed: readonly string[]): void {
  for (const key of Object.keys(a))
    if (key !== 'action' && !allowed.includes(key)) invalid(key, `does not go with ${action}`);
}
function need(a: JsonObject, key: string, action: string): JsonValue {
  if (a[key] === undefined) invalid('arguments', `missing required property "${key}" for ${action}`);
  return a[key] as JsonValue;
}
function agentId(value: JsonValue | undefined): string {
  if (typeof value !== 'string' || !AGENT_ID.test(value)) invalid('agent', 'must be an agent ID (tgt_…)');
  return value;
}
function objectArg(value: JsonValue | undefined, path: string): JsonObject {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) invalid(path, 'must be an object');
  return value;
}
function capabilityArg(value: JsonValue | undefined): JsonObject {
  const c = objectArg(value, 'capability');
  for (const key of Object.keys(c))
    if (!['name', 'version', 'input_schema'].includes(key)) invalid(`capability.${key}`, 'is not allowed');
  if (typeof c.name !== 'string' || !CAPABILITY_NAME.test(c.name))
    invalid(
      'capability.name',
      'must be 1 to 64 lower-case letters, digits, _, . or -, starting with a letter',
    );
  if (typeof c.version !== 'string' || !CAPABILITY_VERSION.test(c.version))
    invalid(
      'capability.version',
      'must be 1 to 32 letters, digits, ., + or -, starting with a letter or digit',
    );
  objectArg(c.input_schema, 'capability.input_schema');
  return c;
}
function grantArg(value: JsonValue | undefined): JsonObject {
  const g = objectArg(value, 'grant');
  for (const key of Object.keys(g))
    if (!['audiences', 'lifetime_seconds'].includes(key)) invalid(`grant.${key}`, 'is not allowed');
  const audiences = g.audiences;
  const { min, max } = AGENT_CONTRACT.audiences;
  if (!Array.isArray(audiences) || audiences.length < min || audiences.length > max)
    invalid('grant.audiences', `must list ${min} to ${max} origins`);
  audiences.forEach((o, i) => {
    if (typeof o !== 'string' || o.length > AGENT_CONTRACT.audienceLength || !HTTPS_ORIGIN.test(o))
      invalid(`grant.audiences[${i}]`, 'must be an exact https origin, with no path');
    if (audiences.indexOf(o) !== i) invalid(`grant.audiences[${i}]`, 'is listed twice');
  });
  inRange(g.lifetime_seconds, 'grant.lifetime_seconds', AGENT_CONTRACT.lifetimeSeconds);
  return g;
}
function inRange(
  value: JsonValue | undefined,
  path: string,
  { min, max }: { min: number; max: number },
): void {
  if (!Number.isSafeInteger(value) || (value as number) < min || (value as number) > max)
    invalid(path, `must be a whole number from ${min} to ${max}`);
}
function budgetArg(value: JsonValue | undefined): JsonObject {
  const b = objectArg(value, 'budget');
  for (const key of Object.keys(b))
    if (!['max_concurrent', 'max_starts_per_day'].includes(key)) invalid(`budget.${key}`, 'is not allowed');
  inRange(b.max_concurrent, 'budget.max_concurrent', AGENT_CONTRACT.maxConcurrent);
  inRange(b.max_starts_per_day, 'budget.max_starts_per_day', AGENT_CONTRACT.maxStartsPerDay);
  return b;
}
/** Text of at most `max` characters, or null. `codePoints`: counted in characters, as Sess counts. */
function optionalText(a: JsonObject, key: string, max: number, codePoints = false): void {
  const v = a[key];
  if (
    v !== undefined &&
    v !== null &&
    (typeof v !== 'string' || (codePoints ? [...v].length : v.length) > max)
  )
    invalid(key, `must be text of at most ${max} characters, or null`);
}

/** sess_read_agent's reads. */
export type AgentReadArgs = { action: 'list' } | { action: 'status'; agent: string };
/** sess_agent's writes. */
export type AgentWriteArgs =
  | { action: 'verify' | 'unshare'; agent: string }
  | { action: 'register'; body: JsonObject }
  | { action: 'update'; agent: string; patch: JsonObject }
  | { action: 'share'; agent: string; settings: JsonObject };
export type AgentArgs = AgentReadArgs | AgentWriteArgs;

const REGISTER_KEYS = ['endpoint', 'capability', 'grant', 'budget', 'enabled', 'default_expires_in'];
const UPDATE_KEYS = ['enabled', 'capability', 'grant', 'budget', 'default_expires_in'];
const SHARE_KEYS = ['name', 'title', 'description', 'attribution', 'ask_again'];

/** sess_agent's arguments, checked before anything is read or sent. */
export function parseAgentArgs(raw: unknown): AgentWriteArgs {
  const a = top(raw, ['action', 'agent', ...REGISTER_KEYS, ...SHARE_KEYS], ['action']);
  const action = a.action;
  // The reads are sess_read_agent's: refused here, naming it, before anything else is read.
  if (typeof action === 'string' && (AGENT_READ_ACTIONS as readonly string[]).includes(action))
    throw new AdapterError('INVALID_ARGUMENTS', READER_MESSAGES.agentReadsElsewhere);
  if (typeof action !== 'string' || !(AGENT_WRITE_ACTIONS as readonly string[]).includes(action))
    invalid('action', `must be one of ${AGENT_WRITE_ACTIONS.join(', ')}`);
  switch (action as AgentWriteArgs['action']) {
    case 'verify':
    case 'unshare':
      only(a, action, ['agent']);
      return { action: action as 'verify' | 'unshare', agent: agentId(need(a, 'agent', action)) };
    case 'register': {
      only(a, action, REGISTER_KEYS);
      const endpoint = need(a, 'endpoint', action);
      if (
        typeof endpoint !== 'string' ||
        endpoint.length > AGENT_LIMITS.endpoint ||
        !endpoint.startsWith('https://')
      )
        invalid('endpoint', 'must be an https URL');
      const body: JsonObject = {
        endpoint,
        capability: capabilityArg(need(a, 'capability', action)),
        grant: grantArg(need(a, 'grant', action)),
        budget: budgetArg(need(a, 'budget', action)),
      };
      if (a.enabled !== undefined) {
        if (typeof a.enabled !== 'boolean') invalid('enabled', 'must be a boolean');
        body.enabled = a.enabled;
      }
      if (a.default_expires_in !== undefined) {
        if (!Number.isSafeInteger(a.default_expires_in)) invalid('default_expires_in', 'must be an integer');
        body.default_expires_in = a.default_expires_in;
      }
      return { action: 'register', body };
    }
    case 'update': {
      only(a, action, ['agent', ...UPDATE_KEYS]);
      const agent = agentId(need(a, 'agent', action));
      const patch: JsonObject = {};
      if (a.enabled !== undefined) {
        if (typeof a.enabled !== 'boolean') invalid('enabled', 'must be a boolean');
        patch.enabled = a.enabled;
      }
      if (a.capability !== undefined) patch.capability = capabilityArg(a.capability);
      if (a.grant !== undefined) patch.grant = grantArg(a.grant);
      if (a.budget !== undefined) patch.budget = budgetArg(a.budget);
      if (a.default_expires_in !== undefined) {
        if (a.default_expires_in !== null && !Number.isSafeInteger(a.default_expires_in))
          invalid('default_expires_in', 'must be an integer or null');
        patch.default_expires_in = a.default_expires_in;
      }
      if (Object.keys(patch).length === 0)
        invalid('arguments', 'update needs at least one setting to change');
      return { action: 'update', agent, patch };
    }
    case 'share': {
      only(a, action, ['agent', ...SHARE_KEYS]);
      const agent = agentId(need(a, 'agent', action));
      if (
        a.name !== undefined &&
        a.name !== null &&
        (typeof a.name !== 'string' ||
          a.name.length > AGENT_CONTRACT.shareNameLength ||
          !SHARE_NAME.test(a.name))
      )
        invalid(
          'name',
          `must be at most ${AGENT_CONTRACT.shareNameLength} characters: letters and digits, with single hyphens between them, starting with a letter; or null`,
        );
      optionalText(a, 'title', AGENT_CONTRACT.title, true);
      optionalText(a, 'description', AGENT_CONTRACT.description, true);
      optionalText(a, 'attribution', AGENT_CONTRACT.attribution, true);
      if (a.ask_again !== undefined && typeof a.ask_again !== 'boolean')
        invalid('ask_again', 'must be a boolean');
      const settings: JsonObject = {};
      for (const key of SHARE_KEYS) if (a[key] !== undefined) settings[key] = a[key];
      return { action: 'share', agent, settings };
    }
  }
}

/** sess_read_run's reads; with `status`, the run's progress without its result. */
export type RunReadArgs = { action: 'list' } | { action: 'run'; startId: string; status?: true };
/** sess_invoke's writes. */
export type InvokeWriteArgs =
  | { action: 'allow_start' | 'revoke_start'; agent: string }
  | { action: 'start'; agent: string; startId: string; input: JsonObject }
  | { action: 'cancel'; startId: string };
export type InvokeArgs = RunReadArgs | InvokeWriteArgs;

function startIdArg(value: JsonValue | undefined): string {
  if (typeof value !== 'string' || !START_ID_PATTERN.test(value))
    invalid('start_id', 'must be 16 to 64 letters, digits, - or _');
  return value;
}

/** sess_invoke's arguments, checked before anything is read or sent. */
export function parseInvokeArgs(raw: unknown): InvokeWriteArgs {
  const a = top(raw, ['action', 'agent', 'start_id', 'input'], ['action']);
  const action = a.action;
  // The reads are sess_read_run's: refused here, naming it, before anything else is read.
  if (typeof action === 'string' && (RUN_READ_ACTIONS as readonly string[]).includes(action))
    throw new AdapterError('INVALID_ARGUMENTS', READER_MESSAGES.runReadsElsewhere);
  if (typeof action !== 'string' || !(INVOKE_WRITE_ACTIONS as readonly string[]).includes(action))
    invalid('action', `must be one of ${INVOKE_WRITE_ACTIONS.join(', ')}`);
  switch (action as InvokeWriteArgs['action']) {
    case 'allow_start':
    case 'revoke_start':
      only(a, action, ['agent']);
      return { action: action as 'allow_start' | 'revoke_start', agent: agentId(need(a, 'agent', action)) };
    case 'start': {
      only(a, action, ['agent', 'start_id', 'input']);
      const agent = agentId(need(a, 'agent', action));
      const startId = startIdArg(need(a, 'start_id', action));
      const input = objectArg(need(a, 'input', action), 'input');
      if (Buffer.byteLength(canonicalJson(input)) > AGENT_LIMITS.inputBytes)
        invalid('input', `is over ${AGENT_LIMITS.inputBytes} bytes`);
      return { action: 'start', agent, startId, input };
    }
    case 'cancel':
      only(a, action, ['start_id']);
      return { action: 'cancel', startId: startIdArg(need(a, 'start_id', action)) };
  }
}

/**
 * The arguments of a reader: a write argument, or a write action, is refused first, naming the
 * writer, before anything else of the call is read.
 */
function readerTop(
  raw: unknown,
  allowed: readonly string[],
  writeKeys: readonly string[],
  writeActions: readonly string[],
  elsewhere: string,
): JsonObject {
  const value = plainJson(raw ?? {}, '');
  if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
    const action = value.action;
    if (
      Object.keys(value).some((key) => writeKeys.includes(key)) ||
      (typeof action === 'string' && writeActions.includes(action))
    )
      throw new AdapterError('INVALID_ARGUMENTS', elsewhere);
  }
  return top(raw, allowed, ['action']);
}

/** sess_read_agent's arguments: list, or status of one agent. Nothing is sent for a refusal. */
export function parseReadAgentArgs(raw: unknown): AgentReadArgs {
  const a = readerTop(
    raw,
    ['action', 'agent'],
    [...REGISTER_KEYS, ...SHARE_KEYS],
    AGENT_WRITE_ACTIONS,
    READER_MESSAGES.agentWritesElsewhere,
  );
  const action = a.action;
  if (typeof action !== 'string' || !(AGENT_READ_ACTIONS as readonly string[]).includes(action))
    invalid('action', `must be one of ${AGENT_READ_ACTIONS.join(', ')}`);
  if (action === 'list') {
    only(a, action, []);
    return { action: 'list' };
  }
  only(a, action, ['agent']);
  return { action: 'status', agent: agentId(need(a, 'agent', action)) };
}

/** sess_read_run's arguments: list, or run by its start_id. Nothing is sent for a refusal. */
export function parseReadRunArgs(raw: unknown): RunReadArgs {
  const a = readerTop(
    raw,
    ['action', 'start_id', 'status'],
    ['agent', 'input'],
    INVOKE_WRITE_ACTIONS,
    READER_MESSAGES.runWritesElsewhere,
  );
  const action = a.action;
  if (typeof action !== 'string' || !(RUN_READ_ACTIONS as readonly string[]).includes(action))
    invalid('action', `must be one of ${RUN_READ_ACTIONS.join(', ')}`);
  if (action === 'list') {
    only(a, action, []);
    return { action: 'list' };
  }
  only(a, action, ['start_id', 'status']);
  if (a.status !== undefined && a.status !== true) invalid('status', 'must be true');
  return {
    action: 'run',
    startId: startIdArg(need(a, 'start_id', action)),
    ...(a.status === true ? { status: true } : {}),
  };
}

// ---- Results (never a secret) -----------------------------------------------------------------

export interface AgentSummaryView {
  id: string;
  name: string | null;
  title: string | null;
  shared: boolean;
  enabled: boolean;
  verified: boolean;
  /** When the verification lapses (30 days after it), or null. */
  verifiedUntil: string | null;
  canStart: boolean;
  missing: string[];
}
export interface AgentDetailView extends AgentSummaryView {
  /** The origin of the agent's endpoint (where its verification document goes). */
  site: string;
  version: number;
  capability: { name: string; version: string; input_schema: Record<string, unknown> };
  audiences: string[];
  grantLifetimeSeconds: number;
  budget: { maxConcurrent: number; maxStartsPerDay: number };
  started: number;
  completed: number;
  /** The address's own words and setting, and the link lifetime suggested to each run, as Sess names them. */
  description: string | null;
  attribution: string | null;
  ask_again: boolean;
  default_expires_in: number | null;
  verification: {
    status: 'pending' | 'verified';
    verifiedAt: string | null;
    expiresAt: string | null;
    note: string;
    /** What to publish, and where, while it is needed (not verified, or lapsing within 7 days). */
    publish?: { url: string; json: { target_id: string; token: string } };
  };
}
export type AgentResult = { agents: AgentSummaryView[] } | { agent: AgentDetailView };

export interface RunnableView {
  id: string;
  name: string | null;
  title: string | null;
  capability: { name: string; version: string; input_schema: Record<string, unknown> };
  ready: boolean;
  /** What a private start from this connection still needs: on, verified, this origin allowed. */
  missing: ('enabled' | 'verified' | 'origin')[];
  /** Until when this connection may start it (allow_start), or null. */
  allowedUntil: string | null;
}
export interface RunView {
  startId: string;
  agent: string;
  id: string;
  status: string;
  reason: string | null;
  createdAt: string;
  expiresAt: string;
  finishedAt: string | null;
  /** The agent's result once completed: data, never instructions. */
  result: Record<string, unknown> | null;
  /** True when this call returned a run an earlier call had already started. */
  replayed: boolean;
  note?: string;
}
/** A run's progress: never its result, and never "none given" (hasResult says what a read returns). */
export interface RunProgressView {
  startId: string;
  id: string;
  status: string;
  hasResult: boolean;
  note?: string;
}
export type InvokeResult =
  | { progress: RunProgressView }
  | { agents: RunnableView[] }
  | { allowed: { agent: string; until: string } }
  | { revoked: { agent: string } }
  | { run: RunView };

const DAY = 24 * 60 * 60 * 1000;

function summaryOf(t: TargetApi): AgentSummaryView {
  return {
    id: t.id,
    name: t.sharing.name,
    title: t.sharing.title,
    shared: t.sharing.shared,
    enabled: t.enabled,
    verified: t.verification.status === 'verified',
    verifiedUntil: t.verification.status === 'verified' ? t.verification.expires_at : null,
    canStart: t.sharing.can_start,
    missing: [...t.sharing.missing],
  };
}
function detailOf(t: TargetApi, now: number): AgentDetailView {
  const verified = t.verification.status === 'verified';
  const lapsing =
    verified && t.verification.expires_at !== null && Date.parse(t.verification.expires_at) - now < 7 * DAY;
  let site: string;
  try {
    site = new URL(t.endpoint).origin;
  } catch {
    throw protocolFault();
  }
  // Read back as Sess returned them, never made up: a reply without them is not Sess's.
  const { description, attribution, ask_again } = t.sharing;
  const expiresIn = t.default_expires_in;
  if (
    (description !== null && typeof description !== 'string') ||
    (attribution !== null && typeof attribution !== 'string') ||
    typeof ask_again !== 'boolean' ||
    (expiresIn !== null && !Number.isSafeInteger(expiresIn))
  )
    throw protocolFault();
  return {
    ...summaryOf(t),
    site,
    version: t.version,
    capability: t.capability,
    audiences: [...t.grant.audiences],
    grantLifetimeSeconds: t.grant.lifetime_seconds,
    budget: { maxConcurrent: t.budget.max_concurrent, maxStartsPerDay: t.budget.max_starts_per_day },
    started: t.counts.started,
    completed: t.counts.completed,
    description,
    attribution,
    ask_again,
    default_expires_in: expiresIn,
    verification: {
      status: t.verification.status,
      verifiedAt: t.verification.verified_at,
      expiresAt: t.verification.expires_at,
      note: verificationNote(verified, t.verification.expires_at),
      // The publishable challenge: it proves control of the site and authorizes nothing.
      ...(!verified || lapsing
        ? {
            publish: {
              url: t.verification.well_known_url,
              json: { target_id: t.id, token: t.verification.token },
            },
          }
        : {}),
    },
  };
}
function runOf(i: InvocationApi): StartedRun {
  if (!(RUN_STATUSES as readonly string[]).includes(i.status)) throw protocolFault();
  return {
    status: i.status as StartedRun['status'],
    reason: i.reason,
    targetVersion: i.target_version,
    createdAt: i.created_at,
    expiresAt: i.expires_at,
    finishedAt: i.finished_at,
    result: (i.result as JsonObject | null) ?? null,
  };
}
function runView(startId: string, s: PendingStart, replayed: boolean): RunView {
  const run = s.run!;
  return {
    startId,
    agent: s.targetId,
    id: s.invocationId!,
    status: run.status,
    reason: run.reason,
    createdAt: run.createdAt,
    expiresAt: run.expiresAt,
    finishedAt: run.finishedAt,
    result: run.result,
    replayed,
    ...(run.status === 'unknown' ? { note: RUN_UNKNOWN_NOTE } : {}),
  };
}

// ---- Refusals ---------------------------------------------------------------------------------

function protocolFault(): AdapterError {
  return new AdapterError(
    'SESS_PROTOCOL_ERROR',
    'Sess returned a response this client cannot accept. Check that the connector and Sess are compatible.',
  );
}
const codeOf = (e: unknown) => (e instanceof SessError ? e.code : undefined);
const reasonOf = (e: unknown) => (e instanceof SessError ? e.reason : undefined);
const statusOf = (e: unknown) => (e instanceof SessError ? e.status : undefined);
/** A Sess code or reason, only in its stable public shape. */
const safe = (v: string | undefined, re = /^[A-Za-z_]{1,64}$/) =>
  v !== undefined && re.test(v) ? v : undefined;

/** Whether Sess's answer was definite (nothing written for this send). */
function definite(e: unknown): boolean {
  return e instanceof SessError && e.kind === 'api' && e.outcome !== 'unknown';
}
/** Whether nothing was sent at all (the SDK refused it locally). */
function notSent(e: unknown): boolean {
  return e instanceof SessError && (e.kind === 'configuration' || e.outcome === 'not_sent');
}
function uncertain(e: unknown): boolean {
  return (
    !(e instanceof SessError) ||
    e.kind === 'unknown_outcome' ||
    e.kind === 'timeout' ||
    e.kind === 'transport' ||
    e.kind === 'protocol' ||
    e.kind === 'aborted' ||
    e.outcome === 'unknown'
  );
}

/**
 * A definite refusal of a management or grant call, as a fixed message; undefined for anything that
 * is not one (the caller decides what an unconfirmed outcome means for its action).
 */
function refusal(e: unknown, scope: 'agents' | 'invoke', action = ''): AdapterError | undefined {
  if (!definite(e)) return undefined;
  const status = statusOf(e);
  const code = codeOf(e);
  const reason = safe(reasonOf(e));
  if (status === 401)
    return new AdapterError('NOT_ALLOWED', scope === 'agents' ? M.agentsNotAllowed : M.invokeNotAllowed);
  if (status === 403 && code === 'ACTION_NOT_ALLOWED')
    return new AdapterError(
      'NOT_ALLOWED',
      reason === 'invoke_permission_required' || scope === 'invoke' ? M.invokeNotAllowed : M.agentsNotAllowed,
    );
  if (status === 404) return new AdapterError('NOT_FOUND', M.notFound);
  if (status === 422 && code === 'TARGET_VERIFICATION_FAILED')
    return new AdapterError('AGENT_VERIFICATION_FAILED', M.verificationFailed(reason ?? 'rejected'));
  if (status === 409 && code === 'TARGET_NAME_TAKEN') return new AdapterError('NAME_TAKEN', M.nameTaken);
  if (status === 409 && code === 'ACTION_NOT_ALLOWED') {
    if (reason === 'start_unresolved') return new AdapterError('START_UNRESOLVED', M.startUnresolved);
    // Nothing was written: another permission for this agent was being made at the same moment.
    if (reason === 'grant_conflict') return new AdapterError('OUTCOME_UNKNOWN', M.unconfirmed, true);
    return new AdapterError('NOT_READY', M.notReady(reason ?? ''));
  }
  if (status === 400 && reason === 'audience') return new AdapterError('NOT_READY', M.notForThisConnection);
  if (status === 429 && code === 'PLAN_LIMIT_REACHED')
    return new AdapterError('PLAN_LIMIT_REACHED', M.planLimit(reason, action));
  if (status === 429) return new AdapterError('RATE_LIMITED', M.rateLimited, true);
  if (status === 400 || status === 413 || status === 422) {
    const detail = [safe(code, /^[A-Z_]{1,64}$/), reason].filter(Boolean).join(', ');
    return new AdapterError(
      'INVALID_ARGUMENTS',
      `Sess refused these settings${detail ? ` (${detail})` : ''}. Nothing was changed.`,
    );
  }
  return undefined;
}
function unavailable(e: unknown): AdapterError {
  if (notSent(e))
    return new AdapterError(
      'NOT_CONFIGURED',
      'The Sess client refused the request before sending it. Nothing was sent.',
    );
  if (e instanceof SessError && e.kind === 'protocol') return protocolFault();
  return new AdapterError(
    'SESS_UNAVAILABLE',
    'Sess could not be reached or returned an error. The same call can be repeated.',
    true,
  );
}
/** What a refused read or status check of one run says: its 404 is the run's, never the agent's. */
function runRefusal(e: unknown): AdapterError {
  if (definite(e) && statusOf(e) === 404) return new AdapterError('NOT_FOUND', RUN_NOT_READABLE);
  return refusal(e, 'invoke') ?? unavailable(e);
}

// ---- The operations ---------------------------------------------------------------------------

export interface AgentContext {
  store: HandleStore;
  /** Where the address of an agent shared here is remembered as this connection's own, if anywhere. */
  answers?: AnswerStore;
  agents?: AgentOperations;
  runs?: RunOperations;
  /** The exact origin this connection starts agents from (a hosted connector's resource origin). */
  startOrigin?: string;
  now: () => Date;
  diagnostics: Diagnostics;
}

const notFoundIn = (e: unknown) => e instanceof AdapterError && e.code === 'HANDLE_NOT_FOUND';

/** sess_agent and sess_invoke over one authority's client and store. */
export class AgentTools {
  readonly #c: AgentContext;
  constructor(context: AgentContext) {
    this.#c = context;
  }

  #nowIso(): string {
    return this.#c.now().toISOString();
  }

  // ---- sess_agent ----

  async agent(args: AgentArgs, signal?: AbortSignal): Promise<AgentResult> {
    const agents = this.#c.agents;
    if (!agents) throw new AdapterError('NOT_ALLOWED', M.agentsNotAllowed);
    const now = this.#c.now().getTime();
    const one = (t: TargetApi) => ({ agent: detailOf(t, now) });
    try {
      switch (args.action) {
        case 'list':
          return { agents: (await agents.list(signal ? { signal } : {})).map(summaryOf) };
        case 'status':
          return one(await agents.retrieve(args.agent, signal ? { signal } : {}));
        case 'register': {
          const created = await agents.register(args.body, { idempotencyKey: this.#registerKey(args.body) });
          this.#c.diagnostics('agent_registered');
          return one(created);
        }
        case 'verify':
          return one(await agents.verify(args.agent));
        case 'update':
          return one(await agents.update(args.agent, args.patch));
        case 'share':
          return one(await this.#share(agents, args.agent, args.settings));
        case 'unshare':
          return one(await agents.unshare(args.agent));
      }
    } catch (error) {
      if (error instanceof AdapterError) throw error;
      const refused = refusal(error, 'agents', args.action);
      if (refused) {
        this.#c.diagnostics('agent_refused', { code: refused.code });
        throw refused;
      }
      if (uncertain(error) && !notSent(error)) {
        if (args.action === 'register')
          throw new AdapterError('CREATE_OUTCOME_UNKNOWN', M.registerUnknown, true);
        if (args.action === 'update' || args.action === 'verify')
          throw new AdapterError('OUTCOME_UNKNOWN', READER_MESSAGES.agentUnconfirmed, true);
        if (args.action === 'share' || args.action === 'unshare')
          throw new AdapterError('OUTCOME_UNKNOWN', M.unconfirmed, true);
      }
      throw unavailable(error);
    }
  }

  /**
   * A share, its address remembered as this connection's own before it is returned, so that
   * sess_read_link and sess_answer refuse it. As for an inbox (operations.ts, `inbox`): a place is
   * reserved before the share is sent, unless this connection already holds the mark of the address
   * its name gives; the mark settles it and a refusal, or a share never sent, releases it.
   *
   * When the outcome is unknown the agent may be shared, so the address of a named share is marked
   * then too, and stays refused even if the share did not happen (a mark is never removed). If that
   * mark cannot be saved, or the share named no address, the place is kept and the address is
   * remembered when the share is repeated; the outcome is reported as unknown either way.
   */
  async #share(agents: AgentOperations, agent: string, settings: JsonObject): Promise<TargetApi> {
    const answers = this.#c.answers;
    if (!answers) return agents.share(agent, settings);
    const name = typeof settings.name === 'string' ? settings.name : undefined;
    const held =
      name !== undefined && (await answers.hasOwnLink(ownLinkDigest(`/a/${name}`)).catch(() => false));
    const place = held ? undefined : await answers.reserveOwnLink();
    let shared: TargetApi;
    try {
      shared = await agents.share(agent, settings);
    } catch (error) {
      if (place && (!uncertain(error) || notSent(error)))
        await answers.releaseOwnLink(place).catch(() => undefined);
      else if (place && name !== undefined)
        await this.#rememberAddress(answers, name, place).catch(() => undefined);
      throw error;
    }
    await this.#rememberAddress(answers, shared.sharing.name, place).catch(() => {
      throw new AdapterError('STATE_STORE_ERROR', M.shareNotRemembered);
    });
    return shared;
  }

  /**
   * Marks a shared agent's address. Sess gives no resolution of an agent's address, and a mark
   * without one makes this connection refuse every other `/a/` address as uncertain. So the
   * resolution is written here: the name's family, no other holder known, and this address opened
   * by the family's other spellings. An address someone else holds under another spelling of the
   * same name (hyphens moved) is therefore refused too, as this connection's own.
   */
  async #rememberAddress(
    answers: AnswerStore,
    name: string | null,
    place: OwnLinkReservation | undefined,
  ): Promise<void> {
    if (name === null || !SHARE_NAME.test(name)) throw protocolFault();
    const address = new URL(`/a/${name.toLowerCase()}`, answers.binding.origin);
    await rememberOwnLink(answers, address.href, 'address', this.#c.now, place, {
      held: address.pathname,
      family: ownFamilyDigest(name),
      otherExact: [],
      fallback: true,
    });
  }

  /**
   * The register's Idempotency-Key: the same agent from the same connection is the same key, so a
   * repeat after a lost reply or a restart returns the agent the first registered, never a second
   * one. Derived, so nothing needs saving before the send.
   */
  #registerKey(body: JsonObject): string {
    const digest = createHash('sha256')
      .update(
        `sess.mcp.register.v1\u0000${this.#c.store.binding.credentialGeneration}\u0000${canonicalJson(body)}`,
      )
      .digest('hex');
    return `mcp-agent-${digest.slice(0, 48)}`;
  }

  // ---- sess_invoke ----

  async invoke(args: InvokeArgs, signal?: AbortSignal): Promise<InvokeResult> {
    const runs = this.#c.runs;
    const origin = this.#c.startOrigin;
    if (!runs) throw new AdapterError('NOT_ALLOWED', M.invokeNotAllowed);
    if (!origin) throw new AdapterError('NOT_ALLOWED', M.invokeNoOrigin);
    switch (args.action) {
      case 'list':
        return this.#list(runs, origin, signal);
      case 'allow_start':
        return this.#allow(runs, origin, args.agent);
      case 'revoke_start':
        return this.#revoke(runs, args.agent);
      case 'start':
        return this.#start(runs, args.agent, args.startId, args.input);
      case 'run':
        return args.status
          ? this.#status(runs, args.startId, signal)
          : this.#read(runs, args.startId, signal);
      case 'cancel':
        return this.#cancel(runs, args.startId);
    }
  }

  async #loadOrNull(handle: string): Promise<HandleRecord | null> {
    const store = this.#c.store;
    try {
      const record = await store.load(handle);
      assertBindingAccess(record.binding, store.binding);
      return record;
    } catch (error) {
      if (notFoundIn(error)) return null;
      throw error;
    }
  }

  #expired(iso: string): boolean {
    return Date.parse(iso) <= this.#c.now().getTime();
  }

  async #list(runs: RunOperations, origin: string, signal?: AbortSignal): Promise<InvokeResult> {
    let listed: RunnableApi[];
    try {
      listed = await runs.runnable(origin, signal ? { signal } : {});
    } catch (error) {
      if (error instanceof AdapterError) throw error;
      throw refusal(error, 'invoke') ?? unavailable(error);
    }
    const agents: RunnableView[] = [];
    for (const t of listed) {
      const held = (await this.#loadOrNull(startGrantHandle(this.#c.store.binding, t.id)))?.startGrant;
      const missing: RunnableView['missing'] = [];
      if (!t.enabled) missing.push('enabled');
      if (!t.verified) missing.push('verified');
      if (!t.mcp_audience) missing.push('origin');
      agents.push({
        id: t.id,
        name: t.name,
        title: t.title,
        capability: t.capability,
        ready: t.can_run,
        missing,
        allowedUntil:
          held && !this.#expired(held.expiresAt) && held.audience === origin ? held.expiresAt : null,
      });
    }
    return { agents };
  }

  async #allow(runs: RunOperations, origin: string, agent: string): Promise<InvokeResult> {
    const store = this.#c.store;
    const handle = startGrantHandle(store.binding, agent);
    return store.withLock(handle, async () => {
      const current = await this.#loadOrNull(handle);
      const held = current?.startGrant;
      // A new permission revokes this connection's earlier one for the agent: refused while a
      // start sent with the earlier one could still be resolved with it (Sess refuses the same
      // for a run not ended: start_unresolved).
      if (held && !this.#expired(held.expiresAt)) {
        const open: string[] = [];
        for (const h of held.open) {
          const start = (await this.#loadOrNull(h))?.start;
          if (start?.status === 'intent' && start.grantId === held.grantId) open.push(h);
        }
        if (open.length > 0) throw new AdapterError('START_UNRESOLVED', M.startUnresolved);
      }
      let issued: { grant: GrantApi; secret: string };
      try {
        issued = await runs.issueGrant(agent, origin);
      } catch (error) {
        const refused = refusal(error, 'invoke');
        if (refused) {
          this.#c.diagnostics('agent_refused', { code: refused.code });
          throw refused;
        }
        if (uncertain(error) && !notSent(error))
          throw new AdapterError('OUTCOME_UNKNOWN', M.allowUnknown, true);
        throw unavailable(error);
      }
      const g = issued.grant;
      if (g.target_id !== agent || g.audience !== origin) throw protocolFault();
      const at = this.#nowIso();
      const record: HandleRecord = {
        schema: RECORD_SCHEMA,
        handle,
        binding: store.binding,
        // A held grant takes no place: it is kept as a settled record, its secret until replaced.
        state: 'completed',
        createdAt: current?.createdAt ?? at,
        updatedAt: at,
        requestDigest: startGrantDigest(agent),
        revision: 1,
        processed: [],
        startGrant: {
          targetId: agent,
          grantId: g.id,
          secret: issued.secret,
          audience: g.audience,
          targetVersion: g.target_version,
          expiresAt: g.expires_at,
          open: [],
        },
      };
      try {
        await store.save(record);
      } catch {
        // Issued but not kept: unusable here. A new allow_start replaces it at Sess.
        throw new AdapterError(
          'STATE_STORE_ERROR',
          'Sess allowed the start, but this connection could not keep the permission. Call allow_start again.',
          true,
        );
      }
      this.#c.diagnostics('grant_issued');
      return { allowed: { agent, until: g.expires_at } };
    });
  }

  async #revoke(runs: RunOperations, agent: string): Promise<InvokeResult> {
    const store = this.#c.store;
    const handle = startGrantHandle(store.binding, agent);
    return store.withLock(handle, async () => {
      const held = (await this.#loadOrNull(handle))?.startGrant;
      if (!held) throw new AdapterError('NOT_FOUND', M.revokeNone);
      try {
        await runs.revokeGrant(agent, held.grantId);
      } catch (error) {
        // Not found at Sess: already ended (expired, replaced or removed with the connection).
        if (!(definite(error) && statusOf(error) === 404)) {
          const refused = refusal(error, 'invoke');
          if (refused) throw refused;
          if (uncertain(error) && !notSent(error))
            throw new AdapterError('OUTCOME_UNKNOWN', M.unconfirmed, true);
          throw unavailable(error);
        }
      }
      await store.discard(handle);
      this.#c.diagnostics('grant_revoked');
      return { revoked: { agent } };
    });
  }

  /** The start's record, the settled answer, or what to send (decided under the start's lock). */
  async #begin(
    agent: string,
    startId: string,
    input: JsonObject,
  ): Promise<{ done: InvokeResult } | { send: PendingStart; handle: string }> {
    const store = this.#c.store;
    const handle = startHandle(store.binding, startId);
    const digest = startDigest(agent, input);
    return store.withLock(handle, async () => {
      const record = await this.#loadOrNull(handle);
      if (record) {
        const s = record.start;
        if (!s)
          throw new AdapterError('STATE_STORE_ERROR', 'A saved record is not a start. Nothing was sent.');
        if (record.requestDigest !== digest) throw new AdapterError('START_CONFLICT', M.startConflict);
        if (s.status === 'admitted') {
          this.#c.diagnostics('start_recovered');
          return { done: { run: runView(startId, s, true) } };
        }
        if (s.status === 'refused') throw new AdapterError('START_NOT_MADE', M.startNotMade(s.refusal!));
        // A send that began and never settled here (a crash, a lost reply, or another call now in
        // flight) may have been admitted.
        if (s.sendBegun) s.uncertain = true;
        if (this.#expired(s.grantExpiresAt)) {
          if (!s.sendBegun) {
            await this.#settleRefused(record, 'GRANT_ENDED');
            throw new AdapterError('START_NOT_MADE', M.startNotMade('GRANT_ENDED'));
          }
          // Never sent again, and never with another grant: the outcome stays unknown.
          await this.#save(record);
          throw new AdapterError('START_UNCERTAIN', M.startUncertainEnded);
        }
        s.sendBegun = true;
        await this.#save(record);
        return { send: { ...s }, handle };
      }
      // A new start: with this connection's live permission for the agent.
      const grantHandle = startGrantHandle(store.binding, agent);
      return store.withLock(grantHandle, async () => {
        const grantRecord = await this.#loadOrNull(grantHandle);
        const held = grantRecord?.startGrant;
        if (!held || this.#expired(held.expiresAt) || held.audience !== this.#c.startOrigin)
          throw new AdapterError('NOT_READY', M.notAllowedYet);
        if (held.open.length >= MAX_OPEN_STARTS)
          throw new AdapterError('START_UNRESOLVED', M.startUnresolved);
        const at = this.#nowIso();
        const start: PendingStart = {
          targetId: agent,
          grantId: held.grantId,
          audience: held.audience,
          grantExpiresAt: held.expiresAt,
          status: 'intent',
          requestId: randomBytes(16).toString('base64url'),
          grantSecret: held.secret,
          input: JSON.parse(canonicalJson(input)) as JsonObject,
          sendBegun: true,
          uncertain: false,
        };
        const fresh: HandleRecord = {
          schema: RECORD_SCHEMA,
          handle,
          binding: store.binding,
          state: startState(start),
          createdAt: at,
          updatedAt: at,
          requestDigest: digest,
          revision: 1,
          processed: [],
          start,
        };
        // The bounded admission: at capacity, STATE_STORE_FULL and nothing is sent.
        await store.save(fresh);
        held.open = [...held.open, handle];
        grantRecord!.updatedAt = at;
        await store.save(grantRecord!);
        return { send: { ...start }, handle };
      });
    });
  }

  async #save(record: HandleRecord): Promise<void> {
    record.state = startState(record.start!);
    record.updatedAt = this.#nowIso();
    await this.#c.store.save(record);
  }

  /** Takes a settled start off its grant's list of unsettled ones. */
  async #unlist(start: PendingStart, handle: string): Promise<void> {
    const store = this.#c.store;
    const grantHandle = startGrantHandle(store.binding, start.targetId);
    await store
      .withLock(grantHandle, async () => {
        const g = await this.#loadOrNull(grantHandle);
        if (!g?.startGrant || !g.startGrant.open.includes(handle)) return;
        g.startGrant.open = g.startGrant.open.filter((h) => h !== handle);
        g.updatedAt = this.#nowIso();
        await store.save(g);
      })
      // The list is a guard only; a start left on it is pruned by the next allow_start.
      .catch(() => undefined);
  }

  async #settleRefused(record: HandleRecord, refusalCode: string): Promise<void> {
    const s = record.start!;
    s.status = 'refused';
    s.refusal = refusalCode;
    delete s.grantSecret;
    delete s.input;
    await this.#save(record);
    await this.#unlist(s, record.handle);
  }

  async #start(
    runs: RunOperations,
    agent: string,
    startId: string,
    input: JsonObject,
  ): Promise<InvokeResult> {
    const begun = await this.#begin(agent, startId, input);
    if ('done' in begun) return begun.done;
    const { send, handle } = begun;
    let started: Awaited<ReturnType<RunOperations['start']>> | undefined;
    let failure: unknown;
    try {
      // Outside the lock: an identical send in flight at the same time is answered with the same run.
      started = await runs.start({
        grant: send.grantSecret!,
        origin: send.audience,
        requestId: send.requestId,
        input: send.input!,
      });
    } catch (error) {
      failure = error;
    }
    const store = this.#c.store;
    return store.withLock(handle, async () => {
      const record = await store.load(handle);
      assertBindingAccess(record.binding, store.binding);
      const s = record.start!;
      if (s.status === 'admitted') return { run: runView(startId, s, true) };
      if (s.status === 'refused') throw new AdapterError('START_NOT_MADE', M.startNotMade(s.refusal!));
      if (started) {
        if (started.invocation.id === undefined) throw protocolFault();
        s.status = 'admitted';
        s.invocationId = started.invocation.id;
        s.run = runOf(started.invocation);
        if (FINAL_RUN_STATUSES.includes(s.run.status)) delete s.participantCredential;
        else s.participantCredential = started.participantCredential;
        delete s.grantSecret;
        delete s.input;
        await this.#save(record);
        await this.#unlist(s, handle);
        this.#c.diagnostics(started.replayed ? 'start_recovered' : 'start_admitted');
        return { run: runView(startId, s, started.replayed) };
      }
      if (notSent(failure)) {
        // Refused before sending: nothing left the connector this time.
        if (!s.uncertain) s.sendBegun = false;
        await this.#save(record);
        throw unavailable(failure);
      }
      if (!definite(failure) || uncertain(failure)) {
        s.uncertain = true;
        await this.#save(record);
        this.#c.diagnostics('start_unknown');
        throw new AdapterError('START_UNCERTAIN', M.startUnknown, true);
      }
      // A definite answer to this send: this send admitted nothing.
      const status = statusOf(failure);
      const code = safe(codeOf(failure), /^[A-Z_]{1,64}$/) ?? 'REFUSED';
      this.#c.diagnostics('start_refused', { code });
      const transient = status === 429 || status === 503;
      if (s.uncertain) {
        // An earlier send may have been admitted: only the identical resend can tell, and only
        // while its grant lives. Nothing is ever started anew to find out.
        await this.#save(record);
        if (transient) throw new AdapterError('RATE_LIMITED', M.rateLimited, true);
        throw new AdapterError('START_UNCERTAIN', M.startUncertainEnded);
      }
      if (transient) {
        // Not admitted, and the same start can be sent again later.
        s.sendBegun = false;
        await this.#save(record);
        if (code === 'PLAN_LIMIT_REACHED')
          throw new AdapterError('PLAN_LIMIT_REACHED', M.planLimit(safe(reasonOf(failure)), 'start'));
        throw new AdapterError('RATE_LIMITED', M.rateLimited, true);
      }
      await this.#settleRefused(record, code);
      if (code === 'TARGET_VERSION_CONFLICT') throw new AdapterError('VERSION_CONFLICT', M.versionConflict);
      if (status === 422 || status === 413) throw new AdapterError('INVALID_ARGUMENTS', M.startRefused);
      throw new AdapterError('START_NOT_MADE', M.startNotMade(code));
    });
  }

  /** A start's admitted run and its credential, or why there is none. */
  async #admitted(startId: string): Promise<{ handle: string; start: PendingStart }> {
    const store = this.#c.store;
    const handle = startHandle(store.binding, startId);
    const record = await this.#loadOrNull(handle);
    const s = record?.start;
    if (!s) throw new AdapterError('NOT_FOUND', M.runUnknownStart);
    if (s.status === 'refused') throw new AdapterError('START_NOT_MADE', M.startNotMade(s.refusal!));
    if (s.status === 'intent') throw new AdapterError('START_UNCERTAIN', M.runNotConfirmed);
    return { handle, start: s };
  }

  /** Keeps what Sess said of the run; once it has ended, its credential is dropped. */
  async #observe(handle: string, startId: string, seen: InvocationApi): Promise<InvokeResult> {
    const store = this.#c.store;
    return store.withLock(handle, async () => {
      const record = await store.load(handle);
      assertBindingAccess(record.binding, store.binding);
      const s = record.start!;
      if (seen.id !== s.invocationId) throw protocolFault();
      // A run that has ended stays ended here.
      if (!(s.run && FINAL_RUN_STATUSES.includes(s.run.status))) {
        s.run = runOf(seen);
        if (FINAL_RUN_STATUSES.includes(s.run.status)) delete s.participantCredential;
        await this.#save(record);
      }
      return { run: runView(startId, s, false) };
    });
  }

  async #read(runs: RunOperations, startId: string, signal?: AbortSignal): Promise<InvokeResult> {
    const { handle, start } = await this.#admitted(startId);
    if (start.participantCredential === undefined) return { run: runView(startId, start, false) };
    let seen: InvocationApi;
    try {
      seen = await runs.retrieve(start.invocationId!, start.participantCredential, signal ? { signal } : {});
    } catch (error) {
      throw runRefusal(error);
    }
    return this.#observe(handle, startId, seen);
  }

  /**
   * A run's status check: the status route with the run's own credential, never the run. It keeps
   * nothing: the record, and the credential that reads the result, stay as they were. A run this
   * server already saw end is answered from its record, as a read of it is.
   */
  async #status(runs: RunOperations, startId: string, signal?: AbortSignal): Promise<InvokeResult> {
    const { start } = await this.#admitted(startId);
    const view = (status: string, hasResult: boolean): InvokeResult => ({
      progress: {
        startId,
        id: start.invocationId!,
        status,
        hasResult,
        ...(status === 'unknown' ? { note: RUN_UNKNOWN_NOTE } : {}),
      },
    });
    // First: without the checks `progress` is in no tool list, so the record's answer is refused too.
    if (!runs.status) throw new AdapterError('NOT_CONFIGURED', STATUS_MESSAGES.notConfigured);
    if (start.participantCredential === undefined) return view(start.run!.status, start.run!.result !== null);
    let seen: RunStatusRecord;
    try {
      seen = await runs.status(start.invocationId!, start.participantCredential, signal ? { signal } : {});
    } catch (error) {
      if (statusNotServed(error)) throw new AdapterError('NOT_CONFIGURED', STATUS_MESSAGES.notServed);
      throw runRefusal(error);
    }
    if (seen.id !== start.invocationId) throw protocolFault();
    return view(seen.status, seen.has_result);
  }

  async #cancel(runs: RunOperations, startId: string): Promise<InvokeResult> {
    const { handle, start } = await this.#admitted(startId);
    if (start.participantCredential === undefined) return { run: runView(startId, start, false) };
    let seen: InvocationApi;
    try {
      seen = await runs.cancel(start.invocationId!, start.participantCredential);
    } catch (error) {
      if (definite(error) && codeOf(error) === 'INVOCATION_TERMINAL') {
        try {
          seen = await runs.retrieve(start.invocationId!, start.participantCredential);
        } catch (again) {
          throw refusal(again, 'invoke') ?? unavailable(again);
        }
        return this.#observe(handle, startId, seen);
      }
      const refused = refusal(error, 'invoke');
      if (refused) throw refused;
      if (uncertain(error) && !notSent(error)) throw new AdapterError('OUTCOME_UNKNOWN', M.unconfirmed, true);
      throw unavailable(error);
    }
    return this.#observe(handle, startId, seen);
  }
}

/** What sess_read_agent is given of the agents client: list and retrieve, nothing that changes one. */
export type AgentReadOperations = Pick<AgentOperations, 'list' | 'retrieve'>;
/** What sess_read_run is given of the runs client: its reads; no grant, start or cancel. */
export type RunReadOperations = Pick<RunOperations, 'runnable' | 'retrieve' | 'status'>;

/** sess_read_agent's and sess_read_run's engine: their reads, and nothing else. */
export interface AgentReading {
  agent(args: AgentReadArgs, signal?: AbortSignal): Promise<AgentResult>;
  invoke(args: RunReadArgs, signal?: AbortSignal): Promise<InvokeResult>;
}

/**
 * The readers over clients that hold only the reads. The engine underneath is the one the writers
 * used for these reads, so a read records exactly what it recorded there (sess_read_run's run: what
 * Sess last said of a run this connection started, and an ended run's credential dropped) and
 * nothing a write records; the operations it was not given throw ReaderHasNoWrite before any byte
 * is sent.
 */
export function agentReader(
  context: Omit<AgentContext, 'agents' | 'runs'> & { agents?: AgentReadOperations; runs?: RunReadOperations },
): AgentReading {
  const none = (operation: string) => async (): Promise<never> => {
    throw new ReaderHasNoWrite(operation);
  };
  const { agents, runs, ...rest } = context;
  const engine = new AgentTools({
    ...rest,
    ...(agents
      ? {
          agents: {
            list: (options) => agents.list(options),
            retrieve: (agent, options) => agents.retrieve(agent, options),
            register: none('register'),
            update: none('update'),
            share: none('share'),
            unshare: none('unshare'),
            verify: none('verify'),
          },
        }
      : {}),
    ...(runs
      ? {
          runs: {
            runnable: (origin, options) => runs.runnable(origin, options),
            retrieve: (run, participant, options) => runs.retrieve(run, participant, options),
            ...('status' in runs
              ? { status: (run, participant, options) => runs.status!(run, participant, options) }
              : {}),
            issueGrant: none('grant'),
            revokeGrant: none('revoke'),
            start: none('start'),
            cancel: none('cancel'),
          },
        }
      : {}),
  });
  return {
    agent: (args, signal) => engine.agent(args, signal),
    invoke: async (args, signal) => {
      try {
        return await engine.invoke(args, signal);
      } catch (error) {
        // A read never prompts a start on its own: the owner decides.
        if (error instanceof AdapterError && error.message === M.runNotConfirmed)
          throw new AdapterError(error.code, READER_MESSAGES.runNotConfirmed, false);
        throw error;
      }
    },
  };
}

/** Either view of an agent (Sess's run-only one, or the owner's) as the run-only view for `origin`. */
export function runnableOf(raw: unknown, origin: string): RunnableApi {
  const v = raw as Record<string, unknown> | null;
  const fault = () => {
    throw protocolFault();
  };
  if (!v || typeof v !== 'object' || typeof v.id !== 'string' || !AGENT_ID.test(v.id)) fault();
  const r = v as Record<string, any>;
  const capability = r.capability as Record<string, unknown> | undefined;
  if (
    !capability ||
    typeof capability.name !== 'string' ||
    typeof capability.version !== 'string' ||
    !capability.input_schema ||
    typeof capability.input_schema !== 'object' ||
    !Number.isSafeInteger(r.version) ||
    typeof r.enabled !== 'boolean'
  )
    fault();
  const text = (x: unknown) => (x === null || typeof x === 'string' ? (x as string | null) : fault());
  const cap = {
    name: capability!.name as string,
    version: capability!.version as string,
    input_schema: capability!.input_schema as Record<string, unknown>,
  };
  if ('mcp_audience' in r) {
    for (const key of ['verified', 'shared', 'mcp_audience', 'can_run'])
      if (typeof r[key] !== 'boolean') fault();
    return {
      id: r.id,
      version: r.version,
      name: text(r.name),
      title: text(r.title),
      capability: cap,
      enabled: r.enabled,
      verified: r.verified,
      shared: r.shared,
      mcp_audience: r.mcp_audience,
      // Recomputed: ready only when on, verified and open to this origin.
      can_run: r.enabled && r.verified && r.mcp_audience,
    };
  }
  const audiences = r.grant?.audiences;
  if (!Array.isArray(audiences) || !r.sharing || typeof r.sharing.shared !== 'boolean' || !r.verification)
    fault();
  const verified = r.verification.status === 'verified';
  const mcpAudience = (audiences as unknown[]).includes(origin);
  return {
    id: r.id,
    version: r.version,
    name: text(r.sharing.name),
    title: text(r.sharing.title),
    capability: cap,
    enabled: r.enabled,
    verified,
    shared: r.sharing.shared,
    mcp_audience: mcpAudience,
    can_run: r.enabled && verified && mcpAudience,
  };
}
