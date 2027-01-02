// sess_answer's link operations over the SDK's real cryptographic check. The SDK is
// the repository root's source, whose `checkKeptAnswer` is what `answer` runs itself; the signed
// file is built with the SDK's own test fixtures (tests/fixtures/kept.ts, the bundle corpus's
// public test-only keys). Sess is a local fake: nothing leaves this process.
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { answeringAvailable, sdkLinkOperations, type LinkSdk } from '../src/answer-sdk.js';
import type { AdapterConfig } from '../src/config.js';
import { LinkAnswering, type LinkOperations } from '../src/answer.js';
import {
  observeRead,
  readSaveAllowed,
  readSaveRecord,
  type AnswerStore,
  type LinkReadRecord,
} from '../src/answer-store.js';
import {
  AGENT_RESULT_NOTES,
  ANSWER_MESSAGES,
  HELD_PAGE_NOTES,
  PAGE_NOT_ACCEPTING,
  QUOTED_AS_DATA,
} from '../src/answer-words.js';
import { inboxOperations } from '../src/operations.js';
import { grantBinding } from '../src/store.js';
import { API_ORIGIN, MemoryAnswerBackend, TEST_ORIGIN } from './answer-fakes.js';
import { expectExactResult } from './exact-results.js';
import type { InboxResource } from '@sess.si/sdk';
import type { JsonObject } from '../src/validate.js';

const root = join(fileURLToPath(new URL('.', import.meta.url)), '..', '..', '..');
// Computed paths: these modules are outside this package and are not part of its type check.
const at = (path: string) => join(root, path);
interface KeptFixtures {
  roundReceipt(n: number, o?: { key?: 'current' | 'stranger' }): Promise<string>;
  keptFile(version: number, rounds: { receipt: string }[], closing?: string | null): Record<string, unknown>;
}
interface CorpusFixtures {
  CORPUS_ISSUER: string;
  CORPUS_SURFACE: Record<string, unknown>;
  CORPUS_INPUT: JsonObject;
  corpusPublicJwks(name: 'current'): unknown[];
  jcsDigest(value: unknown): string;
}
const load = async () => ({
  sdk: (await import(/* @vite-ignore */ at('src/index.ts'))) as LinkSdk & Record<string, unknown>,
  kept: (await import(/* @vite-ignore */ at('tests/fixtures/kept.ts'))) as KeptFixtures,
  corpus: (await import(/* @vite-ignore */ at('tests/fixtures/bundle/corpus-vectors.ts'))) as CorpusFixtures,
});

const CODE = 'SyntheticLinkCode00001';
const HELP = { what: 'w', answer: 'a', wait: 'x', keep: 'k', tools: 't', guide: 'g' };
const ANSWERING = { accepting: true, shown_to: 'nobody' };
const AT = '2026-12-24T08:00:00.000Z';

afterEach(() => {
  vi.unstubAllGlobals();
});

/** A fake Sess on the corpus issuer's origin: the link reads active with the corpus question. */
function fakeSess(corpus: CorpusFixtures) {
  const asked: string[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string | URL | Request) => {
      const path = new URL(String(url)).pathname;
      asked.push(path.startsWith('/.well-known/') ? 'keys' : 'read');
      const body = path.startsWith('/.well-known/')
        ? { keys: corpus.corpusPublicJwks('current') }
        : {
            version: 3,
            served_at: AT,
            state: 'active',
            surface_revision: 1,
            interaction: corpus.CORPUS_SURFACE,
            response_schema: { type: 'object' },
            answering: ANSWERING,
            help: HELP,
          };
      return new Response(JSON.stringify(body), { headers: { 'content-type': 'application/json' } });
    }),
  );
  return asked;
}

