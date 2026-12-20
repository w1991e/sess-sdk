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
import { AGENT_RESULT_NOTES } from '../src/answer-words.js';
import { inboxOperations } from '../src/operations.js';
import { grantBinding } from '../src/store.js';
import { API_ORIGIN, MemoryAnswerBackend, TEST_ORIGIN } from './answer-fakes.js';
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
            version: 1,
            state: 'active',
            surface_revision: 1,
            interaction: corpus.CORPUS_SURFACE,
            response_schema: { type: 'object' },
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
              version: 1,
              state: 'active',
              surface_revision: 1,
              interaction: corpus.CORPUS_SURFACE,
              response_schema: { type: 'object' },
              help: { what: 'A question for you.', start: 'Answering starts your own exchange.' },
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
    version: 1,
    state: 'active',
    surface_revision: 1,
    interaction: {
      mode: 'interactive',
      title: 'Begin',
      source: { kind: 'sess_surface', components: [{ type: 'text', text: 'Ready?' }] },
      actions: [{ id: 'start', label: 'Start', intent: 'submit' }],
    },
    response_schema: { type: 'object', properties: {}, additionalProperties: false },
    help: { what: 'A question for you.', start: 'Answering starts your own exchange.' },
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

  it('a read that says address_kind "agent" is the SDK’s Start card; any other value is refused', async () => {
    const { sdk } = await load();
    serve({ ...LOOKALIKE, surface_revision: 3, address_kind: 'agent' });
    const ops = sdkLinkOperations({ allowInsecureLocalhost: false } as AdapterConfig, sdk) as LinkOperations;
    const view = await ops.read(`${ORIGIN}/a/begin`);
    expect([view.addressKind, view.startCard]).toEqual(['agent', true]);
    for (const kind of ['inbox', 'AGENT', '', 0, null]) {
      serve({ ...LOOKALIKE, address_kind: kind });
      await expect(ops.read(`${ORIGIN}/a/begin`)).rejects.toMatchObject({ kind: 'protocol' });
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

// The agent's result on a finished private link, over the SDK (acceptance AL-42): the SDK asks for
// version 2 of the link's JSON; a Sess or an SDK that cannot give it is never read as "none".
describe('a finished private link’s agent_result, over the SDK', () => {
  const LINK = `${TEST_ORIGIN}/n/${CODE}`;
  const HELP = { what: 'w', answer: 'a', wait: 'x', keep: 'k', tools: 't', guide: 'g' };
  const CARD = { title: 'Order placed', text: 'Confirmed.', rows: [{ label: 'Order', value: 'PO-2041' }] };
  /** A Sess before (`knows` false: the header is ignored) or after version 2. */
  const serve = (knows: boolean, result?: unknown) => {
    const asked: (string | null)[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
        const version = new Headers(init?.headers).get('sess-link-version');
        asked.push(version);
        const two = knows && version === '2';
        return new Response(
          JSON.stringify({
            version: two ? 2 : 1,
            state: 'completed',
            surface_revision: 1,
            ...(two && result !== undefined ? { result } : {}),
            help: HELP,
          }),
          { headers: { 'content-type': 'application/json' } },
        );
      }),
    );
    return asked;
  };
  const read = async (ns?: unknown) => {
    const config = { allowInsecureLocalhost: false } as AdapterConfig;
    const links = (ns === undefined ? sdkLinkOperations(config) : sdkLinkOperations(config, ns))!;
    const binding = grantBinding({
      origin: API_ORIGIN,
      workspaceId: 'wks_synthetic',
      principalId: 'usr_synthetic',
      clientId: 'client_synthetic',
      grantId: 'grant_result',
      grantGeneration: 'g1',
    });
    const out = await new LinkAnswering({
      store: new MemoryAnswerBackend().view(binding),
      links,
      apiOrigin: API_ORIGIN,
      allowInsecureLocalhost: false,
      diagnostics: () => {},
    }).read(LINK);
    if (!('link' in out)) throw new Error('expected a read');
    return out.link.agent_result;
  };

  it('given, none and not available, as the Sess it reads can say', async () => {
    const { sdk } = await load();
    const asked = serve(true, CARD);
    expect(await read(sdk)).toEqual({
      status: 'given',
      signed: false,
      trusted: false,
      result: CARD,
      note: AGENT_RESULT_NOTES.given,
    });
    expect(asked).toEqual(['2']);
    serve(true);
    expect(await read(sdk)).toEqual({ status: 'none', note: AGENT_RESULT_NOTES.none });
    serve(false, CARD);
    expect(await read(sdk)).toEqual({ status: 'not_available', note: AGENT_RESULT_NOTES.not_available });
  });

  it('the installed SDK: one that never asks for it reads as not available, never as none', async () => {
    const asked = serve(true, CARD);
    const said = await read();
    // 0.11.0 sends no header and gives no member; 0.12.0 asks.
    expect(said?.status).toBe(asked[0] === '2' ? 'given' : 'not_available');
    expect(asked).toHaveLength(1);
  });

  it('a 406 leaves the SDK as one final refusal', async () => {
    const { sdk } = await load();
    const fetch = vi.fn(async () => new Response(null, { status: 406 }));
    vi.stubGlobal('fetch', fetch);
    const ops = sdkLinkOperations({ allowInsecureLocalhost: false } as AdapterConfig, sdk) as LinkOperations;
    await expect(ops.read(LINK)).rejects.toMatchObject({ kind: 'api', status: 406, attempts: 1 });
    expect(fetch).toHaveBeenCalledTimes(1);
  });
});
