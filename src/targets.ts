// Agents (Agent Targets): register, read, change, share, verify, and issue or revoke start grants.
// Every call here uses the client's own API key, the owner's. A start grant's secret is returned
// once, left out of JSON and inspection, and never sent by these methods.
import { randomUUID } from 'node:crypto';
import { inspect } from 'node:util';
import { SessError } from './errors.js';
import { Transport, pathSegment } from './transport.js';
import {
  decodeStartGrant,
  decodeTarget,
  decodeTargetList,
  grantPattern,
  object,
  protocol,
  startGrantSecretPattern,
  string,
  targetPattern,
} from './internal/decode.js';
import type {
  ApiResult,
  RequestOptions,
  StartGrant,
  Target,
  TargetList,
  TargetRegisterRequest,
  TargetSharingRequest,
  TargetUpdateRequest,
} from './types.js';

/** `targets.register`: the register body; `type` may be left out (it is always `http`). */
export type TargetRegisterInput = Omit<TargetRegisterRequest, 'type'> & { type?: 'http' };
/** Registering an agent: the ordinary request options, and its replay identity. */
export interface TargetRegisterOptions extends RequestOptions {
  /**
   * The register's Idempotency-Key (1–128 letters, digits, `_`, `.`, `:` or `-`). The SDK makes
   * one for every call and retries with it; pass your own to repeat a register whose outcome you
   * could not tell: the same key and body return the agent it registered, not a second one.
   */
  idempotencyKey?: string;
}
/** The card's settings `share` and `unshare` may change beside whether it is shared. */
export type TargetSharingSettings = Omit<TargetSharingRequest, 'shared'>;
/** A start grant just issued: its description and its secret, which Sess shows this once. */
export interface IssuedStartGrant {
  readonly grant: StartGrant;
  /**
   * The grant's secret (`sess_gr_…`). Store it as privately as an API key; it starts runs of this
   * agent from `grant.audience` only, until it expires or is revoked. Left out of
   * `JSON.stringify` and `console.log`: read it explicitly.
   */
  readonly secret: string;
}

