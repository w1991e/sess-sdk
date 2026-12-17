// L-1047: sessions.exportDecisionBundle, the owner's export of one accepted answer's decision bundle
// (GET /v1/sessions/{id}/events/{event_id}/bundle, exportDecisionBundle in contract/openapi.json).
// The bundles served here are real signed material: the shared bundle-v1 and bundle-v2 corpora's
// valid vectors, signed with their labelled test-only Ed25519 seeds and checked against the frozen
// digests in bundles.test.ts and bundles-v2.test.ts. The server is a stubbed fetch: no network call
// is made to any host. Never print a receipt or key material.
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import { Sess, SessError, type ExportedDecisionBundle } from '../../src/index.js';
import { verifyDecisionBundle } from '../../src/receipts/index.js';
import { API_KEY, RESPONSE, SESSION_ID, apiError, json, session } from '../fixtures/api.js';
import {
  CORPUS_ISSUER,
  CORPUS_NOW,
  FULL_CONTEXT,
  buildCorpusVectors,
  corpusTrustedKeys,
} from '../fixtures/bundle/corpus-vectors.js';
import { buildCorpusV2Vectors } from '../fixtures/bundle/corpus-v2-vectors.js';

const CORPUS_SESSION = FULL_CONTEXT.sessionId as string;
const CORPUS_EVENT = FULL_CONTEXT.eventId as string;
const BUNDLE_PATH = `/v1/sessions/${CORPUS_SESSION}/events/${CORPUS_EVENT}/bundle`;
const OTHER_OWNER_KEY = 'test-other-workspace-credential';

async function realBundle(version: 1 | 2): Promise<unknown> {
  const vectors = version === 1 ? await buildCorpusVectors() : await buildCorpusV2Vectors();
  const id = version === 1 ? 'valid-full-context' : 'v2-valid-full-context';
  const found = vectors.find((v) => v.id === id);
  if (!found) throw new Error(`no corpus vector ${id}`);
  return found.bundle;
}

function headerOf(init: RequestInit | undefined, name: string): string | undefined {
  return new Headers(init?.headers).get(name) ?? undefined;
}

/** A stubbed Sess that serves the bundle to its owner's key only, as the contract states. */
function owner(bundle: unknown) {
  const calls: { url: string; init?: RequestInit }[] = [];
  const fetch = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(url), init });
    if (headerOf(init, 'authorization') !== `Bearer ${API_KEY}`) return apiError(404, 'SESSION_NOT_FOUND');
    if (new URL(String(url)).pathname !== BUNDLE_PATH) return apiError(404, 'NOT_FOUND');
    return json(bundle, 200, { 'cache-control': 'no-store, no-transform', 'referrer-policy': 'no-referrer' });
  }) as unknown as typeof globalThis.fetch;
  return { fetch, calls };
}

