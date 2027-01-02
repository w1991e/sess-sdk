// sess_agent's and sess_invoke's operations over the SDK: `sess.targets` and `sess.invocations`
// (@sess.si/sdk 0.12.0). They are looked up on the client at run time, as sess_answer's link
// operations are: on an SDK without them (0.11.0 has neither; the pinned 0.12.1 has both) neither
// tool is listed, and a call is refused before anything is sent.
//
// One read has no SDK method: a connection that may run agents but not manage them reads Sess's
// run-only view of its agents (GET /v1/targets answers it with the invoke scope alone), which the
// SDK's agent decoder does not take. runnableReader makes exactly those GETs, with the same
// credential, origin and User-Agent as the client, and checks what comes back (agents.ts
// runnableOf); no credential reaches an error.
import { SessError, type Sess, type SessOptions } from '@sess.si/sdk';
import {
  runnableOf,
  type AgentOperations,
  type RunOperations,
  type RunnableApi,
  type TargetApi,
} from './agents.js';
import { sdkRunStatus } from './status-sdk.js';
import type { JsonObject } from './validate.js';

type Options = { signal?: AbortSignal };
type Result<T> = Promise<{ data: T; meta?: unknown }>;
/** The part of `sess.targets` used here (SDK 0.12.0). */
interface TargetsSdk {
  list(options?: Options): Result<{ targets: TargetApi[] }>;
  retrieve(target: string, options?: Options): Result<TargetApi>;
  register(body: JsonObject, options?: { idempotencyKey?: string }): Result<TargetApi>;
  update(target: string, body: JsonObject): Result<TargetApi>;
  share(target: string, settings?: JsonObject): Result<TargetApi>;
  unshare(target: string): Result<TargetApi>;
  verify(target: string): Result<TargetApi>;
  issueGrant(target: string, grant: { audience: string }): Result<{ grant: unknown; secret: string }>;
  revokeGrant(target: string, grant: string): Result<unknown>;
}
/** The part of `sess.invocations` used here (SDK 0.12.0). */
interface InvocationsSdk {
  start(start: { grant: string; origin: string; requestId: string; input: JsonObject }): Result<{
    invocation: unknown;
    replayed: boolean;
    participantCredential: string;
  }>;
  retrieve(invocation: string, participant: string, options?: Options): Result<unknown>;
  cancel(invocation: string, participant: string): Result<unknown>;
}

const TARGET_METHODS = [
  'list',
  'retrieve',
  'register',
  'update',
  'share',
  'unshare',
  'verify',
  'issueGrant',
  'revokeGrant',
];
const INVOCATION_METHODS = ['start', 'retrieve', 'cancel'];

function has(value: unknown, names: readonly string[]): boolean {
  const v = value as Record<string, unknown> | null | undefined;
  return !!v && typeof v === 'object' && names.every((n) => typeof v[n] === 'function');
}

/** True when `sess` (a client) has every agent and run method these tools use. */
export function agentsAvailableOn(sess: unknown): boolean {
  const s = sess as { targets?: unknown; invocations?: unknown } | null;
  return !!s && has(s.targets, TARGET_METHODS) && has(s.invocations, INVOCATION_METHODS);
}

/** The management operations over the client's `targets`, or undefined without them. */
export function sdkAgentOperations(sess: Sess): AgentOperations | undefined {
  if (!agentsAvailableOn(sess)) return undefined;
  const t = (sess as unknown as { targets: TargetsSdk }).targets;
  return {
    list: async (options) => (await t.list(options)).data.targets,
    retrieve: async (agent, options) => (await t.retrieve(agent, options)).data,
    register: async (body, options) => (await t.register(body, options)).data,
    update: async (agent, patch) => (await t.update(agent, patch)).data,
    share: async (agent, settings) => (await t.share(agent, settings)).data,
    unshare: async (agent) => (await t.unshare(agent)).data,
    verify: async (agent) => (await t.verify(agent)).data,
  };
}