function notSent(message: string): SessError {
  return new SessError('configuration', message, { outcome: 'not_sent' });
}
function targetId(value: unknown): string {
  if (typeof value !== 'string' || !targetPattern.test(value))
    throw notSent('target must be an agent ID (tgt_…).');
  return pathSegment(value);
}
function grantId(value: unknown): string {
  if (typeof value !== 'string' || !grantPattern.test(value))
    throw notSent('grantId must be a start grant ID (tgr_…).');
  return pathSegment(value);
}
function plainObject(value: unknown, what: string): Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value))
    throw notSent(`${what} must be an object.`);
  return value as Record<string, unknown>;
}
function requestOptions(options: unknown, own: readonly string[] = []): RequestOptions {
  if (options !== undefined && (options === null || typeof options !== 'object'))
    throw notSent('options must be an object.');
  const out: Record<string, unknown> = { ...(options as object | undefined) };
  for (const key of own) delete out[key];
  return out as RequestOptions;
}
/** An exact browser origin: `https://host` with an optional port (Sess's grant audience shape). */
export const ORIGIN =
  /^https:\/\/[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*(?::[0-9]{1,5})?$/;

function issued(value: unknown, expected: { targetId: string; audience: string }): IssuedStartGrant {
  const v = object(value);
  const grant = decodeStartGrant(v.grant, expected);
  const secret = string(v.secret, startGrantSecretPattern, 64);
  const shown = () => ({ grant });
  const out = Object.create(null) as IssuedStartGrant;
  Object.defineProperties(out, {
    grant: { value: grant, enumerable: true },
    secret: { value: secret, enumerable: false },
    toJSON: { value: shown, enumerable: false },
    [inspect.custom]: { value: shown, enumerable: false },
  });
  return Object.freeze(out);
}

/** `sess.targets`: your workspace's agents, with the owner's API key. */
export class Targets {
  readonly #transport: Transport;

  constructor(transport: Transport) {
    this.#transport = transport;
    Object.freeze(this);
  }

  /**
   * Registers an agent: its HTTP endpoint, capability, grant policy and budget. It is private and
   * cannot be started until you verify it. Every attempt carries one Idempotency-Key, so a retry
   * returns the agent the first attempt registered, never a second one.
   */
  async register(body: TargetRegisterInput, options?: TargetRegisterOptions): Promise<ApiResult<Target>> {
    const raw = plainObject(body, 'The agent');
    if (raw.type !== undefined && raw.type !== 'http') throw notSent("type must be 'http'.");
    const key = options?.idempotencyKey ?? randomUUID();
    return this.#transport.request(
      {
        name: 'targets.register',
        method: 'POST',
        path: '/v1/targets',
        body: { ...raw, type: 'http' },
        status: 201,
        retry: 'safe',
        idempotencyKey: key,
        // Definite refusals: nothing was registered.
        rejects: {
          400: ['TARGET_INVALID_URL', 'TARGET_INVALID_CAPABILITY', 'VALIDATION_FAILED'],
        },
        parse: (value) => decodeTarget(value),
      },
      requestOptions(options, ['idempotencyKey']),
    );
  }

  /** Lists your workspace's agents, with their counts, verification and sharing. */
  async list(options?: RequestOptions): Promise<ApiResult<TargetList>> {
    return this.#transport.request(
      {
        name: 'targets.list',
        method: 'GET',
        path: '/v1/targets',
        status: 200,
        retry: 'safe',
        parse: (value) => decodeTargetList(value),
      },
      requestOptions(options),
    );
  }

  /** Reads one agent: its settings, verification (with its deadline), counts and sharing. */
  async retrieve(target: string, options?: RequestOptions): Promise<ApiResult<Target>> {
    const segment = targetId(target);
    return this.#transport.request(
      {
        name: 'targets.retrieve',
        method: 'GET',
        path: `/v1/targets/${segment}`,
        status: 200,
        retry: 'safe',
        parse: (value) => decodeTarget(value, target),
      },
      requestOptions(options),
    );
  }

  /**
   * Changes an agent's settings: on or off, capability, grant policy, budget, suggested link
   * lifetime. A change of capability, grant policy or budget makes a new version, and grants of the
   * old one stop starting. Sent once: its outcome is `unknown` when it cannot be told, and the
   * agent can be read to see what holds.
   */
  async update(
    target: string,
    body: TargetUpdateRequest,
    options?: RequestOptions,
  ): Promise<ApiResult<Target>> {
    const segment = targetId(target);
    const patch = plainObject(body, 'The change');
    return this.#transport.request(
      {
        name: 'targets.update',
        method: 'PATCH',
        path: `/v1/targets/${segment}`,
        body: { ...patch },
        status: 200,
        retry: 'never',
        rejects: { 400: ['TARGET_INVALID_CAPABILITY'] },
        parse: (value) => decodeTarget(value, target),
      },
      requestOptions(options),
    );
  }

  /**
   * Shares an agent: its card at its address can be started by anyone, once nothing is missing
   * (`sharing.can_start`, `sharing.missing`). It needs a name and a title, given here or already
   * set. Safe to repeat.
   */
  async share(
    target: string,
    settings?: TargetSharingSettings,
    options?: RequestOptions,
  ): Promise<ApiResult<Target>> {
    return this.#sharing(target, true, settings, options);
  }

  /**
   * Unshares an agent: its card stops at once and starts from it are refused. Grants you issued
   * yourself keep starting it. Safe to repeat.
   */
  async unshare(
    target: string,
    settings?: TargetSharingSettings,
    options?: RequestOptions,
  ): Promise<ApiResult<Target>> {
    return this.#sharing(target, false, settings, options);
  }

  /**
   * Verifies that you control the agent's site: Sess fetches the document at
   * `verification.well_known_url`. Verified for 30 days; verify again before it lapses. A failure
   * is a 422 `TARGET_VERIFICATION_FAILED` with its `reason`. Sent once: each verification counts
   * toward a limit of calls out.
   */
  async verify(target: string, options?: RequestOptions): Promise<ApiResult<Target>> {
    const segment = targetId(target);
    return this.#transport.request(
      {
        name: 'targets.verify',
        method: 'POST',
        path: `/v1/targets/${segment}/verify`,
        status: 200,
        retry: 'never',
        rejects: { 422: ['TARGET_VERIFICATION_FAILED'], 429: ['RATE_LIMITED'] },
        relayMessage: true,
        parse: (value) => decodeTarget(value, target),
      },
      requestOptions(options),
    );
  }

  /**
   * Issues a start grant for one origin among the agent's `grant.audiences`: a secret that starts
   * this agent, at its current version, with `sess.invocations.start`, until it expires. Sent once:
   * a retry would issue a second grant. The secret is shown this once; store it before using it.
   */
  async issueGrant(
    target: string,
    grant: { audience: string },
    options?: RequestOptions,
  ): Promise<ApiResult<IssuedStartGrant>> {
    const segment = targetId(target);
    const audience = plainObject(grant, 'The grant').audience;
    if (typeof audience !== 'string' || audience.length > 300 || !ORIGIN.test(audience))
      throw notSent('audience must be an exact https origin, such as https://agent.example.');
    return this.#transport.request(
      {
        name: 'targets.grants.issue',
        method: 'POST',
        path: `/v1/targets/${segment}/grants`,
        body: { audience },
        status: 201,
        retry: 'never',
        rejects: { 400: ['VALIDATION_FAILED'] },
        parse: (value) => issued(value, { targetId: target, audience }),
      },
      requestOptions(options),
    );
  }

  /**
   * Revokes a start grant at once: it starts nothing more. Runs it already started carry on.
   * Safe to repeat.
   */
  async revokeGrant(target: string, grant: string, options?: RequestOptions): Promise<ApiResult<StartGrant>> {
    const segment = targetId(target);
    const grantSegment = grantId(grant);
    return this.#transport.request(
      {
        name: 'targets.grants.revoke',
        method: 'POST',
        path: `/v1/targets/${segment}/grants/${grantSegment}/revoke`,
        status: 200,
        retry: 'safe',
        parse: (value) => {
          const revoked = decodeStartGrant(object(value).grant, { targetId: target, grantId: grant });
          if (revoked.revoked_at === null) protocol();
          return revoked;
        },
      },
      requestOptions(options),
    );
  }

  async #sharing(
    target: string,
    shared: boolean,
    settings: TargetSharingSettings | undefined,
    options: RequestOptions | undefined,
  ): Promise<ApiResult<Target>> {
    const segment = targetId(target);
    const raw = settings === undefined ? {} : plainObject(settings, 'The settings');
    if ('shared' in raw) throw notSent('Use share or unshare to choose whether the agent is shared.');
    return this.#transport.request(
      {
        name: 'targets.sharing',
        method: 'PATCH',
        path: `/v1/targets/${segment}/sharing`,
        body: { ...raw, shared },
        status: 200,
        // Setting the same values again changes nothing.
        retry: 'safe',
        relayMessage: true,
        rejects: { 400: ['VALIDATION_FAILED'], 409: ['TARGET_NAME_TAKEN'] },
        parse: (value) => {
          const out = decodeTarget(value, target);
          if (out.sharing.shared !== shared) protocol();
          return out;
        },
      },
      requestOptions(options),
    );
  }
}