describe('sess_answer over the SDK’s real check', () => {
  it('the SDK source has every export sess_answer needs, so it is listed there', async () => {
    const { sdk } = await load();
    expect(answeringAvailable(sdk)).toBe(true);
  });

  it('reads the question digest the SDK signs, and passes this decision’s signed file', async () => {
    const { sdk, kept, corpus } = await load();
    const asked = fakeSess(corpus);
    const link = `${corpus.CORPUS_ISSUER}/n/${CODE}`;
    const ops = sdkLinkOperations({ allowInsecureLocalhost: false } as AdapterConfig, sdk) as LinkOperations;
    const view = await ops.read(link);
    // The connector's digest of the question is the one the receipt binds (surface.hash).
    expect(view.questionDigest).toBe(corpus.jcsDigest(corpus.CORPUS_SURFACE));
    const text = JSON.stringify(kept.keptFile(4, [{ receipt: await kept.roundReceipt(1) }]));
    const expected = {
      questionDigest: view.questionDigest!,
      clientEventId: 'evt_unused',
      request: { revision: 1, action_id: 'approve', data: { ...corpus.CORPUS_INPUT } },
    };
    const checked = await ops.check(link, text, expected);
    expect(checked).toEqual({ receipt: expect.stringMatching(/^sha256:[0-9a-f]{64}$/) });
    expect(asked).toEqual(['read', 'keys']);
  });

  it('refuses another answer, another action and a file signed by a key Sess never published', async () => {
    const { sdk, kept, corpus } = await load();
    fakeSess(corpus);
    const link = `${corpus.CORPUS_ISSUER}/n/${CODE}`;
    const ops = sdkLinkOperations({ allowInsecureLocalhost: false } as AdapterConfig, sdk) as LinkOperations;
    const expected = {
      questionDigest: corpus.jcsDigest(corpus.CORPUS_SURFACE),
      clientEventId: 'evt_unused',
      request: { revision: 1, action_id: 'approve', data: { ...corpus.CORPUS_INPUT } },
    };
    const good = JSON.stringify(kept.keptFile(4, [{ receipt: await kept.roundReceipt(1) }]));
    const forged = JSON.stringify(
      kept.keptFile(4, [{ receipt: await kept.roundReceipt(1, { key: 'stranger' }) }]),
    );
    const other = { ...expected, request: { ...expected.request, data: { approved: false, note: 'No.' } } };
    expect(await ops.check(link, good, other)).toEqual({ why: 'other_answer' });
    const action = { ...expected, request: { ...expected.request, action_id: 'decline' } };
    expect(await ops.check(link, good, action)).toEqual({ why: 'other_answer' });
    expect(await ops.check(link, forged, expected)).toMatchObject({ why: expect.any(String) });
    expect(await ops.check(link, forged, expected)).not.toHaveProperty('receipt');
  });
});

// The held address over the SDK source (0.11.0's surface), the arrangement sess_answer's link
// operations use: looked up at run time, so the pinned SDK's types need not have it.
describe('over the SDK source: the held address and the inbox resolution reach the connector', () => {
  const name = 'chem-4b';
  const own = (path: string) =>
    `od_${createHash('sha256').update(`sess.own-link/v1\u0000${path}`, 'utf8').digest('base64url')}`;
  const field = [
    'v=1',
    `held="/a/${name}"`,
    `family="${own('/a/chem4b')}"`,
    `other-exact=("${own('/a/chem4-b')}")`,
    'fallback=?1',
  ].join(', ');

  it('reads an inbox address with the held path Sess named, and nothing of it in the view', async () => {
    const { sdk, corpus } = await load();
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response(
            JSON.stringify({
              version: 3,
              served_at: AT,
              state: 'active',
              surface_revision: 1,
              interaction: corpus.CORPUS_SURFACE,
              response_schema: { type: 'object' },
              answering: ANSWERING,
              help: { ...HELP, start: 'Answering starts your own exchange.' },
            }),
            { headers: { 'content-type': 'application/json', 'content-location': `/a/${name}` } },
          ),
      ),
    );
    const ops = sdkLinkOperations({ allowInsecureLocalhost: false } as AdapterConfig, sdk) as LinkOperations;
    const view = await ops.read(`${corpus.CORPUS_ISSUER}/a/CHEM4B`);
    expect(view.heldPath).toBe(`/a/${name}`);
    expect(view.door).toBe('public');
  });

  it('asks the single-inbox operations with { withMeta: true } and passes on the checked resolution', async () => {
    const root = (await import(/* @vite-ignore */ at('src/index.ts'))) as {
      Sess: new (o: Record<string, unknown>) => { inbox: InboxResource };
    };
    const { compileAsk } = (await import(/* @vite-ignore */ at('src/ask.ts'))) as {
      compileAsk(q: unknown): { interaction: Record<string, unknown> };
    };
    const body = {
      id: 'tgt_00000000000000000000000001',
      type: 'inbox',
      ask_id: 'ask_00000000000000000000000001',
      name,
      address: `https://sess.si/a/${name}`,
      status: 'active',
      interaction: {
        ...compileAsk({ question: 'Friday?', fields: [{ name: 'topic', label: 'Topic', type: 'text' }] })
          .interaction,
        response_policy: 'first',
      },
      started: 0,
      limits: { daily_starts: 100, active_children: 100 },
      created_at: '2026-12-12T10:00:00.000Z',
      retired_at: null,
    };
    const fetch = (async () =>
      new Response(JSON.stringify(body), {
        headers: { 'content-type': 'application/json', 'sess-inbox-resolution': field },
      })) as unknown as typeof globalThis.fetch;
    const sess = new root.Sess({ apiKey: 'test-owner-credential', fetch, maxRetries: 0 });
    const ops = inboxOperations(sess.inbox, true);
    for (const result of [
      await ops.resolved!.retrieve(name, {}),
      await ops.resolved!.share(name),
      await ops.resolved!.pause(name),
    ]) {
      expect(result.data.name).toBe(name);
      expect(result.meta?.inboxResolution).toMatchObject({
        held: `/a/${name}`,
        family: own('/a/chem4b'),
        otherExact: [own('/a/chem4-b')],
        fallback: true,
      });
    }
    // Without the option (an SDK that does not take it): the bare inbox, as before.
    const bare = inboxOperations(sess.inbox, false);
    expect(bare.resolved).toBeUndefined();
    expect((await bare.retrieve(name, {})).name).toBe(name);
  });
});

