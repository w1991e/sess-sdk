// Runs of an agent (Invocations). A start is sent with a start grant from the grant's audience
// origin; a run is read or cancelled with its participant credential. Neither call reads the
// client's API key, and each checks that it was given the right kind of credential, so an owner
// key, a grant and a participant credential are never sent in one another's place. No credential
// is put in an error, an event or a URL.
//
// A start is identified by its grant and `requestId`. The SDK never makes a `requestId`: the caller
// makes one with `newRequestId()`, stores it with the input before sending, and resends exactly
// that start when the outcome was not known. Sess answers 201 for a new run and 200 for the same
// start again (`replayed`); the same `requestId` with a different input is a 409
// IDEMPOTENCY_CONFLICT and starts nothing.
import { randomBytes } from 'node:crypto';
import { inspect } from 'node:util';
import { SessError } from './errors.js';
import { Transport, pathSegment } from './transport.js';
import { ORIGIN } from './targets.js';
import {
  decodeInvocation,
  decodeInvocationStatus,
  invocationPattern,
  object,
  participantCredentialPattern,
  startGrantSecretPattern,
  string,
} from './internal/decode.js';
import { statusCheck } from './status.js';
import type { ApiResult, Invocation, InvocationStatus, RequestOptions } from './types.js';

/** One start: the grant that allows it, where it is sent from, its identity and its input. */
export interface InvocationStartInput {
  /** The start grant's secret (`sess_gr_…`), from `sess.targets.issueGrant`. */
  readonly grant: string;
  /** The grant's audience: the exact origin the start is sent from (its `Origin` header). */
  readonly origin: string;
  /**
   * This start's identity: 16 to 64 letters, digits, `-` or `_`, from `newRequestId()`. Store it with
   * the input before sending, and resend an uncertain start with both unchanged.
   */
  readonly requestId: string;
  /** The input, valid against the agent's input schema: a JSON object, at most 4 KiB. */
  readonly input: Readonly<Record<string, unknown>>;
}
/** A start Sess admitted: the run, and the credential that reads and cancels it. */
export interface InvocationStart {
  readonly invocation: Invocation;
  /**
   * True when Sess answered 200: this start had already been admitted (an earlier send whose
   * outcome was not known), and this is the same run. False for a new run (201).
   */
  readonly replayed: boolean;
  /**
   * The run's participant credential (`sess_pc_…`): it reads the run and cancels it, nothing else.
   * The same start returns the same one. Left out of `JSON.stringify` and `console.log`: read it
   * explicitly to store it.
   */
  readonly participantCredential: string;
}

const REQUEST_ID = /^[A-Za-z0-9_-]{16,64}$/;

function notSent(message: string): SessError {
  return new SessError('configuration', message, { outcome: 'not_sent' });
}
function requestOptions(options: unknown): RequestOptions {
  if (options !== undefined && (options === null || typeof options !== 'object'))
    throw notSent('options must be an object.');
  return { ...(options as RequestOptions | undefined) };
}
function invocationId(value: unknown): string {
  if (typeof value !== 'string' || !invocationPattern.test(value))
    throw notSent('invocation must be a run ID (inv_…).');
  return pathSegment(value);
}
function participant(value: unknown): string {
  if (typeof value !== 'string' || !participantCredentialPattern.test(value))
    throw notSent('participantCredential must be the participant credential (sess_pc_…) the start returned.');
  return value;
}

interface Decoded {
  invocation: Invocation;
  credential: string;
}
/** The start's body: the run this start made (its request_id), and a participant credential. */
function decodeStart(value: unknown, requestId: string): Decoded {
  const v = object(value);
  const invocation = decodeInvocation(v.invocation, undefined, requestId);
  const credential = string(v.participant_credential, participantCredentialPattern, 64);
  return { invocation, credential };
}
function started({ invocation, credential }: Decoded, status: number): InvocationStart {
  const shown = () => ({ invocation, replayed: status === 200 });
  const out = Object.create(null) as InvocationStart;
  Object.defineProperties(out, {
    invocation: { value: invocation, enumerable: true },
    replayed: { value: status === 200, enumerable: true },
    participantCredential: { value: credential, enumerable: false },
    toJSON: { value: shown, enumerable: false },
    [inspect.custom]: { value: shown, enumerable: false },
  });
  return Object.freeze(out);
}

/** `sess.invocations`: start a run with a grant, then read or cancel it with its credential. */
export class Invocations {
  readonly #transport: Transport;

  constructor(transport: Transport) {
    this.#transport = transport;
    Object.freeze(this);
  }

  /** A new start identity: 22 random base64url characters (128 bits). Make one per start. */
  newRequestId(): string {
    return randomBytes(16).toString('base64url');
  }

