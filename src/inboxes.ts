import { randomUUID } from 'node:crypto';
import { SessError } from './errors.js';
import { Transport, pathSegment } from './transport.js';
import { compileAsk, type AskField } from './ask.js';
import { pageQuery } from './asks.js';
import {
  decodeAddressNames,
  decodeInbox,
  decodeInboxAck,
  decodeInboxAnswers,
  decodeInboxList,
  decodeInboxStatus,
} from './internal/decode.js';
import { inboxResolutionOf } from './internal/inbox-resolution.js';
import type {
  AddressNames,
  ApiResult,
  CreateInboxRequest,
  Inbox,
  InboxAckResponse,
  InboxAnswers,
  InboxList,
  InboxStatus,
  RequestOptions,
} from './types.js';

/**
 * An inbox's name and its one question, in the shape of `sess.ask`: a question plus typed fields.
 * The question cannot be changed later; it is also the inbox's title, which its page shows and
 * each receipt names.
 */
export interface InboxInput<F extends readonly AskField[] = readonly AskField[]> {
  /**
   * The public name of the address: letters, digits and single hyphens, starting with a letter.
   * 6 to 40 characters, or 5 with a paid plan; hyphens are not counted. Capitals and hyphens make
   * no difference to who holds a name. Once anyone has used the address, the name is never given
   * to another workspace. Check it first with `sess.inbox.checkNames`.
   */
  readonly name: string;
  /**
   * The page's heading: a question or a task, about 40 characters; at most 60.
   * Example: `What should we go over on Friday?`
   */
  readonly question: string;
  /** Optional plain-text context shown above the fields, at most 4,000 characters. */
  readonly details?: string;
  /** One to twelve fields with unique names. They cannot be changed after the inbox is created. */
  readonly fields: F;
  /** A button: a verb, 1–3 words; at most 16. Default `Send`. */
  readonly submit_label?: string;
  /** True: the address admits visitors at once. Default false (paused); `share` opens it. */
  readonly shared?: boolean;
}

/** Creating an inbox: the ordinary request options, and its replay identity. */
export interface InboxCreateOptions extends RequestOptions {
  /**
   * Advanced: the create's Idempotency-Key (1–128 letters, digits, `_`, `.`, `:` or `-`). The SDK
   * makes one for every call and retries with it; pass your own to repeat a create whose outcome
   * you could not tell: the same key and body return the inbox it created, not a second one.
   */
  idempotencyKey?: string;
}
/** One page of this workspace's inboxes. */
export interface InboxListOptions extends RequestOptions {
  /** The `next_cursor` of the page before. */
  cursor?: string;
  /** Inboxes per page, 1–100 (default 100). */
  limit?: number;
}
/** One page of the answers sent to an inbox. */
export interface InboxReadOptions extends RequestOptions {
  /** `unacknowledged`, the default: the answers not yet marked read. `all`: every answer still held. */
  view?: 'unacknowledged' | 'all';
  /** The `next_cursor` of the page before. */
  cursor?: string;
  /** Answers per page, 1–100 (default 50). */
  limit?: number;
}

/**
 * Advanced: a single-inbox operation with `{ withMeta: true }` returns `{ data, meta }`
 * instead of the bare inbox; `meta.inboxResolution` is how Sess's resolver holds its address, when
 * Sess sent it. A connector uses it to recognise its own addresses before it reads one.
 */
export interface WithMeta {
  withMeta: true;
}

