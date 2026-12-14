// sess_answer's link operations over the SDK's real cryptographic check (Sess car e). The SDK is
// the repository root's source, whose `checkKeptAnswer` is what `answer` runs itself; the signed
// file is built with the SDK's own test fixtures (tests/fixtures/kept.ts, the bundle corpus's
// public test-only keys). Sess is a local fake: nothing leaves this process.
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { answeringAvailable, sdkLinkOperations, type LinkSdk } from '../src/answer-sdk.js';
import type { AdapterConfig } from '../src/config.js';
import type { LinkOperations } from '../src/answer.js';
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