// An inbox that looks like a Start card (Sess AL-19/AL-21): only Sess's `address_kind`, as the SDK
// decodes and classifies it, makes an address's read a connected agent's Start card; never help,
// wording or shape.
describe('a connected agent’s Start card, over the SDK', () => {
  const LOOKALIKE = {
    version: 3,
    served_at: AT,
    state: 'active',
    surface_revision: 1,
    interaction: {
      mode: 'interactive',
      title: 'Begin',
      source: { kind: 'sess_surface', components: [{ type: 'text', text: 'Ready?' }] },
      actions: [{ id: 'start', label: 'Start', intent: 'submit' }],
      response_policy: 'first',
    },
    response_schema: { type: 'object', properties: {}, additionalProperties: false },
    answering: ANSWERING,
    help: { ...HELP, start: 'Answering starts your own exchange.' },
  };
  const serve = (body: unknown) =>
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response(JSON.stringify(body), {
            headers: { 'content-type': 'application/json', 'content-location': '/a/begin' },
          }),
      ),
    );
  const ORIGIN = 'https://sess.example';

  it('an inbox that looks like a Start card, help.start included, is an ordinary public card', async () => {
    const { sdk } = await load();
    serve(LOOKALIKE);
    const ops = sdkLinkOperations({ allowInsecureLocalhost: false } as AdapterConfig, sdk) as LinkOperations;
    const view = await ops.read(`${ORIGIN}/a/begin`);
    expect(view.door).toBe('public');
    expect(view.addressKind).toBeUndefined();
    expect(view.startCard).toBeUndefined();
  });

  it('a read that says address_kind "agent" is the SDK’s Start card; another kind is never one, nor answered', async () => {
    const { sdk } = await load();
    serve({ ...LOOKALIKE, surface_revision: 3, address_kind: 'agent' });
    const ops = sdkLinkOperations({ allowInsecureLocalhost: false } as AdapterConfig, sdk) as LinkOperations;
    const view = await ops.read(`${ORIGIN}/a/begin`);
    expect([view.addressKind, view.startCard]).toEqual(['agent', true]);
    for (const kind of ['inbox', 'AGENT', 0, null]) {
      serve({ ...LOOKALIKE, address_kind: kind });
      const other = await ops.read(`${ORIGIN}/a/begin`);
      expect([other.addressKind, other.startCard]).toEqual([undefined, undefined]);
      expect(other.answering).toMatchObject({ accepting: false, unclear: ['address_kind'] });
    }
  });

  it('an SDK without isStartCard classifies nothing, even where Sess says agent', async () => {
    const { sdk } = await load();
    serve({ ...LOOKALIKE, surface_revision: 3, address_kind: 'agent' });
    const { isStartCard: _drop, ...older } = sdk as Record<string, unknown>;
    const ops = sdkLinkOperations(
      { allowInsecureLocalhost: false } as AdapterConfig,
      older,
    ) as LinkOperations;
    const view = await ops.read(`${ORIGIN}/a/begin`);
    expect(view.addressKind).toBe('agent');
    expect(view.startCard).toBeUndefined();
  });
});