/** `sess.inbox`: create an inbox by calling it, and manage and read one with its methods. */
export interface InboxResource {
  /**
   * Creates an inbox: a permanent address that asks one question and collects answers.
   * Returns the inbox with its address.
   */
  <const F extends readonly AskField[]>(
    input: InboxInput<F>,
    options: InboxCreateOptions & WithMeta,
  ): Promise<ApiResult<Inbox>>;
  <const F extends readonly AskField[]>(input: InboxInput<F>, options?: InboxCreateOptions): Promise<Inbox>;
  /** Lists this workspace's inboxes. */
  list(options?: InboxListOptions): Promise<InboxList>;
  /**
   * Reads one inbox by its ID or its name: its address, its question, whether it is active, paused
   * or retired, and its limits.
   */
  retrieve(inbox: string, options: RequestOptions & WithMeta): Promise<ApiResult<Inbox>>;
  retrieve(inbox: string, options?: RequestOptions): Promise<Inbox>;
  /**
   * Checks whether an answer waits at an inbox, by its ID or its name, without reading one: its
   * status, and whether an answer is not yet marked read. It returns no answer, marks none read or
   * retrieved and calls the status route alone. A 404 `NOT_FOUND` is an inbox your workspace does not
   * have, or a Sess server that does not offer this check (it answers both alike).
   */
  retrieveStatus(inbox: string, options?: RequestOptions): Promise<InboxStatus>;
  /**
   * Reads the answers sent to an inbox, a page at a time. Reading consumes nothing: an answer comes
   * back until you mark it read, and after that with `view: 'all'`.
   *
   * It does not check receipts: verify each answer with sess.receipts.verifyResponse before you use it.
   */
  read(inbox: string, options?: InboxReadOptions): Promise<InboxAnswers>;
  /**
   * Marks answers read by their event IDs. Safe to repeat. Nothing is deleted, and no answer is kept
   * longer for it.
   */
  ack(inbox: string, eventIds: readonly string[], options?: RequestOptions): Promise<InboxAckResponse>;
  /** Opens the address to visitors. */
  share(inbox: string, options: RequestOptions & WithMeta): Promise<ApiResult<Inbox>>;
  share(inbox: string, options?: RequestOptions): Promise<Inbox>;
  /** Closes the address to new visitors; the inbox keeps what it has. */
  pause(inbox: string, options: RequestOptions & WithMeta): Promise<ApiResult<Inbox>>;
  pause(inbox: string, options?: RequestOptions): Promise<Inbox>;
  /**
   * Closes the inbox for good and frees a place on your plan: it cannot be shared again. Its name
   * stays taken, so a new inbox needs another available name. To use the address again later,
   * pause instead.
   */
  retire(inbox: string, options: RequestOptions & WithMeta): Promise<ApiResult<Inbox>>;
  retire(inbox: string, options?: RequestOptions): Promise<Inbox>;
  /**
   * Checks up to five address names in one call, before you create an inbox or register an agent.
   * It claims nothing. For each name it says whether it is free; when it is not and the reason is
   * Sess's own, it says which. It never says who holds a name.
   */
  checkNames(names: readonly string[], options?: RequestOptions): Promise<AddressNames>;
}

/** The most event IDs one acknowledgment names, and the most names one check asks about. */
export const INBOX_LIMITS = Object.freeze({ ackEventIds: 100, checkNames: 5, name: 64 });

const EVENT_ID = /^evt_[0-9A-HJKMNP-TV-Z]{26}$/;
/** An inbox's ID or its name, as one path segment: Sess judges the name. */
const SELECTOR = /^[A-Za-z0-9_-]{1,64}$/;
/** One name to check: printable, no space and no comma (the query separates names with commas). */
const CHECKED_NAME = /^[\x21-\x2b\x2d-\x7e]{1,64}$/;

function notSent(message: string): SessError {
  return new SessError('configuration', message, { outcome: 'not_sent' });
}
function selector(value: unknown): string {
  if (typeof value !== 'string' || !SELECTOR.test(value))
    throw notSent('inbox must be an inbox ID (tgt_…) or its name: letters, digits and hyphens.');
  return pathSegment(value);
}
function requestOptions<T extends RequestOptions>(
  options: T | undefined,
  own: readonly string[],
): RequestOptions {
  if (options !== undefined && (options === null || typeof options !== 'object'))
    throw notSent('options must be an object.');
  const out: Record<string, unknown> = { ...options };
  for (const key of own) delete out[key];
  return out as RequestOptions;
}

/** The create body, checked locally before anything is sent: the question as `sess.ask` checks it. */
function createBody(input: unknown): CreateInboxRequest {
  if (input === null || typeof input !== 'object' || Array.isArray(input))
    throw notSent('sess.inbox takes an object: a name and one question.');
  const raw = input as Record<string, unknown>;
  for (const key of Object.keys(raw))
    if (!['name', 'question', 'details', 'fields', 'submit_label', 'shared'].includes(key))
      throw notSent(`sess.inbox does not take ${JSON.stringify(key).slice(0, 80)}.`);
  const { name, shared } = raw;
  if (typeof name !== 'string' || !/^[\x21-\x7e]{1,64}$/.test(name))
    throw notSent('name must be 1 to 64 letters, digits and hyphens.');
  if (shared !== undefined && typeof shared !== 'boolean') throw notSent('shared must be a boolean.');
  const question: Record<string, unknown> = {};
  for (const key of ['question', 'details', 'fields', 'submit_label'])
    if (raw[key] !== undefined) question[key] = raw[key];
  const { interaction } = compileAsk(question);
  return {
    name,
    interaction: interaction as CreateInboxRequest['interaction'],
    ...(shared !== undefined ? { shared } : {}),
  };
}

