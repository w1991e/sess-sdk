// A connection never opens or answers an address it made itself: a private link, a group Ask's link,
// an inbox's address and, since it is remembered when sess_agent shares it, an agent's public address.
// Every call goes through the tools, on the local profile store and on the hosted composition over
// HTTP. No network: the links, the agents' addresses and Sess's API are fakes.
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { Sess, SessError, type SessOptions } from '@sess.si/sdk';
import { afterEach, describe, expect, it } from 'vitest';
import { AGENTS_SCOPE, AGENT_MESSAGES } from '../src/agent-words.js';
import { sdkAgentOperations } from '../src/agent-sdk.js';
import type { AgentOperations, TargetApi } from '../src/agents.js';
import {
  ProfileAnswerStore,
  ownFamilyDigest,
  ownLinkDigest,
  type AnswerStore,
  type OwnLinkRecord,
} from '../src/answer-store.js';
import { rememberOwnLink, type LinkOperations } from '../src/answer.js';
import { ANSWER_MESSAGES, ANSWER_SCOPE } from '../src/answer-words.js';
import { AdapterError } from '../src/errors.js';
import { INBOX_NOT_REMEMBERED_LINE, type SessClient } from '../src/operations.js';
import { createSessMcpServer } from '../src/server.js';
import { ProfileHandleStore } from '../src/store.js';
import { FakeAgentAddress, MemoryAnswerBackend } from './answer-fakes.js';
import { API_KEY, FakeSess, ORIGIN, ROUND_1, tempDir } from './helpers.js';
import { PRINCIPALS, SCOPE, legacyV1Client, startHttp } from './http-helpers.js';

const ASK_LINK = `https://sess.test/n/${'k'.repeat(22)}`;
const INBOX = 'https://sess.test/a/chemistry-4b';
const AGENT = `tgt_${'0'.repeat(25)}2`;
const nameOf = (address: FakeAgentAddress) => new URL(address.href).pathname.slice('/a/'.length);
/** A public address at `name`, a fixed name so that its other spellings can be written out. */
const addressAt = (name: string) =>
  Object.assign(new FakeAgentAddress(), { href: `https://sess.test/a/${name}` });

/** What each step does, in order: the store's reserve, mark and release, and Sess's share. */
type Log = string[];

/** One reply of Sess's API on the wire. */
type Reply = () => Promise<Response>;
const lostReply: Reply = () => Promise.reject(new TypeError('connection reset'));
const noReply: Reply = () => new Promise(() => undefined);
const replied =
  (status: number, code?: string): Reply =>
  async () =>
    Response.json(code ? { error: { code } } : {}, { status });

/** One workspace on Sess: one verified agent that needs no input, and the addresses it is shared at. */
class World {
  readonly first = addressAt('weekend-planner');
  /** The same agent, at the same version, once its owner shares it under this other name. */
  readonly renamed = Object.assign(addressAt('garden-planner'), { shared: false });
  /** Someone else's agent. */
  readonly other = addressAt('museum-guide');
  /** Someone else's agent, at the first address's name with its hyphen moved. */
  readonly moved = addressAt('week-endplanner');
  readonly privateLink = `https://sess.test/s/${'p'.repeat(43)}`;
  readonly log: Log = [];
  /** Requests about a link that is no agent's: none may ever leave for an own link. */
  otherReads = 0;
  otherSends = 0;
  /**
   * The next share: refused, never sent, applied with its reply lost, or not applied with an error
   * that does not say so.
   */
  nextShare: 'refused' | 'refused_otherwise' | 'not_sent' | 'lost' | 'failed' | undefined;
  /** When set, a share goes through the real SDK, which gets these replies, one per attempt. */
  wire: readonly Reply[] | undefined;
  readonly agent: TargetApi = {
    id: AGENT,
    endpoint: 'https://agent.example/run',
    version: this.first.revision,
    capability: { name: 'weekend', version: '1', input_schema: { type: 'object' } },
    grant: { audiences: ['https://sess.test'], lifetime_seconds: 3600 },
    budget: { max_concurrent: 2, max_starts_per_day: 100 },
    enabled: true,
    verification: {
      status: 'verified',
      token: 'publishable-challenge-text',
      well_known_url: 'https://agent.example/.well-known/sess-target.json',
      verified_at: '2026-12-01T00:00:00.000Z',
      expires_at: '2027-12-01T00:00:00.000Z',
    },
    counts: { started: 0, completed: 0 },
    sharing: {
      name: null,
      shared: false,
      title: null,
      description: null,
      attribution: null,
      ask_again: false,
      can_start: false,
      missing: [],
    },
    default_expires_in: null,
  };