// The SDK asks for the one version of the link's JSON it reads: what an answer is given under and the
// answers the page shows, on an active link; the agent's result, on a finished private one (acceptance
// AL-42), never read as "none" where it is not said.
describe('what a link’s read says, over the SDK', () => {
  const LINK = `${TEST_ORIGIN}/n/${CODE}`;
  const CARD = { title: 'Order placed', text: 'Confirmed.', rows: [{ label: 'Order', value: 'PO-2041' }] };
  /** A Sess that serves the version it is asked for: the installed SDK's may be the one before. */
  const serve = (members: Record<string, unknown>) => {
    const asked: (string | null)[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
        const version = new Headers(init?.headers).get('sess-link-version');
        asked.push(version);
        return new Response(
          JSON.stringify({
            version: Number(version),
            ...(version === '3' ? { served_at: AT } : {}),
            surface_revision: 1,
            help: HELP,
            ...members,
          }),
          { headers: { 'content-type': 'application/json' } },
        );
      }),
    );
    return asked;
  };
  const operations = (ns?: unknown): LinkOperations => {
    const config = { allowInsecureLocalhost: false } as AdapterConfig;
    return (ns === undefined ? sdkLinkOperations(config) : sdkLinkOperations(config, ns)) as LinkOperations;
  };
  const engine = (
    links: LinkOperations,
    now?: () => Date,
    over = (store: AnswerStore) => store,
    backend = new MemoryAnswerBackend(),
  ) => {
    const binding = grantBinding({
      origin: API_ORIGIN,
      workspaceId: 'wks_synthetic',
      principalId: 'usr_synthetic',
      clientId: 'client_synthetic',
      grantId: 'grant_result',
      grantGeneration: 'g1',
    });
    return new LinkAnswering({
      store: over(backend.view(binding)),
      links,
      apiOrigin: API_ORIGIN,
      allowInsecureLocalhost: false,
      diagnostics: () => {},
      ...(now ? { now } : {}),
    });
  };
  const read = async (ns?: unknown, answering = engine(operations(ns))) => {
    const out = await answering.read(LINK);
    if (!('link' in out)) throw new Error('expected a read');
    expectExactResult('sess_read_link', out);
    return out.link;
  };

  const receipt = `sha256:${'a'.repeat(64)}`;
  const page = (component: Record<string, unknown>, extra: Record<string, unknown> = {}) => ({
    state: 'active',
    interaction: {
      mode: 'interactive',
      title: 'Synthetic',
      source: { kind: 'sess_surface', components: [component] },
      actions: [{ id: 'submit', label: 'Send', intent: 'submit' }],
      response_policy: 'first',
      ...extra,
    },
    response_schema: { type: 'object', properties: {}, additionalProperties: false },
    answering: ANSWERING,
  });

  // What Sess's own code writes for every kind of page is read over stdio (answer-stdio.test.ts).
  it('a page that accepts no answer, or says of it what the SDK does not know, is read and never answered', async () => {
    const { sdk } = await load();
    const text = page({ type: 'text', text: 'Synthetic.' });
    const chart = { type: 'chart', points: [1, 2] };
    const card = { type: 'answers', source_kind: 'event', answers: [{ receipt_digest: receipt }] };
    const shown = {
      status: 'shown',
      receipt_digest: receipt,
      accepted_at: AT,
      rows: [],
      action: { id: 'submit', label: 'Send' },
      data: {},
    };
    const shows = (entry: Record<string, unknown>, more: Record<string, unknown> = {}) => ({
      ...page(card),
      shown_answers: [
        {
          component: 0,
          filled_by: 'sess',
          source_kind: 'event',
          status: 'stands',
          answers: [entry],
          ...more,
        },
      ],
    });
    // The control: the same page with an entry it knows is answered.
    const control = operations(sdk);
    serve(shows(shown));
    expect(await read(sdk, engine(control))).toMatchObject({
      answering: ANSWERING,
      shown_answers: [{ answers: [shown] }],
    });
    for (const [body, reason] of [
      [{ ...text, answering: { ...ANSWERING, accepting: false, reason: 'later' } }, 'later'],
      [{ ...text, answering: { ...ANSWERING, until: 'x' } }, 'sdk_out_of_date'],
      [{ ...text, answering: { ...ANSWERING, shown_to: 'everyone' } }, 'sdk_out_of_date'],
      [page(chart), 'sdk_out_of_date'],
      [{ ...text, answering: undefined }, 'read_inconsistent'],
      [page(card), 'read_inconsistent'],
      // A kind of entry, of card or of respondent count this version does not know, where Sess itself
      // says that an answer is accepted.
      [shows({ status: 'later', receipt_digest: receipt }), 'sdk_out_of_date'],
      [shows({ status: 'later', receipt_digest: receipt, data: {}, gap_of: 1 }), 'sdk_out_of_date'],
      [shows(shown, { source_kind: 'later' }), 'sdk_out_of_date'],
      [shows(shown, { status: 'later' }), 'sdk_out_of_date'],
      // One it knows, malformed.
      [shows({ status: 'shown', receipt_digest: receipt }), 'read_inconsistent'],
      [shows({ receipt_digest: receipt, later: 1 }), 'read_inconsistent'],
      [shows({ ...shown, gap: 'pending' }), 'read_inconsistent'],
    ] as const) {
      const versions = serve(body);
      const links = operations(sdk);
      const sent = vi.spyOn(links, 'send');
      const answering = engine(links);
      const given = await read(sdk, answering);
      expect(given.answering).toMatchObject({ accepting: false, reason });
      // A reason this version does not know has a note too.
      const why = HELD_PAGE_NOTES[reason === 'later' ? 'other' : reason];
      expect(given.note).toBe(`${QUOTED_AS_DATA} ${why}`);
      expect(given).not.toHaveProperty('shown_answers');
      expect(given.question).toMatchObject({ source: body.interaction.source });
      // Kept with the read: no memory of this process decides it.
      await expect(
        answering.answer({ link: LINK, revision: 1, action: 'submit', data: {} } as never),
      ).rejects.toMatchObject({ code: 'NOT_ANSWERABLE', message: PAGE_NOT_ACCEPTING });
      expect(sent).not.toHaveBeenCalled();
      expect(versions).toEqual(['3']);
    }
  });

  it('an active link whose read has no question, or a state the SDK does not know, is refused', async () => {
    const { sdk } = await load();
    const text = page({ type: 'text', text: 'Synthetic.' });
    for (const body of [
      { ...text, interaction: undefined },
      { ...text, response_schema: undefined },
      { ...text, state: 'paused' },
    ]) {
      serve(body);
      await expect(read(sdk)).rejects.toMatchObject({ code: 'SESS_PROTOCOL_ERROR', retryable: false });
    }
  });

  describe('a read that cannot be used, beside others of the same link', () => {
    const good = page({ type: 'text', text: 'Synthetic.' });
    const bad = { ...good, state: 'paused' };
    const view = (body: unknown) => ({
      version: 3,
      served_at: AT,
      surface_revision: 1,
      help: HELP,
      ...(body as object),
    });
    const request = { link: LINK, revision: 1, action: 'submit', data: {} };
    /** Each read ends when the test says so, and no two begin at one time. */
    const held = async ({ link = LINK, earlier = true, over = (store: AnswerStore) => store } = {}) => {
      const { sdk } = await load();
      const waiting: ((body: unknown) => void)[] = [];
      vi.stubGlobal(
        'fetch',
        vi.fn(
          () =>
            new Promise<Response>((resolve) =>
              waiting.push((body) =>
                resolve(
                  new Response(JSON.stringify(view(body)), {
                    headers: {
                      'content-type': 'application/json',
                      ...(link === LINK ? {} : { 'content-location': '/a/synthetic-desk' }),
                    },
                  }),
                ),
              ),
            ),
        ),
      );
      const links = operations(sdk);
      const sent = vi.spyOn(links, 'send');
      // A repeat asks first for the file of the answer it repeats: there is none.
      vi.spyOn(links, 'keep').mockRejectedValue(new Error('synthetic'));
      let time = Date.parse(AT);
      const backend = new MemoryAnswerBackend();
      const answering = engine(links, () => new Date(++time), over, backend);
      /** Another worker over the same store, its clock standing still `ahead` of the others'. */
      const worker = (ahead: number) => {
        const stands = new Date(time + ahead);
        return engine(links, () => stands, over, backend);
      };
      const start = async (by = answering) => {
        const before = waiting.length;
        const result = by.read(link);
        result.catch(() => {});
        await vi.waitFor(() => expect(waiting).toHaveLength(before + 1));
        return { result, end: waiting[before]! };
      };
      if (earlier) {
        const first = await start();
        first.end(good);
        await first.result;
      }
      return { answering, sent, start, worker };
    };
    const NO_READ = { code: 'INVALID_ARGUMENTS', message: ANSWER_MESSAGES.noRead };

    it('one that ends late stands over a read that began after it did: only one begun after it ended lifts it', async () => {
      const { answering, sent, start } = await held();
      sent.mockRejectedValue(new Error('synthetic'));
      const [older, later] = [await start(), await start()];
      later.end(good);
      await later.result;
      older.end(bad);
      await expect(older.result).rejects.toMatchObject({ code: 'SESS_PROTOCOL_ERROR' });
      await expect(answering.answer(request)).rejects.toMatchObject(NO_READ);
      expect(sent).not.toHaveBeenCalled();
      const again = await start();
      again.end(good);
      await again.result;
      await expect(answering.answer(request)).rejects.toMatchObject({ code: 'OUTCOME_UNKNOWN' });
      expect(sent).toHaveBeenCalledTimes(1);
    });

    // Two workers over one store: whose clock is ahead decides nothing.
    describe.each([
      ['a private link never read before', { earlier: false }],
      ['a private link read before', { earlier: true }],
      ['an address never read before', { link: `${TEST_ORIGIN}/a/Synthetic-Desk`, earlier: false }],
      ['an address read before', { link: `${TEST_ORIGIN}/a/Synthetic-Desk`, earlier: true }],
    ])('%s, by two workers', (_where, options) => {
      it.each(
        [1, 3_600_000, -3_600_000].flatMap((ahead) =>
          ['it ends first', 'it ends last'].map((order) => [ahead, order] as const),
        ),
      )('the first read’s clock %i ms ahead, %s: no answer is sent', async (ahead, order) => {
        const { answering, sent, start, worker } = await held(options);
        sent.mockRejectedValue(new Error('synthetic'));
        const at = { ...request, link: LINK, ...options };
        const [behind, front] = [worker(0), worker(ahead)];
        const [takes, refuses] = [await start(front), await start(behind)];
        const ends = [() => takes.end(good), () => refuses.end(bad)];
        const results = [takes.result, refuses.result];
        for (const n of order === 'it ends first' ? [0, 1] : [1, 0]) {
          ends[n]!();
          await results[n]!.catch(() => {});
        }
        for (const by of [answering, behind, front])
          await expect(by.answer(at)).rejects.toMatchObject(NO_READ);
        expect(sent).not.toHaveBeenCalled();
        const again = await start(behind);
        again.end(good);
        await again.result;
        await expect(answering.answer(at)).rejects.toMatchObject({ code: 'OUTCOME_UNKNOWN' });
        expect(sent).toHaveBeenCalledTimes(1);
      });
    });

    it('is not undone by one that began before it ended', async () => {
      const { answering, sent, start } = await held();
      const [older, later] = [await start(), await start()];
      later.end(bad);
      await expect(later.result).rejects.toMatchObject({ code: 'SESS_PROTOCOL_ERROR' });
      older.end(good);
      await expect(older.result).rejects.toMatchObject({ code: 'OUTCOME_UNKNOWN', retryable: true });
      await expect(answering.answer(request)).rejects.toMatchObject(NO_READ);
      expect(sent).not.toHaveBeenCalled();
      // The same read again is one that began after it.
      const again = await start();
      again.end(good);
      await again.result;
      sent.mockRejectedValue(new Error('synthetic'));
      await expect(answering.answer(request)).rejects.toBeDefined();
      expect(sent).toHaveBeenCalledTimes(1);
    });

    it('a second one counts as the first did', async () => {
      const { answering, sent, start } = await held();
      const once = await start();
      once.end(bad);
      await expect(once.result).rejects.toMatchObject({ code: 'SESS_PROTOCOL_ERROR' });
      const [older, twice] = [await start(), await start()];
      twice.end(bad);
      await expect(twice.result).rejects.toMatchObject({ code: 'SESS_PROTOCOL_ERROR' });
      older.end(good);
      await expect(older.result).rejects.toMatchObject({ code: 'OUTCOME_UNKNOWN', retryable: true });
      await expect(answering.answer(request)).rejects.toMatchObject(NO_READ);
      expect(sent).not.toHaveBeenCalled();
    });

    const ADDRESS = `${TEST_ORIGIN}/a/Synthetic-Desk`;
    const REFUSALS = {
      'accepting false, with its reason': {
        ...good,
        answering: { ...ANSWERING, accepting: false, reason: 'shown_group_moved_on' },
      },
      'a member of answering it does not know': { ...good, answering: { ...ANSWERING, until: 'x' } },
      'an audience it does not know': { ...good, answering: { ...ANSWERING, shown_to: 'everyone' } },
      'a link that waits': { state: 'waiting' },
      'a state it does not know': bad,
      'no response schema': { ...good, response_schema: undefined },
    };
    /** Two reads, the first of a page that takes an answer, the second of one that does not. */
    const ORDERS = {
      'the refusal ends first': ['begin 1', 'begin 2', 'end 2', 'end 1'],
      'the refusal ends last': ['begin 1', 'begin 2', 'end 1', 'end 2'],
      'one after the other': ['begin 1', 'end 1', 'begin 2', 'end 2'],
      'the refusal began first, and ends first': ['begin 2', 'begin 1', 'end 2', 'end 1'],
    };
    describe.each([
      ['a private link never read before', { earlier: false }],
      ['a private link read before', { earlier: true }],
      ['an address never read before, its home not yet known', { link: ADDRESS, earlier: false }],
      ['an address read before', { link: ADDRESS, earlier: true }],
    ])('%s', (_where, options) => {
      describe.each(Object.entries(REFUSALS))('%s', (_what, refusal) => {
        it.each(Object.entries(ORDERS))(
          '%s: no answer is sent until a read begun after it',
          async (_order, steps) => {
            const { answering, sent, start } = await held(options);
            sent.mockRejectedValue(new Error('synthetic'));
            const at = { ...request, link: LINK, ...options };
            const reads: Record<string, Awaited<ReturnType<typeof start>>> = {};
            for (const step of steps) {
              const [act, n] = step.split(' ') as [string, string];
              if (act === 'begin') reads[n] = await start();
              else {
                reads[n]!.end(n === '1' ? good : refusal);
                await reads[n]!.result.catch(() => {});
              }
            }
            await expect(answering.answer(at)).rejects.toMatchObject({
              code: expect.stringMatching(/^(INVALID_ARGUMENTS|NOT_ANSWERABLE)$/),
            });
            expect(sent).not.toHaveBeenCalled();
            const again = await start();
            again.end(good);
            await again.result;
            await expect(answering.answer(at)).rejects.toMatchObject({ code: 'OUTCOME_UNKNOWN' });
            expect(sent).toHaveBeenCalledTimes(1);
          },
        );
      });
    });

    it('a refusal that other saves keep crossing is kept over them', async () => {
      // Before each save of the refusal's, another read of the link saves one that takes an answer.
      let crossing = false;
      let crossed = 0;
      const over = (store: AnswerStore): AnswerStore =>
        Object.assign(Object.create(store) as AnswerStore, {
          saveRead: async (...args: Parameters<AnswerStore['saveRead']>) => {
            if (crossing) {
              const stored = (await store.loadRead(args[0].linkDigest))!;
              const readAt = new Date(Math.max(Date.parse(stored.readAt), Date.parse(args[0].readAt)) + 1);
              await store.saveRead({ ...stored, readAt: readAt.toISOString() }, args[1], observeRead(stored));
              crossed++;
            }
            return store.saveRead(...args);
          },
        });
      for (const [what, refusal] of Object.entries(REFUSALS)) {
        const { answering, sent, start } = await held({ over });
        const read = await start();
        [crossing, crossed] = [true, 0];
        read.end(refusal);
        await read.result.catch(() => {});
        crossing = false;
        await expect(answering.answer(request)).rejects.toMatchObject(NO_READ);
        // Saved in its turn twice, then as the mark no other save can cross.
        const unusable = ['a state it does not know', 'no response schema'].includes(what);
        expect([what, sent.mock.calls.length, crossed]).toEqual([what, 0, unusable ? 1 : 3]);
      }
    });

    it('the store keeps it over any read that did not observe it', () => {
      const stored = { state: 'active', readAt: AT, unusable: true } as unknown as LinkReadRecord;
      const { unusable: _, ...rest } = stored;
      const later = { ...rest, readAt: '2026-12-24T08:00:01.000Z' };
      const first = { first: null };
      expect(readSaveAllowed(stored, later, first)).toBe(true);
      expect(readSaveRecord(stored, later, first, null)).toEqual({ ...later, unusable: true });
      const waiting = { ...later, state: 'waiting' as const };
      expect(readSaveRecord(stored, waiting, first, null)).toEqual(waiting);
      // One that observed it replaces it; one that saw no read at all does not.
      expect(readSaveAllowed(stored, later, observeRead(stored))).toBe(true);
      expect(readSaveRecord(stored, later, observeRead(stored), null)).toEqual(later);
      expect(readSaveAllowed(stored, later, null)).toBe(false);
      // Another that refuses does. One that could not be used marks whatever is there, by any clock.
      expect(readSaveAllowed(stored, { ...later, acceptsNoAnswer: true }, null)).toBe(true);
      const mark = { state: 'waiting', readAt: '2020-01-01T00:00:00.000Z', unusable: true } as LinkReadRecord;
      const consumed = { ...rest, consumed: true as const };
      for (const under of [rest, stored, consumed]) {
        expect(readSaveAllowed(under, mark, null)).toBe(true);
        expect(readSaveRecord(under, mark, null)).toEqual({
          ...under,
          readAt: '2026-12-24T08:00:00.001Z',
          unusable: true,
        });
      }
      // Only an admission consumes a read.
      for (const read of [mark, later])
        expect(readSaveAllowed(consumed, { ...read, consumed: true }, observeRead(consumed))).toBe(false);
      // A home first found through a spelling: what is kept there counts, unless it was observed. A store
      // that did not look has saved a read that admits nothing.
      const seen = { first: observeRead(stored) };
      expect(readSaveRecord(undefined, later, first, null)).toEqual(later);
      expect(readSaveRecord(undefined, later, first, rest)).toEqual(later);
      expect(readSaveRecord(undefined, later, seen, stored)).toEqual(later);
      for (const [observed, spelled] of [
        [first, stored],
        [seen, { ...stored, readAt: later.readAt }],
        [null, stored],
        [first, undefined],
      ] as const)
        expect(readSaveRecord(undefined, later, observed, spelled)).toEqual({ ...later, unusable: true });
      expect(readSaveRecord(consumed, later, first, stored)).toEqual({
        ...later,
        consumed: true,
        unusable: true,
      });
    });

    it('counts at a link answered since it began too, and the answer made there is still repeated exactly', async () => {
      const { answering, sent, start } = await held();
      sent.mockRejectedValue(new Error('synthetic'));
      const older = await start();
      await expect(answering.answer(request)).rejects.toMatchObject({ code: 'OUTCOME_UNKNOWN' });
      const since = await start();
      older.end(bad);
      await expect(older.result).rejects.toMatchObject({ code: 'SESS_PROTOCOL_ERROR' });
      since.end(good);
      await expect(since.result).rejects.toMatchObject({ code: 'OUTCOME_UNKNOWN', retryable: true });
      expect(sent).toHaveBeenCalledTimes(1);
      await expect(answering.answer(request)).rejects.toMatchObject({ code: 'OUTCOME_UNKNOWN' });
      expect(sent).toHaveBeenCalledTimes(2);
      expect(sent.mock.calls[1]!.slice(0, 3)).toEqual(sent.mock.calls[0]!.slice(0, 3));
      const again = await start();
      again.end(good);
      await expect(again.result).resolves.toHaveProperty('link');
    });

    it('leaves an answer already made to be repeated exactly, and takes no other', async () => {
      const { answering, sent, start } = await held();
      sent.mockRejectedValue(new Error('synthetic'));
      await expect(answering.answer(request)).rejects.toMatchObject({ code: 'OUTCOME_UNKNOWN' });
      const reread = await start();
      reread.end(bad);
      await expect(reread.result).rejects.toMatchObject({ code: 'SESS_PROTOCOL_ERROR' });
      await expect(answering.answer(request)).rejects.toMatchObject({ code: 'OUTCOME_UNKNOWN' });
      expect(sent).toHaveBeenCalledTimes(2);
      expect(sent.mock.calls[1]!.slice(0, 3)).toEqual(sent.mock.calls[0]!.slice(0, 3));
      await expect(answering.answer({ ...request, data: { other: 1 } })).rejects.toBeDefined();
      expect(sent).toHaveBeenCalledTimes(2);
    });
  });

  it('a finished private link: the agent’s result, given or not available, and never said to be none', async () => {
    const { sdk } = await load();
    const asked = serve({ state: 'completed', result: CARD });
    expect((await read(sdk)).agent_result).toEqual({
      status: 'given',
      signed: false,
      trusted: false,
      result: CARD,
      note: AGENT_RESULT_NOTES.given,
    });
    expect(asked).toEqual(['3']);
    serve({ state: 'completed' });
    expect((await read(sdk)).agent_result).toEqual({
      status: 'not_available',
      note: AGENT_RESULT_NOTES.not_available,
    });
  });

  it('the installed SDK reads it too, by the version it asks for', async () => {
    const asked = serve({ state: 'completed', result: CARD });
    expect((await read()).agent_result?.status).toBe('given');
    expect(asked).toHaveLength(1);
  });

  it('a 406 leaves the SDK as one final refusal, and is not one to repeat', async () => {
    const { sdk } = await load();
    const fetch = vi.fn(async () => new Response(null, { status: 406 }));
    vi.stubGlobal('fetch', fetch);
    await expect(operations(sdk).read(LINK)).rejects.toMatchObject({ kind: 'api', status: 406, attempts: 1 });
    expect(fetch).toHaveBeenCalledTimes(1);
    // The installed SDK's own error, as the connector reports it.
    await expect(read()).rejects.toMatchObject({ code: 'SESS_PROTOCOL_ERROR', retryable: false });
    expect(fetch).toHaveBeenCalledTimes(2);
  });
});