describe('sessions.exportDecisionBundle (L-1047)', () => {
  it.each([1, 2] as const)(
    'exports a real accepted answer (bundle-v%i) that verifyDecisionBundle accepts unchanged',
    async (version) => {
      const bundle = await realBundle(version);
      const { fetch } = owner(bundle);
      const exported = await new Sess({ apiKey: API_KEY, fetch }).sessions.exportDecisionBundle(
        CORPUS_SESSION,
        CORPUS_EVENT,
      );
      // Exactly what the server returned: no member added, removed or rebuilt.
      expect(exported.data).toEqual(bundle);
      expect(exported.meta.status).toBe(200);
      const data: ExportedDecisionBundle = exported.data;
      expect(data.version).toBe(version);
      const result = await verifyDecisionBundle(exported.data, {
        issuer: CORPUS_ISSUER,
        trustedKeys: corpusTrustedKeys(),
        expectedContext: FULL_CONTEXT,
        now: CORPUS_NOW,
      });
      expect(result).toMatchObject({
        valid: true,
        reason: null,
        content: 'verified',
        application_purpose: 'matched_caller_context',
      });
      expect(result.context.status).toBe('verified');
      // The export changes nothing about the verdict: the same as the bundle checked directly.
      expect(
        await verifyDecisionBundle(bundle, {
          issuer: CORPUS_ISSUER,
          trustedKeys: corpusTrustedKeys(),
          expectedContext: FULL_CONTEXT,
          now: CORPUS_NOW,
        }),
      ).toEqual(result);
    },
  );

  it('sends one GET to the exact path, with the key in the Authorization header and nowhere else', async () => {
    const { fetch, calls } = owner(await realBundle(2));
    await new Sess({ apiKey: API_KEY, fetch }).sessions.exportDecisionBundle(CORPUS_SESSION, CORPUS_EVENT);
    expect(calls).toHaveLength(1);
    const [{ url, init }] = calls as [{ url: string; init?: RequestInit }];
    const parsed = new URL(url);
    expect(`${parsed.origin}${parsed.pathname}`).toBe(`https://api.sess.si${BUNDLE_PATH}`);
    expect(parsed.search).toBe('');
    expect(parsed.hash).toBe('');
    expect(url).not.toContain(API_KEY);
    expect(init?.method).toBe('GET');
    expect(init?.body).toBeUndefined();
    expect(headerOf(init, 'authorization')).toBe(`Bearer ${API_KEY}`);
    expect(headerOf(init, 'accept')).toBe('application/json');
    expect(headerOf(init, 'if-match')).toBeUndefined();
    expect(headerOf(init, 'idempotency-key')).toBeUndefined();
    expect(init?.redirect).toBe('manual');
    expect(init?.credentials).toBe('omit');
  });

  it('encodes the Session and Event IDs as path segments', async () => {
    const calls: string[] = [];
    const fetch = vi.fn(async (url: string | URL | Request) => {
      calls.push(String(url));
      return apiError(400, 'INVALID_SCHEMA');
    }) as unknown as typeof globalThis.fetch;
    await expect(
      new Sess({ apiKey: API_KEY, fetch }).sessions.exportDecisionBundle(SESSION_ID, 'evt/../x?y#z'),
    ).rejects.toMatchObject({ kind: 'api', status: 400, code: 'INVALID_SCHEMA' });
    expect(new URL(calls[0] as string).pathname).toBe(
      `/v1/sessions/${SESSION_ID}/events/evt%2F..%2Fx%3Fy%23z/bundle`,
    );
  });

  it("refuses another workspace's key with Sess's 404, unchanged, and is not retried", async () => {
    const { fetch, calls } = owner(await realBundle(2));
    const error = await new Sess({ apiKey: OTHER_OWNER_KEY, fetch, maxRetries: 10 }).sessions
      .exportDecisionBundle(CORPUS_SESSION, CORPUS_EVENT)
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(SessError);
    expect(error).toMatchObject({
      kind: 'api',
      status: 404,
      code: 'SESSION_NOT_FOUND',
      operation: 'sessions.exportDecisionBundle',
      attempts: 1,
    });
    expect(calls).toHaveLength(1);
    expect(headerOf(calls[0]?.init, 'authorization')).toBe(`Bearer ${OTHER_OWNER_KEY}`);
  });

  it.each([
    // The contract's documented refusals for exportDecisionBundle, each passed through as is.
    ['an Event that is not an accepted answer with a receipt', 404, 'NOT_FOUND'],
    ["a Session your workspace does not have (another owner's)", 404, 'SESSION_NOT_FOUND'],
    ['a restricted receipt', 409, 'EVIDENCE_RESTRICTED'],
    ['a deleted receipt (its tombstone only)', 410, 'EVIDENCE_DELETED'],
    ['a value that is not an event ID', 400, 'INVALID_SCHEMA'],
    ['a key Sess does not accept', 401, 'UNAUTHORIZED'],
  ] as const)('passes through %s as SessError %i %s, once', async (_, status, code) => {
    const fetch = vi.fn(async () => apiError(status, code));
    const error = await new Sess({ apiKey: API_KEY, fetch, maxRetries: 10 }).sessions
      .exportDecisionBundle(CORPUS_SESSION, CORPUS_EVENT)
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(SessError);
    expect(error).toMatchObject({
      kind: 'api',
      status,
      code,
      requestId: 'request-123',
      operation: 'sessions.exportDecisionBundle',
      attempts: 1,
    });
    // A read: no write outcome; the server's own message is never relayed.
    expect((error as SessError).outcome).toBeUndefined();
    expect((error as SessError).message).not.toContain('remote secret');
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('retries a transient refusal only as the transport retries any safe read', async () => {
    const bundle = await realBundle(1);
    const fetch = vi
      .fn()
      .mockResolvedValueOnce(apiError(503, 'SERVICE_UNAVAILABLE'))
      .mockResolvedValueOnce(json(bundle));
    const exported = await new Sess({
      apiKey: API_KEY,
      fetch: fetch as unknown as typeof globalThis.fetch,
      maxRetries: 1,
    }).sessions.exportDecisionBundle(CORPUS_SESSION, CORPUS_EVENT);
    expect(exported.data).toEqual(bundle);
    expect(exported.meta.attempts).toBe(2);

    const busy = vi.fn(async () => apiError(503, 'SERVICE_UNAVAILABLE'));
    await expect(
      new Sess({ apiKey: API_KEY, fetch: busy, maxRetries: 0 }).sessions.exportDecisionBundle(
        CORPUS_SESSION,
        CORPUS_EVENT,
      ),
    ).rejects.toMatchObject({ kind: 'api', status: 503, code: 'SERVICE_UNAVAILABLE', attempts: 1 });
    expect(busy).toHaveBeenCalledTimes(1);
  });

  it.each([null, [], 'bundle', {}, { type: 'sess.kept' }])(
    'refuses a success body that is not a decision bundle as a protocol fault',
    async (body) => {
      const fetch = vi.fn(async () => json(body));
      await expect(
        new Sess({ apiKey: API_KEY, fetch, maxRetries: 10 }).sessions.exportDecisionBundle(
          CORPUS_SESSION,
          CORPUS_EVENT,
        ),
      ).rejects.toMatchObject({ kind: 'protocol', code: 'INVALID_RESPONSE', attempts: 1 });
      expect(fetch).toHaveBeenCalledTimes(1);
    },
  );

  type Body = Record<string, unknown> & {
    content: Record<string, unknown>;
    keys: { keys: Record<string, unknown>[] };
  };
  it.each([
    // A version the contract snapshot does not describe fails closed, like the rest of the client.
    ['a version the contract does not describe (3)', (b: Body) => ({ ...b, version: 3 })],
    ['a version that is not a number', (b: Body) => ({ ...b, version: '2' })],
    ['only its type', () => ({ type: 'sess.decision-bundle' })],
    ['no receipt', ({ receipt: _, ...b }: Body) => b],
    ['a receipt that is not a string', (b: Body) => ({ ...b, receipt: 1 })],
    ['no content', ({ content: _, ...b }: Body) => b],
    ['content without its input', (b: Body) => ({ ...b, content: { surface: b.content.surface } })],
    [
      'content whose surface is not an object',
      (b: Body) => ({ ...b, content: { ...b.content, surface: [] } }),
    ],
    ['no keys', ({ keys: _, ...b }: Body) => b],
    ['keys that are not a list', (b: Body) => ({ ...b, keys: { keys: {} } })],
    ['a key of another type', (b: Body) => ({ ...b, keys: { keys: [{ ...b.keys.keys[0], kty: 'EC' }] } })],
    ['a key with no kid', (b: Body) => ({ ...b, keys: { keys: [{ ...b.keys.keys[0], kid: undefined }] } })],
    [
      'a key of another algorithm',
      (b: Body) => ({ ...b, keys: { keys: [{ ...b.keys.keys[0], alg: 'RS256' }] } }),
    ],
    ['a key with no x', (b: Body) => ({ ...b, keys: { keys: [{ ...b.keys.keys[0], x: undefined }] } })],
    [
      'a key on another curve',
      (b: Body) => ({ ...b, keys: { keys: [{ ...b.keys.keys[0], crv: 'X25519' }] } }),
    ],
    ['a key for another use', (b: Body) => ({ ...b, keys: { keys: [{ ...b.keys.keys[0], use: 'enc' }] } })],
    ['a revision envelope that is not an object', (b: Body) => ({ ...b, revision_envelope: null })],
    ['an empty revision envelope', (b: Body) => ({ ...b, revision_envelope: {} })],
    [
      'a revision envelope without its titles',
      (b: Body) => {
        const { titles: _, ...envelope } = b.revision_envelope as Record<string, unknown>;
        return { ...b, revision_envelope: envelope };
      },
    ],
    [
      'a revision envelope whose titles lack owner_name',
      (b: Body) => {
        const envelope = b.revision_envelope as Record<string, unknown> & { titles: Record<string, unknown> };
        const { owner_name: _, ...titles } = envelope.titles;
        return { ...b, revision_envelope: { ...envelope, titles } };
      },
    ],
    [
      'a revision envelope whose agent_target lacks its name',
      (b: Body) => {
        const envelope = b.revision_envelope as Record<string, unknown> & {
          agent_target: Record<string, unknown>;
        };
        const { name: _, ...agentTarget } = envelope.agent_target;
        return { ...b, revision_envelope: { ...envelope, agent_target: agentTarget } };
      },
    ],
  ] as const)('refuses a body with %s as a protocol fault, before any verification', async (_, change) => {
    const body = change(structuredClone((await realBundle(2)) as Body));
    const fetch = vi.fn(async () => json(body));
    await expect(
      new Sess({ apiKey: API_KEY, fetch, maxRetries: 10 }).sessions.exportDecisionBundle(
        CORPUS_SESSION,
        CORPUS_EVENT,
      ),
    ).rejects.toMatchObject({ kind: 'protocol', code: 'INVALID_RESPONSE', attempts: 1 });
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('returns the pairings the contract allows (v1 with an envelope, v2 without) for the verifier to refuse', async () => {
    const v1 = (await realBundle(1)) as Body;
    const v2 = (await realBundle(2)) as Body;
    const v1WithEnvelope = { ...v1, revision_envelope: v2.revision_envelope };
    const { revision_envelope: _, ...v2WithoutEnvelope } = v2;
    const options = { issuer: CORPUS_ISSUER, trustedKeys: corpusTrustedKeys(), now: CORPUS_NOW };
    for (const [body, reason] of [
      [v1WithEnvelope, 'malformed'],
      [v2WithoutEnvelope, 'revision'],
    ] as const) {
      const exported = await new Sess({
        apiKey: API_KEY,
        fetch: vi.fn(async () => json(body)),
      }).sessions.exportDecisionBundle(CORPUS_SESSION, CORPUS_EVENT);
      expect(exported.data).toEqual(body);
      expect(await verifyDecisionBundle(exported.data, options)).toMatchObject({ valid: false, reason });
    }
  });

  it('returns a described bundle with a bad signature or another context as it came: the verifier refuses it', async () => {
    const vectors = await buildCorpusVectors();
    const tampered = vectors.find((v) => v.id === 'tampered-signature')?.bundle;
    expect(tampered).toBeDefined();
    const fetch = vi.fn(async () => json(tampered));
    const exported = await new Sess({ apiKey: API_KEY, fetch }).sessions.exportDecisionBundle(
      CORPUS_SESSION,
      CORPUS_EVENT,
    );
    expect(exported.data).toEqual(tampered);
    const options = { issuer: CORPUS_ISSUER, trustedKeys: corpusTrustedKeys(), now: CORPUS_NOW };
    expect(
      await verifyDecisionBundle(exported.data, { ...options, expectedContext: FULL_CONTEXT }),
    ).toMatchObject({ valid: false, reason: 'signature' });

    // A genuine bundle for another Session than the one the caller expects.
    const genuine = await realBundle(2);
    const other = await new Sess({
      apiKey: API_KEY,
      fetch: vi.fn(async () => json(genuine)),
    }).sessions.exportDecisionBundle(CORPUS_SESSION, CORPUS_EVENT);
    expect(other.data).toEqual(genuine);
    expect(
      await verifyDecisionBundle(other.data, {
        ...options,
        expectedContext: { ...FULL_CONTEXT, sessionId: 'ses_another_session' },
      }),
    ).toMatchObject({ valid: false, reason: 'context_mismatch' });
  });

  it('is never called by another client method: reading a result fetches no bundle', async () => {
    const answered = session({ revision: 2, responses: [{ ...RESPONSE }] });
    const paths: string[] = [];
    const fetch = vi.fn(async (url: string | URL | Request) => {
      const path = new URL(String(url)).pathname;
      paths.push(path);
      if (path.endsWith('/surfaces/1'))
        return json({
          id: SESSION_ID,
          revision: 1,
          interaction: answered.interaction,
          response_schema: answered.response_schema,
        });
      if (path.endsWith('/events')) return json({ id: SESSION_ID, events: [] });
      if (path.endsWith('/deliveries')) return json({ id: SESSION_ID, deliveries: [] });
      return json(answered, 200, { etag: '"one"' });
    }) as unknown as typeof globalThis.fetch;
    const sdk = new Sess({ apiKey: API_KEY, fetch });
    await sdk.sessions.retrieve(SESSION_ID);
    await sdk.sessions.listEvents(SESSION_ID);
    await sdk.sessions.retrieveSurface(SESSION_ID, 1);
    await sdk.sessions.listDeliveries(SESSION_ID);
    expect((await sdk.sessions.waitForResponse(SESSION_ID, { revision: 1 })).response.event_id).toBe(
      RESPONSE.event_id,
    );
    expect(paths.length).toBeGreaterThan(0);
    expect(paths.filter((p) => p.endsWith('/bundle'))).toEqual([]);

    // And in the source: the bundle route is named once, in this method, and nothing calls it.
    const root = fileURLToPath(new URL('../../src/', import.meta.url));
    const files = (dir: string): string[] =>
      readdirSync(dir).flatMap((name) => {
        const path = join(dir, name);
        if (statSync(path).isDirectory()) return name === 'generated' ? [] : files(path);
        return path.endsWith('.ts') ? [path] : [];
      });
    const naming = files(root).filter((file) => /\/bundle`/.test(readFileSync(file, 'utf8')));
    expect(naming.map((file) => file.slice(root.length))).toEqual(['sessions.ts']);
    // Code lines only: documentation comments may name the method.
    const code = (file: string) =>
      readFileSync(file, 'utf8')
        .split('\n')
        .filter((line) => !/^\s*(\*|\/\/|\/\*)/.test(line))
        .join('\n');
    const callers = files(root).filter((file) => /exportDecisionBundle\s*\(/.test(code(file)));
    expect(callers.map((file) => file.slice(root.length))).toEqual(['sessions.ts']);
    const sessionsCode = code(join(root, 'sessions.ts'));
    expect(sessionsCode.match(/exportDecisionBundle\s*\(/g)).toHaveLength(1);
    expect(sessionsCode).not.toMatch(/\.exportDecisionBundle\s*\(/);
  });
});