  runs(): number {
    return this.first.runs.size + this.renamed.runs.size;
  }
  requests(): number[] {
    return [this.first.reads, this.first.starts, this.runs()];
  }

  /** Sess's sharing change: the name (in lower case) moves, the agent's version does not. */
  share(settings: Record<string, unknown>): TargetApi {
    this.log.push('sess:share');
    const failure = this.nextShare;
    this.nextShare = undefined;
    if (failure === 'refused')
      throw new SessError('api', 'Taken.', {
        status: 409,
        code: 'TARGET_NAME_TAKEN',
        outcome: 'rejected',
      });
    if (failure === 'refused_otherwise')
      throw new SessError('api', 'No.', { status: 409, code: 'IDEMPOTENCY_CONFLICT', outcome: 'rejected' });
    if (failure === 'failed') throw new SessError('api', 'Failed.', { status: 503, outcome: 'unknown' });
    if (failure === 'not_sent') throw new SessError('transport', 'not sent', { outcome: 'not_sent' });
    Object.assign(this.agent.sharing, settings, { shared: true, can_start: true });
    this.agent.sharing.name = this.agent.sharing.name!.toLowerCase();
    for (const address of [this.first, this.renamed])
      address.shared = nameOf(address) === this.agent.sharing.name;
    if (failure === 'lost') throw new SessError('unknown_outcome', 'lost', { outcome: 'unknown' });
    return structuredClone(this.agent);
  }

  #agents(): AgentOperations {
    const only = async () => structuredClone(this.agent);
    return {
      list: async () => [await only()],
      retrieve: only,
      register: only,
      update: only,
      verify: only,
      unshare: only,
      share: async (agent, settings) => {
        if (!this.wire) return this.share(settings);
        this.log.push('sess:share');
        const replies = [...this.wire];
        const sess = new Sess({
          apiKey: API_KEY,
          baseUrl: ORIGIN,
          fetch: (() => replies.shift()!()) as typeof fetch,
          timeoutMs: 50,
          maxRetries: replies.length - 1,
        });
        return sdkAgentOperations(sess)!.share(agent, settings);
      },
    };
  }

  client(options: SessOptions): SessClient {
    const fake = Object.assign(new FakeSess(), { humanUrl: this.privateLink });
    const sess = new Sess({ ...options, fetch: fake.fetch as typeof fetch, maxRetries: 0 });
    const inbox = async () => ({
      data: {
        id: `tgt_${'0'.repeat(25)}1`,
        name: 'chemistry-4b',
        address: INBOX,
        status: 'active',
        interaction: {},
        started: 0,
        created_at: '2026-12-14T09:00:00.000Z',
        retired_at: null,
      },
      meta: {
        inboxResolution: {
          version: 1,
          held: '/a/chemistry-4b',
          family: ownLinkDigest('/a/chemistry4b'),
          otherExact: [],
          fallback: true,
        },
      },
    });
    return {
      sessions: sess.sessions,
      receipts: sess.receipts,
      agents: this.#agents(),
      respondents: {
        create: async () => ({
          askId: `ask_01JASK${'0'.repeat(20)}`,
          link: ASK_LINK,
          expiresAt: '2027-12-01T00:00:00.000Z',
          max: 3,
        }),
      },
      inboxes: {
        share: async () => (await inbox()).data,
        resolved: { create: inbox, retrieve: inbox, share: inbox, pause: inbox, retire: inbox },
      },
    } as unknown as SessClient;
  }

  links(): LinkOperations {
    const at = (link: string) =>
      [this.first, this.renamed, this.other, this.moved]
        .find((address) => address.href === link)
        ?.operations();
    const none = this.first.operations();
    return {
      read: async (link) => {
        const address = at(link);
        if (!address) this.otherReads++;
        return (address ?? none).read(link);
      },
      send: async (link, request, secret) => {
        const address = at(link);
        if (!address) this.otherSends++;
        return (address ?? none).send(link, request, secret);
      },
      keep: async (link, secret) => (at(link) ?? none).keep(link, secret),
      check: none.check,
      exchange: async (link, run, apiOrigin) => (at(link) ?? none).exchange!(link, run, apiOrigin),
    };
  }
}