/** Internal: builds `sess.inbox` over the client's transport. */
export function createInboxResource(transport: Transport): InboxResource {
  const insecure = transport.allowInsecureLocalhost;
  const inbox = (route: string, path: string, method: 'GET' | 'PATCH' | 'POST', body?: unknown) => ({
    name: route,
    method,
    path,
    ...(body !== undefined ? { body } : {}),
    status: 200,
    retry: 'safe' as const,
    relayMessage: true,
  });
  /**
   * With `{ withMeta: true }` the single-inbox result is `{ data, meta }`, and `meta` carries
   * the checked Sess-Inbox-Resolution (inbox-resolution.ts) when Sess sent it; without, the bare
   * inbox exactly as before, and the field is not read at all.
   */
  const withMeta = (options: unknown): boolean => {
    const asked = (options as { withMeta?: unknown } | undefined)?.withMeta;
    if (asked !== undefined && asked !== true) throw notSent('withMeta must be true when given.');
    return asked === true;
  };
  const resolution = (wanted: boolean, selected?: string) =>
    wanted
      ? {
          responseMeta: (get: (name: 'sess-inbox-resolution') => string | null, data: Inbox) => {
            const r = inboxResolutionOf(get('sess-inbox-resolution'), data, selected);
            return r === undefined ? {} : { inboxResolution: r };
          },
        }
      : {};
  const single = (result: ApiResult<Inbox>, wanted: boolean): Inbox | ApiResult<Inbox> =>
    wanted ? { data: result.data, meta: result.meta } : result.data;

  const sharing = (id: unknown, shared: boolean, options?: RequestOptions) =>
    (async () => {
      const segment = selector(id);
      const wanted = withMeta(options);
      const result = await transport.request(
        {
          ...inbox('inboxes.update', `/v1/inboxes/${segment}`, 'PATCH', { shared }),
          parse: (value: unknown) => decodeInbox(value, id as string, insecure),
          ...resolution(wanted, id as string),
        },
        requestOptions(options, ['withMeta']),
      );
      return single(result, wanted);
    })();

  const create = (input: unknown, options?: InboxCreateOptions): Promise<Inbox | ApiResult<Inbox>> =>
    (async () => {
      const body = createBody(input);
      const wanted = withMeta(options);
      const key = options?.idempotencyKey ?? randomUUID();
      const result = await transport.request(
        {
          name: 'inboxes.create',
          method: 'POST',
          path: '/v1/inboxes',
          body,
          status: 201,
          // Every attempt carries the same Idempotency-Key, so a retried attempt replays the first.
          retry: 'safe',
          idempotencyKey: key,
          relayMessage: true,
          // Definite refusals: nothing was created (a name Sess cannot give, a name in use, too
          // many new inboxes in 10 minutes).
          rejects: { 400: ['VALIDATION_FAILED'], 409: ['TARGET_NAME_TAKEN'], 429: ['RATE_LIMITED'] },
          parse: (value) => decodeInbox(value, undefined, insecure),
          // A field that fails its check after a 201 leaves the create's outcome unknown (never a
          // refusal): the same key and body recover the inbox it made.
          ...resolution(wanted),
        },
        requestOptions(options, ['idempotencyKey', 'withMeta']),
      );
      return single(result, wanted);
    })();

  const resource = Object.assign(create, {
    list: (options?: InboxListOptions) =>
      (async () => {
        const query = pageQuery(options ?? {});
        const result = await transport.request(
          {
            ...inbox('inboxes.list', '/v1/inboxes', 'GET'),
            ...(query ? { query } : {}),
            parse: (value: unknown) => decodeInboxList(value, insecure),
          },
          requestOptions(options, ['cursor', 'limit']),
        );
        return result.data;
      })(),
    retrieve: (id: string, options?: RequestOptions) =>
      (async () => {
        const segment = selector(id);
        const wanted = withMeta(options);
        const result = await transport.request(
          {
            ...inbox('inboxes.retrieve', `/v1/inboxes/${segment}`, 'GET'),
            parse: (value: unknown) => decodeInbox(value, id, insecure),
            ...resolution(wanted, id),
          },
          requestOptions(options, ['withMeta']),
        );
        return single(result, wanted);
      })(),
    retrieveStatus: (id: string, options?: RequestOptions) =>
      (async () => {
        const segment = selector(id);
        const result = await transport.request(
          {
            name: 'inboxes.retrieveStatus',
            method: 'GET',
            path: `/v1/inboxes/${segment}/status`,
            status: 200,
            retry: 'safe',
            refusals: {
              '404 NOT_FOUND':
                'Either your workspace has no inbox with this ID or name, or this Sess server does not offer status checks. Nothing else was read.',
            },
            parse: (value) => decodeInboxStatus(value, id),
          },
          requestOptions(options, []),
        );
        return result.data;
      })(),
    read: (id: string, options?: InboxReadOptions) =>
      (async () => {
        const segment = selector(id);
        const view = options?.view ?? 'unacknowledged';
        if (view !== 'unacknowledged' && view !== 'all')
          throw notSent("view must be 'unacknowledged' or 'all'.");
        const query = { view, ...pageQuery(options ?? {}) };
        const result = await transport.request(
          {
            ...inbox('inboxes.read', `/v1/inboxes/${segment}/submissions`, 'GET'),
            query,
            parse: (value: unknown) => decodeInboxAnswers(value, id, view),
          },
          requestOptions(options, ['view', 'cursor', 'limit']),
        );
        return result.data;
      })(),
    ack: (id: string, eventIds: readonly string[], options?: RequestOptions) =>
      (async () => {
        const segment = selector(id);
        // Exact event IDs only, never a range: each one names one answer.
        if (
          !Array.isArray(eventIds) ||
          eventIds.length < 1 ||
          eventIds.length > INBOX_LIMITS.ackEventIds ||
          eventIds.some((e) => typeof e !== 'string' || !EVENT_ID.test(e)) ||
          new Set(eventIds).size !== eventIds.length
        )
          throw notSent(
            `eventIds must be 1 to ${INBOX_LIMITS.ackEventIds} different event IDs (evt_…), as the read returned them.`,
          );
        const ids = [...eventIds];
        const result = await transport.request(
          {
            ...inbox('inboxes.ack', `/v1/inboxes/${segment}/acknowledgments`, 'POST', { event_ids: ids }),
            parse: (value: unknown) => decodeInboxAck(value, ids),
          },
          requestOptions(options, []),
        );
        return result.data;
      })(),
    share: (id: string, options?: RequestOptions) => sharing(id, true, options),
    pause: (id: string, options?: RequestOptions) => sharing(id, false, options),
    retire: (id: string, options?: RequestOptions) =>
      (async () => {
        const segment = selector(id);
        const wanted = withMeta(options);
        const result = await transport.request(
          {
            ...inbox('inboxes.retire', `/v1/inboxes/${segment}/retire`, 'POST'),
            parse: (value: unknown) => decodeInbox(value, id, insecure),
            ...resolution(wanted, id),
          },
          requestOptions(options, ['withMeta']),
        );
        if (result.data.status !== 'retired')
          throw new SessError('protocol', 'The response does not match the Sess API this SDK supports.', {
            code: 'INVALID_RESPONSE',
          });
        return single(result, wanted);
      })(),
    checkNames: (names: readonly string[], options?: RequestOptions) =>
      (async () => {
        if (
          !Array.isArray(names) ||
          names.length < 1 ||
          names.length > INBOX_LIMITS.checkNames ||
          names.some((n) => typeof n !== 'string' || !CHECKED_NAME.test(n))
        )
          throw notSent(
            `names must be 1 to ${INBOX_LIMITS.checkNames} names, each without spaces or commas, at most ${INBOX_LIMITS.name} characters.`,
          );
        const asked = [...names];
        const result = await transport.request(
          {
            name: 'addressNames.check',
            method: 'GET',
            path: '/v1/address-names',
            query: { names: asked.join(',') },
            status: 200,
            retry: 'safe',
            relayMessage: true,
            // Every call counts toward the minute's checks, so a refusal is never retried here.
            rejects: { 429: ['RATE_LIMITED'] },
            parse: (value) => decodeAddressNames(value, asked),
          },
          requestOptions(options, []),
        );
        return result.data;
      })(),
  });
  return Object.freeze(resource) as InboxResource;
}
