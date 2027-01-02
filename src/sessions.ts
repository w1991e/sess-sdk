import { SessError } from './errors.js';
import { Transport, pathSegment } from './transport.js';
import {
  decodeCreate,
  decodeDeliveries,
  decodeEvents,
  decodeSession,
  decodeSessionStatus,
  decodeSurface,
  decodeWritten,
  decodeRedelivery,
  decodeExportedBundle,
} from './internal/decode.js';
import { boundedNumber } from './internal/time.js';
import { waitForResponse } from './polling.js';
import { statusCheck } from './status.js';
import type {
  ApiResult,
  CompleteOptions,
  CompleteSessionRequest,
  CreateSessionRequest,
  CreateSessionResponse,
  Deliveries,
  InteractiveSession,
  MutationOptions,
  PublishSessionRequest,
  RequestOptions,
  Session,
  SessionEvents,
  SessionStatus,
  SurfaceRevision,
  VersionedResult,
  WaitOptions,
  WaitResult,
  WrittenSession,
  RedeliverResponse,
  ExportedDecisionBundle,
} from './types.js';

function mutationIdentity(options: MutationOptions): {
  ifMatch: string;
  idempotencyKey?: string;
  requestOptions: RequestOptions;
} {
  const source = options ?? ({} as MutationOptions);
  if (typeof source !== 'object' || Array.isArray(source))
    throw new SessError('configuration', 'Mutation options must be an object.', { outcome: 'not_sent' });
  // Inspect the two replay identity fields before spreading/accessing caller options.
  // Accessor or inherited identities are not immutable primitive options.
  for (const name of ['ifMatch', 'idempotencyKey'] as const) {
    const descriptor = Object.getOwnPropertyDescriptor(source, name);
    if (
      (name in source && !descriptor) ||
      (descriptor && !('value' in descriptor)) ||
      (name === 'idempotencyKey' && descriptor && typeof descriptor.value !== 'string')
    )
      throw new SessError(
        'configuration',
        'Mutation identity options must be primitive string data properties.',
        { outcome: 'not_sent' },
      );
  }
  const { ifMatch, idempotencyKey, ...requestOptions } = source;
  return { ifMatch, idempotencyKey, requestOptions };
}

/**
 * The completion's body: `{ result }` when a result is given, otherwise none. The result is part
 * of the replay identity, so it is read like the identity fields: an own data property, never an
 * accessor or an inherited value. An explicit `undefined` is no result. Its contents are Sess's to
 * check (a value over its limit is a 400 INVALID_SCHEMA naming the field). The identity is taken
 * from the caller's own options, by mutationIdentity, before anything is copied: a result never
 * changes how `ifMatch` and `idempotencyKey` are checked or read.
 */
function completion(options: CompleteOptions): {
  body?: CompleteSessionRequest;
  ifMatch: string;
  idempotencyKey?: string;
  requestOptions: RequestOptions;
} {
  let body: CompleteSessionRequest | undefined;
  if (options !== null && typeof options === 'object' && !Array.isArray(options)) {
    const descriptor = Object.getOwnPropertyDescriptor(options, 'result');
    if (('result' in options && !descriptor) || (descriptor && !('value' in descriptor)))
      throw new SessError('configuration', 'Request must contain ordinary JSON values without coercion.', {
        code: 'INVALID_JSON',
        outcome: 'not_sent',
      });
    if (descriptor && descriptor.value !== undefined)
      body = { result: descriptor.value as CompleteSessionRequest['result'] };
  }
  const { ifMatch, idempotencyKey, requestOptions } = mutationIdentity(options);
  delete (requestOptions as { result?: unknown }).result;
  return { ...(body !== undefined ? { body } : {}), ifMatch, idempotencyKey, requestOptions };
}

export class Sessions {
  #transport: Transport;
  constructor(transport: Transport) {
    this.#transport = transport;
  }