  /**
   * Starts a run with a start grant. Sess checks the grant, the agent and the input, and admits the
   * run in one step. A new run is 201 and `replayed: false`; the same start again is 200 and the same
   * run, `replayed: true`. An attempt whose outcome is not known is retried with the same grant,
   * `requestId` and input only; when it stays unknown the error is `unknown_outcome`, and the same
   * call again is the safe resend. A refusal starts nothing: 404 `NOT_FOUND` (an unknown, expired
   * or revoked grant, or a start from another origin), 409 `IDEMPOTENCY_CONFLICT` (this `requestId`
   * was used with another input), 409 `TARGET_VERSION_CONFLICT` (the agent changed: issue a new
   * grant), 422 `VALIDATION_FAILED` (the input) or 429 `RATE_LIMITED` (with `reason`).
   */
  async start(start: InvocationStartInput, options?: RequestOptions): Promise<ApiResult<InvocationStart>> {
    if (start === null || typeof start !== 'object') throw notSent('start must be an object.');
    const { grant, origin, requestId, input } = start;
    if (typeof grant !== 'string' || !startGrantSecretPattern.test(grant))
      throw notSent('grant must be a start grant secret (sess_gr_…), as issueGrant returned it.');
    if (typeof origin !== 'string' || origin.length > 300 || !ORIGIN.test(origin))
      throw notSent("origin must be the grant's audience: an exact https origin.");
    if (typeof requestId !== 'string' || !REQUEST_ID.test(requestId))
      throw notSent('requestId must be 16 to 64 letters, digits, - or _, made once for this start.');
    if (input === null || typeof input !== 'object' || Array.isArray(input))
      throw notSent('input must be a JSON object.');
    const result = await this.#transport.request(
      {
        name: 'invocations.start',
        method: 'POST',
        path: '/v1/invocations',
        // Serialized once, before anything is sent: every attempt carries these exact bytes.
        body: { request_id: requestId, input },
        status: [201, 200],
        // Sess replays the same grant and request_id, so a retried attempt can never start twice.
        retry: 'safe',
        bearer: grant,
        origin,
        rejects: {
          409: ['TARGET_VERSION_CONFLICT'],
          // Admission refused it under a limit: nothing was admitted.
          429: ['RATE_LIMITED'],
        },
        refusals: {
          '409 IDEMPOTENCY_CONFLICT':
            'This requestId was already used with a different input, so nothing was started. Resend the original input with it, or make a new requestId for a new start.',
          '409 TARGET_VERSION_CONFLICT':
            'The agent changed after this grant was issued, so nothing was started. Issue a new grant to start it.',
        },
        // A body that does not match leaves the outcome unknown (never a refusal): resend it.
        parse: (value) => decodeStart(value, requestId),
      },
      requestOptions(options),
    );
    return { data: started(result.data, result.meta.status), meta: result.meta };
  }

  /** Reads a run with its participant credential: its status and, once it completed, its result. */
  async retrieve(
    invocation: string,
    participantCredential: string,
    options?: RequestOptions,
  ): Promise<ApiResult<Invocation>> {
    const segment = invocationId(invocation);
    const bearer = participant(participantCredential);
    return this.#transport.request(
      {
        name: 'invocations.retrieve',
        method: 'GET',
        path: `/v1/invocations/${segment}`,
        status: 200,
        retry: 'safe',
        bearer,
        parse: (value) => decodeInvocation(value, invocation),
      },
      requestOptions(options),
    );
  }

  /**
   * Checks a run without its result, with its participant credential: its status, and whether
   * `retrieve` would return a result now. A run that is `dispatched` was sent to the agent; it does
   * not say whether a participant has answered. A run started at an agent's address also has
   * `exchange`, without its link: give this its `run.invocationId` and `run.credential`. It calls the
   * status route alone: on a Sess server that does not offer it the error's code is
   * `STATUS_NOT_SERVED`, and the run is not read instead.
   */
  async retrieveStatus(
    invocation: string,
    participantCredential: string,
    options?: RequestOptions,
  ): Promise<ApiResult<InvocationStatus>> {
    const segment = invocationId(invocation);
    const bearer = participant(participantCredential);
    return statusCheck(
      this.#transport.request(
        {
          name: 'invocations.retrieveStatus',
          method: 'GET',
          path: `/v1/invocations/${segment}/status`,
          status: 200,
          retry: 'safe',
          bearer,
          parse: (value) => decodeInvocationStatus(value, invocation),
        },
        requestOptions(options),
      ),
      // With the route, an unknown run or credential is 404 NOT_FOUND. Without it, Sess takes the
      // credential for an API key and refuses it.
      '401 UNAUTHORIZED',
    );
  }

  /**
   * Cancels a run that is still going, with its participant credential. A run not yet sent is never
   * sent. Safe to repeat. A run that already ended otherwise is a 409 `INVOCATION_TERMINAL`.
   */
  async cancel(
    invocation: string,
    participantCredential: string,
    options?: RequestOptions,
  ): Promise<ApiResult<Invocation>> {
    const segment = invocationId(invocation);
    const bearer = participant(participantCredential);
    return this.#transport.request(
      {
        name: 'invocations.cancel',
        method: 'POST',
        path: `/v1/invocations/${segment}/cancel`,
        status: 200,
        retry: 'safe',
        bearer,
        rejects: { 409: ['INVOCATION_TERMINAL'] },
        parse: (value) => decodeInvocation(value, invocation),
      },
      requestOptions(options),
    );
  }
}