/** `inner` with its own-link calls logged, and its mark failing while `fails()`. */
function recorded(inner: AnswerStore, log: Log, fails: () => boolean): AnswerStore {
  const overrides: Partial<AnswerStore> = {
    reserveOwnLink: async () => {
      const place = await inner.reserveOwnLink();
      log.push('reserve');
      return place;
    },
    releaseOwnLink: async (place) => {
      log.push('release');
      return inner.releaseOwnLink(place);
    },
    markOwnLink: async (record: OwnLinkRecord, place) => {
      log.push(`mark:${record.kind}:${place ? 'reserved' : 'none'}`);
      if (fails()) throw new AdapterError('STATE_STORE_ERROR', 'synthetic');
      return inner.markOwnLink(record, place);
    },
  };
  // Every other member is the store's own, called on the store itself (its private state).
  return new Proxy(inner, {
    get: (target, key) => {
      if (key in overrides) return overrides[key as keyof AnswerStore];
      const value = Reflect.get(target, key, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}

/** One connection's tools: the structured result, or the error's code and message. */
type Call = (name: string, args: Record<string, unknown>) => Promise<any>;
const callOn =
  (client: Client): Call =>
  async (name, args) => {
    const result = await client.callTool({ name, arguments: args });
    if (!result.isError) return result.structuredContent;
    return JSON.parse((result.content as { text: string }[])[0]!.text);
  };

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

interface Opened {
  /** The connection that shares the agent, and its answer store. */
  own: Call;
  store: AnswerStore;
  /** Another connection of the same person. */
  another: Call;
}
interface Options {
  /** At most this many own links remembered. */
  cap?: number;
  fails?: () => boolean;
}

async function local(world: World, { cap, fails = () => false }: Options = {}): Promise<Opened> {
  const connection = async (key: string, log: Log) => {
    const dir = tempDir();
    cleanups.push(dir.cleanup);
    const store = await ProfileHandleStore.open(dir.path, 'default', ORIGIN, key);
    const answers = await ProfileAnswerStore.open(dir.path, 'default', store.binding, undefined, cap);
    const created = createSessMcpServer({
      context: async () => ({
        client: world.client({ apiKey: key, baseUrl: ORIGIN }),
        store,
        maxWaitMs: 0,
        answers: recorded(answers, log, fails),
        links: world.links(),
      }),
      answering: true,
      agents: true,
      diagnostics: () => undefined,
    });
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    await created.connect(serverSide);
    const client = new Client({ name: 'own-address-test', version: '0.0.0' });
    await client.connect(clientSide);
    cleanups.push(() => client.close());
    return { call: callOn(client), answers };
  };
  const own = await connection(API_KEY, world.log);
  const another = await connection('synthetic-owner-key-two', []);
  return { own: own.call, store: own.answers, another: another.call };
}

/** Each connection may manage agents and inboxes and answer links; none may run agents (INVOKE_SCOPE). */
async function hosted(
  world: World,
  { cap, fails = () => false }: Options = {},
): Promise<Opened & { tools: () => Promise<string[]> }> {
  const backend = new MemoryAnswerBackend(cap);
  const stores = new Map<string, AnswerStore>();
  const harness = await startHttp({
    overrides: {
      authenticate: (request) => {
        const token = request.headers.get('authorization')?.replace(/^Bearer /, '');
        const who = token === undefined ? undefined : PRINCIPALS[token];
        if (!who) return undefined;
        const { sessCredential, ...rest } = who;
        return {
          ...rest,
          scopes: [SCOPE, 'sess:inboxes', AGENTS_SCOPE, ANSWER_SCOPE],
          credential: () => sessCredential,
        };
      },
      createClient: (options) => world.client(options),
      createLinks: () => world.links(),
      answerStore: (binding, principal) => {
        const view = backend.view(binding);
        stores.set(principal.grantId, view);
        return recorded(view, principal.grantId === ownGrant ? world.log : [], fails);
      },
    },
  });
  cleanups.push(() => harness.close());
  const connection = async (token: string) => {
    const { client } = await legacyV1Client(harness.url, token);
    cleanups.push(() => client.close());
    return client;
  };
  // Two grants of one person in one workspace, each its own connection.
  const ownGrant = PRINCIPALS['mcp-token-alice']!.grantId;
  const client = await connection('mcp-token-alice');
  const own = callOn(client);
  // Any call opens the grant's store.
  await own('sess_read_agent', { action: 'list' });
  return {
    own,
    store: stores.get(ownGrant)!,
    another: callOn(await connection('mcp-token-alice-host-two')),
    tools: async () => (await client.listTools()).tools.map((tool) => tool.name),
  };
}

const share = (call: Call, name: string) =>
  call('sess_agent', { action: 'share', agent: AGENT, name, title: 'Weekend planner' });
const read = (call: Call, link: string) => call('sess_read_link', { link });
const start = (call: Call, link: string) =>
  call('sess_answer', { link, revision: 3, action: 'start', data: {} });
const said = (r: any): string => (r.error ? `${r.error.code}: ${r.error.message}` : 'done');
/** What the connection is told on the read and then on the answer at `link`. */
const outcome = async (call: Call, link: string) => [
  said(await read(call, link)),
  said(await start(call, link)),
];
const REFUSED = `NOT_ANSWERABLE: ${ANSWER_MESSAGES.ownLink}`;

for (const [composition, open] of [
  ['the local profile store', local],
  ['the hosted composition', hosted],
] as const)
  describe(`a connection at an address it made itself, on ${composition}`, () => {
    it('an agent’s public address it shared with sess_agent is refused on the read and on the answer, before any request; another connection still starts that agent', async () => {
      const world = new World();
      const { own, another } = await open(world);
      expect((await share(own, nameOf(world.first))).error).toBeUndefined();
      expect(world.agent.sharing).toMatchObject({ shared: true, name: 'weekend-planner' });

      expect(await outcome(own, world.first.href)).toEqual([REFUSED, REFUSED]);
      expect(world.requests()).toEqual([0, 0, 0]);

      expect(await outcome(another, world.first.href)).toEqual(['done', 'done']);
      expect(world.requests()).toEqual([1, 1, 1]);
      // And its run changes nothing for the connection that shared it.
      expect(await outcome(own, world.first.href)).toEqual([REFUSED, REFUSED]);
      expect(world.requests()).toEqual([1, 1, 1]);
    });

    it('its private link, its group Ask, its inbox’s address and its agent’s address are refused in the same words, with nothing sent', async () => {
      const world = new World();
      const { own } = await open(world);
      const question = { question: 'Ready?', fields: [{ name: 'note', label: 'Note', type: 'text' }] };
      for (const made of [
        await own('sess_request', { interaction: ROUND_1 }),
        await own('sess_ask', { ...question, respondents: { max: 3 } }),
        await own('sess_inbox', { action: 'share', name: 'chemistry-4b' }),
        await share(own, nameOf(world.first)),
      ])
        expect(made.error).toBeUndefined();
      for (const link of [world.privateLink, ASK_LINK, INBOX, world.first.href])
        expect(await outcome(own, link)).toEqual([REFUSED, REFUSED]);
      expect([world.otherReads, world.otherSends, ...world.requests()]).toEqual([0, 0, 0, 0, 0]);
    });

    it('another agent’s address is still read and started by the connection that shared its own', async () => {
      const world = new World();
      const { own } = await open(world);
      await share(own, nameOf(world.first));
      expect(await outcome(own, world.other.href)).toEqual(['done', 'done']);
      expect([world.other.reads, world.other.starts, world.other.runs.size]).toEqual([1, 1, 1]);
    });

    it('its other spellings are refused too, in capitals, without the hyphen and on the API host; a share in capitals is remembered as Sess holds it', async () => {
      const world = new World();
      const { own } = await open(world);
      expect((await share(own, 'Weekend-Planner')).error).toBeUndefined();
      expect(world.agent.sharing.name).toBe('weekend-planner');
      for (const link of [
        world.first.href,
        'https://sess.test/a/WEEKEND-PLANNER',
        'https://sess.test/a/weekendplanner',
        'https://sess.test/a/WeekendPlanner',
        'https://api.sess.test/a/weekend-planner',
      ])
        expect(await outcome(own, link), link).toEqual([REFUSED, REFUSED]);
      expect([world.otherReads, world.otherSends, ...world.requests()]).toEqual([0, 0, 0, 0, 0]);
    });

    it('COST, not a goal: an address someone else holds at the same name with its hyphen moved is refused as well, since Sess does not say who holds the name’s other spellings', async () => {
      const world = new World();
      const { own, another } = await open(world);
      expect(await outcome(another, world.moved.href)).toEqual(['done', 'done']);
      await share(own, nameOf(world.first));
      expect(await outcome(own, world.moved.href)).toEqual([REFUSED, REFUSED]);
      expect([world.moved.reads, world.moved.starts]).toEqual([1, 1]);
    });

    it('a place is reserved before Sess is asked and the mark settles it; a share at an address already remembered needs none', async () => {
      const world = new World();
      const { own, store } = await open(world, { cap: 1 });
      await share(own, 'weekend-planner');
      expect(world.log.splice(0)).toEqual(['reserve', 'sess:share', 'mark:address:reserved']);
      // The one place is the mark's, and the same share needs no other.
      expect((await share(own, 'weekend-planner')).error).toBeUndefined();
      expect(world.log.splice(0)).toEqual(['sess:share', 'mark:address:none']);

      expect(await store.hasOwnLink(ownLinkDigest('/a/weekend-planner'))).toBe(true);
      const family = await store.ownAddresses(ownFamilyDigest('weekend-planner'));
      expect(family.digestOnly).toBe(false);
      expect(family.marks).toMatchObject([
        { linkDigest: ownLinkDigest('/a/weekend-planner'), otherExact: [], fallback: true },
      ]);
    });

    it('a share without a name (the address it already has) is remembered under the name Sess returns', async () => {
      const world = new World();
      const { own } = await open(world);
      // Shared elsewhere first: this connection knows nothing of the address yet.
      world.share({ name: 'weekend-planner', title: 'Weekend planner' });
      world.log.length = 0;
      const shared = await own('sess_agent', { action: 'share', agent: AGENT, title: 'Weekend' });
      expect(shared.error).toBeUndefined();
      expect(world.log).toEqual(['reserve', 'sess:share', 'mark:address:reserved']);
      expect(await outcome(own, world.first.href)).toEqual([REFUSED, REFUSED]);
    });

    it('a full store refuses the share before Sess is asked, and the agent is not shared', async () => {
      const world = new World();
      const { own, store } = await open(world, { cap: 1 });
      await rememberOwnLink(store, ASK_LINK, 'link');
      expect((await share(own, 'weekend-planner')).error).toMatchObject({ code: 'STATE_STORE_FULL' });
      expect(world.log).toEqual([]);
      expect(world.agent.sharing.shared).toBe(false);
    });

    it.each([
      ['refused by Sess', 'refused'],
      ['refused by Sess for a reason this connector does not know', 'refused_otherwise'],
      ['never sent', 'not_sent'],
    ] as const)('a share %s releases its place and marks nothing', async (_what, failure) => {
      const world = new World();
      const { own, store } = await open(world, { cap: 1 });
      world.nextShare = failure;
      const result = await share(own, 'weekend-planner');
      expect(result.error).toBeDefined();
      expect(result.error.code).not.toBe('OUTCOME_UNKNOWN');
      expect(world.log).toEqual(['reserve', 'sess:share', 'release']);
      expect(await store.hasOwnLink(ownLinkDigest('/a/weekend-planner'))).toBe(false);
      // The one place is free again.
      await store.releaseOwnLink(await store.reserveOwnLink());
    });

    it('a named share whose reply is lost: its address is refused at once on the read and on the answer, with nothing sent, and the share is safe to repeat', async () => {
      const world = new World();
      const { own } = await open(world, { cap: 1 });
      world.nextShare = 'lost';
      expect((await share(own, 'weekend-planner')).error).toMatchObject({
        code: 'OUTCOME_UNKNOWN',
        message: AGENT_MESSAGES.unconfirmed,
      });
      expect(world.agent.sharing.shared).toBe(true);
      expect(world.log.splice(0)).toEqual(['reserve', 'sess:share', 'mark:address:reserved']);
      expect(await outcome(own, world.first.href)).toEqual([REFUSED, REFUSED]);
      expect([world.otherReads, world.otherSends, ...world.requests()]).toEqual([0, 0, 0, 0, 0]);

      // The one place is the mark's, and the repeat needs no other.
      expect((await share(own, 'weekend-planner')).error).toBeUndefined();
      expect(world.log).toEqual(['sess:share', 'mark:address:none']);
      expect(await outcome(own, world.first.href)).toEqual([REFUSED, REFUSED]);
    });

    it.each([
      ['a lost reply', 'unknown', [lostReply]],
      ['a timeout', 'unknown', [noReply]],
      ['a server error (500)', 'unknown', [replied(500, 'INTERNAL')]],
      ['a server error (503)', 'unknown', [replied(503)]],
      ['a rate limit', 'unknown', [replied(429, 'RATE_LIMITED')]],
      ['a refusal the SDK does not know', 'unknown', [replied(409, 'SOMETHING_NEW')]],
      [
        'a name taken, on the retry after a 503',
        'unknown',
        [replied(503), replied(409, 'TARGET_NAME_TAKEN')],
      ],
      ['a name taken', 'refused', [replied(409, 'TARGET_NAME_TAKEN')]],
    ] as const)('through the SDK, a named share that ends in %s is %s', async (_what, ends, replies) => {
      const world = new World();
      const { own } = await open(world);
      world.wire = replies;
      const { error } = await share(own, 'weekend-planner');
      expect(error.code).toBe(ends === 'unknown' ? 'OUTCOME_UNKNOWN' : 'NAME_TAKEN');
      expect(world.log).toEqual(
        ends === 'unknown'
          ? ['reserve', 'sess:share', 'mark:address:reserved']
          : ['reserve', 'sess:share', 'release'],
      );
      expect(said(await read(own, world.first.href))).toBe(ends === 'unknown' ? REFUSED : 'done');
    });

    it('a named share whose reply is lost, when its address cannot be saved either: still OUTCOME_UNKNOWN and its place kept; the address is not refused until the share is repeated', async () => {
      let failing = true;
      const world = new World();
      const { own } = await open(world, { fails: () => failing });
      world.nextShare = 'lost';
      expect((await share(own, 'weekend-planner')).error).toMatchObject({
        code: 'OUTCOME_UNKNOWN',
        message: AGENT_MESSAGES.unconfirmed,
      });
      // The save was tried and failed; nothing was released.
      expect(world.log.splice(0)).toEqual(['reserve', 'sess:share', 'mark:address:reserved']);
      expect(said(await read(own, world.first.href))).toBe('done');

      failing = false;
      expect((await share(own, 'weekend-planner')).error).toBeUndefined();
      expect(await outcome(own, world.first.href)).toEqual([REFUSED, REFUSED]);
      expect(world.runs()).toBe(0);
    });

    it('LIMIT, stated: an uncertain named share that did not happen leaves that name’s address refused on this connection, whoever holds it', async () => {
      const world = new World();
      const { own, another } = await open(world);
      const theirs = nameOf(world.other);
      world.nextShare = 'failed';
      expect((await share(own, theirs)).error).toMatchObject({ code: 'OUTCOME_UNKNOWN' });
      expect(world.agent.sharing.shared).toBe(false);
      // The repeat is refused, the name being someone else's; the mark is not removed.
      world.nextShare = 'refused';
      expect((await share(own, theirs)).error).toMatchObject({ code: 'NAME_TAKEN' });

      expect(await outcome(own, world.other.href)).toEqual([REFUSED, REFUSED]);
      expect([world.other.reads, world.other.starts]).toEqual([0, 0]);
      // Any other connection is unaffected.
      expect(await outcome(another, world.other.href)).toEqual(['done', 'done']);
    });

    it('LIMIT, stated: a share without a name cannot know its address first, so after a lost reply the address is not refused until the share is repeated', async () => {
      const world = new World();
      const { own } = await open(world);
      // Shared elsewhere first: this connection knows nothing of the address yet.
      world.share({ name: 'weekend-planner', title: 'Weekend planner' });
      const again = () => own('sess_agent', { action: 'share', agent: AGENT, title: 'Weekend' });
      world.nextShare = 'lost';
      expect((await again()).error).toMatchObject({ code: 'OUTCOME_UNKNOWN' });
      expect(said(await read(own, world.first.href))).toBe('done');

      expect((await again()).error).toBeUndefined();
      expect(await outcome(own, world.first.href)).toEqual([REFUSED, REFUSED]);
      expect(world.runs()).toBe(0);
    });

    it('a share Sess confirmed whose address cannot be saved says so, in the inbox line’s form, and returns no agent; the repeat remembers it', async () => {
      let failing = true;
      const world = new World();
      const { own } = await open(world, { fails: () => failing });
      const result = await share(own, 'weekend-planner');
      expect(result.agent).toBeUndefined();
      expect(result.error).toMatchObject({
        code: 'STATE_STORE_ERROR',
        message: AGENT_MESSAGES.shareNotRemembered,
      });
      // The inbox line's first and last sentences; the middle one says what the repeat does here.
      const inboxLine = INBOX_NOT_REMEMBERED_LINE.replace('the inbox address', "the agent's address");
      const [first, ...rest] = inboxLine.split('. ');
      expect(AGENT_MESSAGES.shareNotRemembered).toBe(
        [
          first,
          'A repeated share changes nothing more at Sess, and returns the agent and its public name once this server can save the address',
          rest.at(-1),
        ].join('. '),
      );
      expect(world.agent.sharing.shared).toBe(true);
      // Not saved, so not refused yet, and a repeat that cannot save it either changes nothing.
      expect(said(await read(own, world.first.href))).toBe('done');
      expect((await share(own, 'weekend-planner')).error).toMatchObject({ code: 'STATE_STORE_ERROR' });
      expect(said(await read(own, world.first.href))).toBe('done');
      failing = false;
      // The repeat returns the agent, with its address's name; sess_agent never returns the address itself.
      const repeated = await share(own, 'weekend-planner');
      expect(repeated.agent).toMatchObject({ name: 'weekend-planner', shared: true, canStart: true });
      expect(JSON.stringify(repeated)).not.toContain('/a/');
      expect(await outcome(own, world.first.href)).toEqual([REFUSED, REFUSED]);
      // Once saved it stays refused, also when a later share cannot save it again.
      failing = true;
      expect((await share(own, 'weekend-planner')).error).toMatchObject({ code: 'STATE_STORE_ERROR' });
      expect(await outcome(own, world.first.href)).toEqual([REFUSED, REFUSED]);
    });

    it('a rename by the same connection is refused at the new address, and still at the first', async () => {
      const world = new World();
      const { own } = await open(world);
      await share(own, nameOf(world.first));
      const version = world.agent.version;
      expect((await share(own, nameOf(world.renamed))).error).toBeUndefined();
      expect(world.agent.version).toBe(version);
      expect(await outcome(own, world.renamed.href)).toEqual([REFUSED, REFUSED]);
      expect(await outcome(own, world.first.href)).toEqual([REFUSED, REFUSED]);
      expect([...world.requests(), world.renamed.reads, world.renamed.starts]).toEqual([0, 0, 0, 0, 0]);
    });

    it('LIMIT, stated: a rename made elsewhere is not known here, so the connection can read the new address and start the agent there once', async () => {
      const world = new World();
      const { own } = await open(world);
      await share(own, nameOf(world.first));
      // The owner renames it, from the console or another connection.
      world.share({ name: nameOf(world.renamed), title: 'Weekend planner' });
      expect(await outcome(own, world.first.href)).toEqual([REFUSED, REFUSED]);
      expect(await outcome(own, world.renamed.href)).toEqual(['done', 'done']);
      expect(said(await start(own, world.renamed.href))).toBe('done');
      expect([world.renamed.starts, world.runs()]).toEqual([1, 1]);
    });

    it('the address stays refused after unshare', async () => {
      const world = new World();
      const { own } = await open(world);
      await share(own, nameOf(world.first));
      expect((await own('sess_agent', { action: 'unshare', agent: AGENT })).error).toBeUndefined();
      expect(await outcome(own, world.first.href)).toEqual([REFUSED, REFUSED]);
      expect(world.requests()).toEqual([0, 0, 0]);
    });
  });

describe('the permission to run agents, on the hosted composition', () => {
  it('a connection that may manage agents and answer links, but not run agents, cannot run its own agent by sharing it: its address is refused on the read and on the answer, with nothing sent', async () => {
    const world = new World();
    const { own, tools } = await hosted(world);
    const listed = await tools();
    expect(listed).toEqual(expect.arrayContaining(['sess_agent', 'sess_read_link', 'sess_answer']));
    expect(listed).not.toContain('sess_invoke');
    expect(listed).not.toContain('sess_read_run');

    expect((await share(own, nameOf(world.first))).error).toBeUndefined();
    expect(world.agent.sharing).toMatchObject({ shared: true, can_start: true });
    expect(await outcome(own, world.first.href)).toEqual([REFUSED, REFUSED]);
    expect([world.otherReads, world.otherSends, ...world.requests()]).toEqual([0, 0, 0, 0, 0]);
  });
});