  /** Creates once. A lost reply may mean creation succeeded; no retry is safe. */
  create(
    body: CreateSessionRequest,
    options: RequestOptions = {},
  ): Promise<VersionedResult<CreateSessionResponse>> {
    if ('idempotencyKey' in options || 'ifMatch' in options)
      return Promise.reject(
        new SessError('configuration', 'Session creation does not support idempotency keys or If-Match.', {
          outcome: 'not_sent',
        }),
      );
    // The floor is fixed; the ceiling is the plan's, checked by the runtime.
    const expiresIn = (body as { expires_in?: unknown } | null)?.expires_in;
    if (
      expiresIn !== undefined &&
      (typeof expiresIn !== 'number' || !Number.isSafeInteger(expiresIn) || expiresIn < 30)
    )
      return Promise.reject(
        new SessError('configuration', 'expires_in must be a whole number of seconds, at least 30.', {
          outcome: 'not_sent',
        }),
      );
    return this.#transport.request(
      {
        name: 'sessions.create',
        method: 'POST',
        path: '/v1/sessions',
        body,
        status: 201,
        versioned: true,
        retry: 'never',
        parse: (value) => decodeCreate(value, this.#transport.allowInsecureLocalhost),
      },
      options,
    ) as Promise<VersionedResult<CreateSessionResponse>>;
  }
  retrieve(id: string, options?: RequestOptions): Promise<VersionedResult<Session>> {
    return this.#transport.request(
      {
        name: 'sessions.retrieve',
        method: 'GET',
        path: `/v1/sessions/${pathSegment(id)}`,
        status: 200,
        versioned: true,
        retry: 'safe',
        parse: (value) => decodeSession(value, id),
      },
      options,
    ) as Promise<VersionedResult<Session>>;
  }
  /**
   * Checks where a Session stands without its answers: its status, its current revision, the latest
   * revision answered and its link's state. No answer, result, receipt or link is returned and
   * nothing is marked retrieved, so it can be repeated. It calls the status route alone: on a Sess
   * server that does not offer it the error's code is `STATUS_NOT_SERVED`, and no Session is
   * read instead.
   */
  retrieveStatus(id: string, options?: RequestOptions): Promise<ApiResult<SessionStatus>> {
    return statusCheck(
      this.#transport.request(
        {
          name: 'sessions.retrieveStatus',
          method: 'GET',
          path: `/v1/sessions/${pathSegment(id)}/status`,
          status: 200,
          retry: 'safe',
          parse: (value) => decodeSessionStatus(value, id),
        },
        options,
      ),
      // With the route, an unknown Session is SESSION_NOT_FOUND; NOT_FOUND is the route itself.
      '404 NOT_FOUND',
    );
  }
  /**
   * Full next interaction, with the original concurrency and replay identity. When it returns, the
   * page is published: `data` is the Session or, where this SDK cannot read what Sess returned in
   * full, a `WrittenSession` with its revision. Do not publish again.
   */
  async publish(
    id: string,
    body: PublishSessionRequest,
    options: MutationOptions,
  ): Promise<VersionedResult<InteractiveSession | (WrittenSession & { status: 'active' })>> {
    const { ifMatch, idempotencyKey, requestOptions } = mutationIdentity(options);
    return this.#transport.request(
      {
        name: 'sessions.publish',
        method: 'PATCH',
        path: `/v1/sessions/${pathSegment(id)}`,
        body,
        ifMatch,
        idempotencyKey,
        status: 200,
        versioned: true,
        retry: 'mutation',
        parse: (value) => decodeWritten(value, id, 'active'),
      },
      requestOptions,
    ) as Promise<VersionedResult<InteractiveSession | (WrittenSession & { status: 'active' })>>;
  }
  /**
   * Completes the Session: it takes no more answers or revisions. With `result`, the agent's one
   * short result is the body and part of the replay identity; without it no body is sent. When it
   * returns, the Session is completed, and `data` is as `publish` gives it.
   */
  async complete(
    id: string,
    options: CompleteOptions,
  ): Promise<VersionedResult<InteractiveSession | (WrittenSession & { status: 'completed' })>> {
    const { body, ifMatch, idempotencyKey, requestOptions } = completion(options);
    return this.#transport.request(
      {
        name: 'sessions.complete',
        method: 'POST',
        path: `/v1/sessions/${pathSegment(id)}/complete`,
        ...(body !== undefined ? { body } : {}),
        ifMatch,
        idempotencyKey,
        status: 200,
        versioned: true,
        retry: 'mutation',
        parse: (value) => decodeWritten(value, id, 'completed'),
      },
      requestOptions,
    ) as Promise<VersionedResult<InteractiveSession | (WrittenSession & { status: 'completed' })>>;
  }
  listEvents(id: string, options?: RequestOptions): Promise<ApiResult<SessionEvents>> {
    return this.#transport.request(
      {
        name: 'sessions.listEvents',
        method: 'GET',
        path: `/v1/sessions/${pathSegment(id)}/events`,
        status: 200,
        retry: 'safe',
        parse: (value) => decodeEvents(value, id),
      },
      options,
    );
  }
  retrieveSurface(
    id: string,
    revision: number,
    options?: RequestOptions,
  ): Promise<ApiResult<SurfaceRevision>> {
    boundedNumber(revision, 0, 'revision');
    return this.#transport.request(
      {
        name: 'sessions.retrieveSurface',
        method: 'GET',
        path: `/v1/sessions/${pathSegment(id)}/surfaces/${revision}`,
        status: 200,
        retry: 'safe',
        parse: (value) => decodeSurface(value, id, revision),
      },
      options,
    );
  }
  listDeliveries(id: string, options?: RequestOptions): Promise<ApiResult<Deliveries>> {
    return this.#transport.request(
      {
        name: 'sessions.listDeliveries',
        method: 'GET',
        path: `/v1/sessions/${pathSegment(id)}/deliveries`,
        status: 200,
        retry: 'safe',
        parse: (value) => decodeDeliveries(value, id),
      },
      options,
    );
  }
  redeliverEvent(
    id: string,
    eventId: string,
    options?: RequestOptions,
  ): Promise<ApiResult<RedeliverResponse>> {
    return this.#transport.request(
      {
        name: 'sessions.redeliverEvent',
        method: 'POST',
        path: `/v1/sessions/${pathSegment(id)}/events/${pathSegment(eventId)}/redeliver`,
        status: 202,
        retry: 'never',
        parse: (value) => decodeRedelivery(value, eventId),
      },
      options,
    );
  }
  /**
   * Exports one accepted answer as a decision bundle: its receipt exactly as issued, what was asked
   * on that revision, the accepted answer, and the public key its receipt names, if it is in Sess's
   * published key set. A read with your API key; nothing else in the SDK calls it. It returns the
   * bundle exactly as Sess sent it, once its shape and version match the API this SDK supports
   * (otherwise `INVALID_RESPONSE`); its signature, content and context are not checked until you
   * verify it with `verifyDecisionBundle` from `@sess.si/sdk/receipts`, with keys you trust, never
   * the bundle's own. Sess refuses with 404 (`SESSION_NOT_FOUND` or `NOT_FOUND`) when your
   * workspace has no such Session, the Session has no such accepted answer with a receipt, or its
   * content was deleted; 409 `EVIDENCE_RESTRICTED` while the receipt is restricted; and 410
   * `EVIDENCE_DELETED` once it was deleted.
   */
  exportDecisionBundle(
    id: string,
    eventId: string,
    options?: RequestOptions,
  ): Promise<ApiResult<ExportedDecisionBundle>> {
    return this.#transport.request(
      {
        name: 'sessions.exportDecisionBundle',
        method: 'GET',
        path: `/v1/sessions/${pathSegment(id)}/events/${pathSegment(eventId)}/bundle`,
        status: 200,
        retry: 'safe',
        parse: (value) => decodeExportedBundle(value),
      },
      options,
    );
  }
  /** Read-only, restartable wait for exactly one immutable revision. */
  waitForResponse(id: string, options: WaitOptions): Promise<WaitResult> {
    return waitForResponse(
      (requestOptions) => this.retrieve(id, requestOptions),
      id,
      options,
      this.#transport.operationTimeoutMs,
    );
  }
}