/** The run operations over the client's `targets` grants and `invocations`, or undefined. */
export function sdkRunOperations(sess: Sess, runnable: RunOperations['runnable']): RunOperations | undefined {
  if (!agentsAvailableOn(sess)) return undefined;
  const t = (sess as unknown as { targets: TargetsSdk }).targets;
  const i = (sess as unknown as { invocations: InvocationsSdk }).invocations;
  const status = sdkRunStatus(i);
  return {
    runnable,
    ...(status ? { status } : {}),
    async issueGrant(agent, audience) {
      const { data } = await t.issueGrant(agent, { audience });
      // The SDK keeps the secret out of JSON and inspection; it is read here, once, to be saved.
      return { grant: data.grant as never, secret: data.secret };
    },
    revokeGrant: async (agent, grant) => (await t.revokeGrant(agent, grant)).data as never,
    async start(start) {
      const { data } = await i.start(start);
      return {
        invocation: data.invocation as never,
        replayed: data.replayed,
        participantCredential: data.participantCredential,
      };
    },
    retrieve: async (run, participant, options) =>
      (await i.retrieve(run, participant, options)).data as never,
    cancel: async (run, participant) => (await i.cancel(run, participant)).data as never,
  };
}

const READ_TIMEOUT_MS = 15_000;
const MAX_BODY_BYTES = 1024 * 1024;

/**
 * GET /v1/targets as the run-only view (either projection Sess answers with), with the client's own
 * credential and origin. A refusal is a SessError of kind `api` with Sess's code and reason only.
 */
export function runnableReader(
  options: Pick<SessOptions, 'apiKey' | 'baseUrl' | 'userAgent'>,
  fetchImpl: typeof fetch = fetch,
): RunOperations['runnable'] {
  return async (origin, call = {}) => {
    const base = (options.baseUrl ?? 'https://api.sess.si').replace(/\/+$/, '');
    const apiKey = options.apiKey;
    let key: string | undefined;
    try {
      key = typeof apiKey === 'function' ? await apiKey() : apiKey;
    } catch {
      key = undefined;
    }
    if (typeof key !== 'string' || key.length === 0)
      throw new SessError('configuration', 'No credential for this request.', { outcome: 'not_sent' });
    const signal = AbortSignal.any([
      AbortSignal.timeout(READ_TIMEOUT_MS),
      ...(call.signal ? [call.signal] : []),
    ]);
    let response: Response;
    try {
      response = await fetchImpl(`${base}/v1/targets`, {
        method: 'GET',
        headers: {
          accept: 'application/json',
          authorization: `Bearer ${key}`,
          ...(options.userAgent ? { 'user-agent': options.userAgent } : {}),
        },
        redirect: 'error',
        signal,
      });
    } catch {
      throw new SessError(signal.aborted ? 'timeout' : 'transport', 'Sess could not be reached.');
    }
    const text = await response.text().catch(() => '');
    if (Buffer.byteLength(text) > MAX_BODY_BYTES)
      throw new SessError('protocol', 'Response too large.', { code: 'INVALID_RESPONSE' });
    let body: unknown;
    try {
      body = JSON.parse(text);
    } catch {
      body = undefined;
    }
    if (!response.ok) {
      const error = (body as { error?: { code?: unknown; reason?: unknown } } | undefined)?.error;
      const code =
        typeof error?.code === 'string' && /^[A-Z_]{1,64}$/.test(error.code) ? error.code : undefined;
      const reason =
        typeof error?.reason === 'string' && /^[a-z_]{1,64}$/.test(error.reason) ? error.reason : undefined;
      throw new SessError('api', 'The Sess API returned an error. See the status and code fields.', {
        status: response.status,
        ...(code ? { code } : {}),
        ...(reason ? { reason } : {}),
      });
    }
    const list = (body as { targets?: unknown } | undefined)?.targets;
    if (!Array.isArray(list))
      throw new SessError('protocol', 'Unexpected agent list.', { code: 'INVALID_RESPONSE' });
    const seen = new Set<string>();
    const out: RunnableApi[] = [];
    for (const item of list) {
      const view = runnableOf(item, origin);
      if (seen.has(view.id))
        throw new SessError('protocol', 'An agent listed twice.', { code: 'INVALID_RESPONSE' });
      seen.add(view.id);
      out.push(view);
    }
    return out;
  };
}
