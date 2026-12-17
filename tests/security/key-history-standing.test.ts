// The key history in the receipt checks (Sess L-198, the key history's car 4; ASTRA-93-1). The
// historical check is a function of its own, checkReceiptAuthenticity: a decision bundle judged at
// its receipt's signed `iat`, checked under the issuer's key history, then by its key's standing:
// car 3's window rule and its four reasons (key_window, key_compromised, key_trust_unavailable,
// key_withdrawn), each a typed refusal, never a third verdict, with the signing key's status and
// dates as typed fields. Crossing `exp` never changes its verdict. The live checks
// (verifyDecisionReceipt, verifyDecisionBundle, verifyClosingReceipt, receipts.verifyResponse and
// receipts.verifyClosing) take no key history and keep refusing at `exp`. The command's
// programmatic key history (CliIo.keyHistory, no flag; L-462) uses the internal closing check.
// Every key here is a throwaway key generated in this test.
import { generateKeyPairSync, type KeyObject } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { inspect } from 'node:util';
import { CompactSign } from 'jose';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { checkClosingAuthenticity, checkReceiptAuthenticity } from '../../src/receipts/authenticity.js';
import { verifyDecisionBundle } from '../../src/receipts/bundle.js';
import { verifyClosingReceipt, verifyClosingReceiptWith } from '../../src/receipts/closing.js';
import { KEY_STANDING_REJECTIONS } from '../../src/receipts/index.js';
import {
  keyHistoryLoader,
  keyStandingError,
  RECEIPT_KEY_HISTORY_PATH,
  type ReceiptKeyHistory,
} from '../../src/receipts/key-history.js';
import { createReceiptResource, type VerificationRequestOptions } from '../../src/receipts/resource.js';
import {
  KEY_SET_MESSAGES,
  verifyDecisionReceipt,
  verifyRendererIdentities,
} from '../../src/receipts/verify.js';
import { closingClaimsOf } from '../fixtures/bundle/closing-corpus-vectors.js';
import {
  canonicalJson,
  claimsOf,
  CORPUS_AUDIENCE,
  CORPUS_INPUT,
  CORPUS_ISSUER,
  CORPUS_KEYS,
  CORPUS_SURFACE,
  corpusPrivateKey,
  corpusPublicJwks,
  corpusTrustedKeys,
} from '../fixtures/bundle/corpus-vectors.js';
import { closingReceipt, KEPT_SESSION, roundReceipt } from '../fixtures/kept.js';
import * as publicReceipts from '../../src/receipts/index.js';
import { SessError } from '../../src/errors.js';
import {
  fixture,
  independentCanonical,
  issuer as FIXTURE_ISSUER,
  now,
  sessionId,
  signPayload,
} from './fixtures.js';

/** D7 as the founder signed it on 2026-12-02 at 17:29Z (part E), word for word. */
const D7_SIGNED =
  "`verifyResponse` and `verifyDecisionBundle` answer whether an app may act on a receipt now, and refuse it after its expiry. To ask whether a record is genuine, before or after a receipt's expiry, use `checkReceiptAuthenticity` for a decision bundle and `checkClosingAuthenticity` for a closing receipt. A record that fails comes back as a result, not an error: `valid` is false and `reason` says why. Invalid arguments throw a TypeError. With `keyHistory: 'fetch'`, or a key history you hold, each also checks the signing key against Sess's key history at the time the receipt was signed, and returns the key's status and dates when the record passes or fails on its key. The reasons this adds are `key_window`, `key_compromised`, `key_withdrawn` and `key_trust_unavailable`.";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

interface Throwaway {
  kid: string;
  privateKey: KeyObject;
  jwk: { kty: 'OKP'; crv: 'Ed25519'; x: string; kid: string; alg: 'EdDSA'; use: 'sig' };
}

function throwaway(kid: string): Throwaway {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const x = String(publicKey.export({ format: 'jwk' }).x);
  return { kid, privateKey, jwk: { kty: 'OKP', crv: 'Ed25519', x, kid, alg: 'EdDSA', use: 'sig' } };
}

/** An instant of the history: whole seconds plus `ms` milliseconds. */
const at = (seconds: number, ms = 0) => new Date(seconds * 1000 + ms).toISOString();

type Entry = Record<string, unknown>;
const base = (key: Throwaway, issuer: string) => ({
  kid: key.kid,
  issuer,
  uses: ['receipt', 'archival_core'],
  public_jwk: key.jwk,
});
const active = (key: Throwaway, issuer: string, from: string): Entry => ({
  ...base(key, issuer),
  activated_at: from,
  retired_at: null,
  status: 'active',
  reason: 'Current.',
  material: 'published',
});
const retired = (key: Throwaway, issuer: string, from: string, until: string): Entry => ({
  ...base(key, issuer),
  activated_at: from,
  retired_at: until,
  status: 'retired',
  reason: 'Rotated.',
  material: 'published',
});
const compromised = (key: Throwaway, issuer: string, from: string, cutoff: string): Entry => ({
  ...base(key, issuer),
  activated_at: from,
  retired_at: null,
  status: 'compromised',
  reason: 'Leaked.',
  compromised_from: cutoff,
  compromise_discovered_at: '2030-01-01T00:00:00.000Z',
  compromise_published_at: '2030-01-02T00:00:00.000Z',
  material: 'published',
});
const withdrawn = (key: Throwaway, issuer: string, from: string, until: string): Entry => ({
  kid: key.kid,
  issuer,
  uses: ['receipt'],
  activated_at: from,
  retired_at: until,
  status: 'retired',
  reason: 'Nothing it signed remains.',
  material: 'withdrawn',
  withdrawn_at: '2030-01-01T00:00:00.000Z',
});
const historyOf = (...keys: Entry[]) => ({ version: 1, revision: 1, keys }) as unknown as ReceiptKeyHistory;

/** A served history document behind a stubbed global fetch; records every request. */
function serveGlobally(body: unknown, status = 200) {
  const calls: string[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string) => {
      calls.push(url);
      if (body instanceof Error) throw body;
      return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
    }),
  );
  return calls;
}

/** The test's clock, for Date only (the check's `checked_at` and the live check's `now`). */
const clockAt = (seconds: number) => vi.useFakeTimers({ now: seconds * 1000, toFake: ['Date'] });

/** A decision bundle over the corpus claims, its receipt signed by `key`. */
async function corpusBundle(key: Throwaway, over: Parameters<typeof claimsOf>[0] = {}) {
  const claims = claimsOf(over);
  const receipt = await new CompactSign(new TextEncoder().encode(canonicalJson(claims)))
    .setProtectedHeader({ alg: 'EdDSA', kid: key.kid, typ: 'sess-receipt+jwt' })
    .sign(key.privateKey);
  const bundle = (input: unknown = CORPUS_INPUT, r: string = receipt) => ({
    type: 'sess.decision-bundle',
    version: 1,
    receipt: r,
    content: { surface: CORPUS_SURFACE, input },
    keys: { keys: [key.jwk] },
  });
  return { iat: claims.iat as number, exp: claims.exp as number, receipt, bundle };
}

const b64url = (value: unknown) => Buffer.from(JSON.stringify(value), 'utf8').toString('base64url');

/** A compact JWS with this header and payload and a signature that never verifies. */
const unsignedJws = (header: Record<string, unknown>, payload: unknown) =>
  `${b64url(header)}.${b64url(payload)}.${'A'.repeat(86)}`;

/** Signs these exact payload bytes (canonical or not) under `key` with this header. */
const signBytes = (key: Throwaway, header: Record<string, unknown>, bytes: string) =>
  new CompactSign(new TextEncoder().encode(bytes))
    .setProtectedHeader({ alg: 'EdDSA', ...header } as { alg: string })
    .sign(key.privateKey);

/** The same members in reverse order: valid JSON, not RFC 8785 canonical. */
const reversedJson = (o: Record<string, unknown>) =>
  JSON.stringify(Object.fromEntries(Object.entries(o).reverse()));

// ------------------------------------------------------------------------------------------------
// The live checks take no key history (ASTRA-93-1: the historical interface is a function of its
// own; the live checks keep refusing at `exp`)
// ------------------------------------------------------------------------------------------------

describe('the live checks take no key history and keep refusing at exp', async () => {
  const key = throwaway('live-1');
  const outside = (iat: number) => historyOf(retired(key, CORPUS_ISSUER, at(iat - 9), at(iat - 1)));

  it('verifyDecisionReceipt: no history is read, and it refuses at exp, not one second before', async () => {
    const calls = serveGlobally(new Error('no network in this test'));
    const f = fixture();
    const receipt = signPayload(
      independentCanonical(f.claims),
      { alg: 'EdDSA', kid: key.kid, typ: 'sess-receipt+jwt' },
      key.privateKey,
    );
    const input = { ...f.input, receipt, keys: { keys: [key.jwk] } };
    const options = { keyHistory: 'fetch' } as never as object;
    await expect(
      verifyDecisionReceipt(input, { ...options, now: new Date((f.claims.exp - 1) * 1000) }),
    ).resolves.toMatchObject({ iat: f.claims.iat });
    await expect(
      verifyDecisionReceipt(input, { ...options, now: new Date(f.claims.exp * 1000) }),
    ).rejects.toMatchObject({ code: 'RECEIPT_EXPIRED' });
    expect(calls).toHaveLength(0);
  });

  it('verifyDecisionBundle: a key history passed anyway is not read, and the result has no signing_key', async () => {
    const calls = serveGlobally(new Error('no network in this test'));
    const { iat, exp, bundle } = await corpusBundle(key);
    const options = {
      issuer: CORPUS_ISSUER,
      trustedKeys: { keys: [key.jwk] },
      expectedContext: { audience: CORPUS_AUDIENCE },
      keyHistory: outside(iat),
    } as never as Parameters<typeof verifyDecisionBundle>[1];
    const before = await verifyDecisionBundle(bundle(), { ...options, now: new Date((exp - 1) * 1000) });
    expect(before).toMatchObject({ valid: true, reason: null });
    expect(before).not.toHaveProperty('signing_key');
    await expect(
      verifyDecisionBundle(bundle(), { ...options, now: new Date(exp * 1000) }),
    ).resolves.toMatchObject({ valid: false, reason: 'expired' });
    expect(calls).toHaveLength(0);
  });

  it('verifyClosingReceipt: a key history passed anyway is not read', async () => {
    const calls = serveGlobally(new Error('no network in this test'));
    const issuedAt = new Date('2026-10-09T12:20:01.000Z');
    const claims = closingClaimsOf({
      issuer: CORPUS_ISSUER,
      workspaceId: CORPUS_AUDIENCE,
      sessionId: 'ses_corpus_session_1',
      closureId: 'cls_corpus_closure_1',
      cause: 'completed_by_owner',
      terminalEventId: 'evt_corpus_end',
      effectiveEndAt: new Date('2026-10-09T12:20:00.000Z'),
      recordedAt: new Date('2026-10-09T12:20:00.000Z'),
      issuedAt,
      rounds: ['a.b.c'],
    } as Parameters<typeof closingClaimsOf>[0]);
    const receipt = await new CompactSign(new TextEncoder().encode(canonicalJson(claims)))
      .setProtectedHeader({ alg: 'EdDSA', kid: key.kid, typ: 'sess-closing-receipt+jwt' })
      .sign(key.privateKey);
    await expect(
      verifyClosingReceipt(
        { receipt, issuer: CORPUS_ISSUER, audience: CORPUS_AUDIENCE, keys: { keys: [key.jwk] } },
        { keyHistory: 'fetch' } as never,
      ),
    ).resolves.toMatchObject({ iat: issuedAt.getTime() / 1000 });
    expect(calls).toHaveLength(0);
  });

  it('receipts.verifyResponse: a key history passed anyway is not read, and the result has no signingKey', async () => {
    vi.useFakeTimers({ now });
    const f = fixture();
    const receipt = signPayload(
      independentCanonical(f.claims),
      { alg: 'EdDSA', kid: key.kid, typ: 'sess-receipt+jwt' },
      key.privateKey,
    );
    const response = { ...f.response, receipt };
    const session = { ...f.session, responses: [response] };
    const publicGet = vi.fn(async (_path: string, _options: VerificationRequestOptions) => ({
      data: { keys: [key.jwk] },
      meta: { status: 200, attempts: 1 },
    }));
    const resource = createReceiptResource({
      receiptIssuer: FIXTURE_ISSUER,
      operationTimeoutMs: 1000,
      baseUrl: FIXTURE_ISSUER,
      retrieveSession: async () => ({
        data: structuredClone(session),
        meta: { status: 200, attempts: 1, etag: '"current-1"', workspaceId: f.claims.aud },
      }),
      retrieveSurface: async () => ({ data: structuredClone(f.surface), meta: { status: 200, attempts: 1 } }),
      publicGet,
    });
    const verified = await resource.verifyResponse({ sessionId, response }, {
      keyHistory: 'fetch',
    } as never);
    expect(verified.claims.iat).toBe(f.claims.iat);
    expect(verified).not.toHaveProperty('signingKey');
    expect(publicGet.mock.calls.map(([path]) => path)).not.toContain(RECEIPT_KEY_HISTORY_PATH);
  });
});

// ------------------------------------------------------------------------------------------------
// checkReceiptAuthenticity: before, at and after `exp` (ASTRA-93-1's controls)
// ------------------------------------------------------------------------------------------------

describe('checkReceiptAuthenticity: crossing exp changes nothing', async () => {
  const key = throwaway('hist-exp');
  const { iat, exp, bundle } = await corpusBundle(key);
  const live = { issuer: CORPUS_ISSUER, trustedKeys: { keys: [key.jwk] } };
  const options = { ...live, expectedContext: { audience: CORPUS_AUDIENCE } };
  // Before, at and after `exp`, and a year after.
  const moments = [exp - 1, exp, exp + 1, exp + 365 * 86_400];
  /** The result without the two members that name the moment of the check. */
  const timeless = ({
    checked_at: _checked,
    live_eligibility,
    ...rest
  }: Awaited<ReturnType<typeof checkReceiptAuthenticity>>) => ({
    ...rest,
    live_eligibility: live_eligibility && { expires_at: live_eligibility.expires_at },
  });

  it('the live check: valid one second before exp, expired at exp and after', async () => {
    const reasons = [];
    for (const t of moments) {
      clockAt(t);
      reasons.push((await verifyDecisionBundle(bundle(), options)).reason);
    }
    expect(reasons).toEqual([null, 'expired', 'expired', 'expired']);
  });

  it.each([
    ['an active key', () => historyOf(active(key, CORPUS_ISSUER, at(iat - 60)))],
    ['a retired key inside its window', () => historyOf(retired(key, CORPUS_ISSUER, at(iat - 60), at(iat)))],
  ])(
    'with %s: Verified before, at and after exp, the same key facts, exp reported as a fact',
    async (_name, history) => {
      const results = [];
      for (const t of moments) {
        clockAt(t);
        results.push(await checkReceiptAuthenticity(bundle(), { ...options, keyHistory: history() }));
      }
      for (const r of results)
        expect(r).toMatchObject({
          valid: true,
          reason: null,
          check: 'authenticity_at_signing',
          judged_at: at(iat),
          signing_time: { answered_at: expect.any(String), public_timestamp_verified: false },
          signing_key: { kid: key.kid, activated_at: at(iat - 60) },
          live_eligibility: { expires_at: at(exp) },
        });
      expect(results.map((r) => r.live_eligibility?.expired)).toEqual([false, true, true, true]);
      expect(results.map((r) => r.checked_at)).toEqual(moments.map((t) => at(t)));
      // Identical evidence and key status: identical results, but for the moment of the check.
      const [first, ...others] = results.map(timeless);
      for (const other of others) expect(other).toEqual(first);
    },
  );

  it('without a key history (trusted keys only): Verified before, at and after exp, signing_key null', async () => {
    for (const t of moments) {
      clockAt(t);
      await expect(checkReceiptAuthenticity(bundle(), options)).resolves.toMatchObject({
        valid: true,
        reason: null,
        signing_key: null,
      });
    }
  });

  it.each([
    ['key_window', () => historyOf(retired(key, CORPUS_ISSUER, at(iat - 9), at(iat - 1)))],
    ['key_compromised', () => historyOf(compromised(key, CORPUS_ISSUER, at(iat - 9), at(iat + 86_400)))],
    ['key_withdrawn', () => historyOf(withdrawn(key, CORPUS_ISSUER, at(iat - 9), at(iat + 9)))],
  ])('refused as %s before, at and after exp alike, with the same key facts', async (reason, history) => {
    const results = [];
    for (const t of moments) {
      clockAt(t);
      results.push(await checkReceiptAuthenticity(bundle(), { ...options, keyHistory: history() }));
    }
    for (const r of results)
      expect(r).toMatchObject({
        valid: false,
        reason,
        live_eligibility: null,
        signing_key: { kid: key.kid },
      });
    const [first, ...others] = results.map(timeless);
    for (const other of others) expect(other).toEqual(first);
  });

  it('altered contents, a broken signature and a wrong context are refused before, at and after exp', async () => {
    const history = historyOf(active(key, CORPUS_ISSUER, at(iat - 60)));
    const [h, p] = bundle().receipt.split('.');
    for (const t of moments) {
      clockAt(t);
      await expect(
        checkReceiptAuthenticity(bundle({ approved: false }), { ...options, keyHistory: history }),
      ).resolves.toMatchObject({ valid: false, reason: 'input_mismatch', signing_key: null });
      await expect(
        checkReceiptAuthenticity(bundle(CORPUS_INPUT, `${h}.${p}.${'A'.repeat(86)}`), {
          ...options,
          keyHistory: history,
        }),
      ).resolves.toMatchObject({ valid: false, reason: 'signature', signing_key: null });
      await expect(
        checkReceiptAuthenticity(bundle(), {
          ...options,
          keyHistory: history,
          expectedContext: { audience: CORPUS_AUDIENCE, sessionId: 'ses_someone_else' },
        }),
      ).resolves.toMatchObject({ valid: false, reason: 'context_mismatch', signing_key: null });
      await expect(
        checkReceiptAuthenticity(bundle(), { ...live, issuer: 'https://other.example', keyHistory: history }),
      ).resolves.toMatchObject({ valid: false });
    }
  });

  it('a receipt signed in the future is not_yet_valid; a forged one is still a forgery', async () => {
    const history = historyOf(active(key, CORPUS_ISSUER, at(iat - 60)));
    clockAt(iat - 61);
    await expect(
      checkReceiptAuthenticity(bundle(), { ...options, keyHistory: history }),
    ).resolves.toMatchObject({
      valid: false,
      reason: 'not_yet_valid',
      signing_key: null,
    });
    const [h, p] = bundle().receipt.split('.');
    await expect(
      checkReceiptAuthenticity(bundle(CORPUS_INPUT, `${h}.${p}.${'A'.repeat(86)}`), {
        ...options,
        keyHistory: history,
      }),
    ).resolves.toMatchObject({ valid: false, reason: 'signature' });
    // Within the clock tolerance it is judged as usual.
    clockAt(iat - 60);
    await expect(
      checkReceiptAuthenticity(bundle(), { ...options, keyHistory: history }),
    ).resolves.toMatchObject({
      valid: true,
    });
  });
});

// ------------------------------------------------------------------------------------------------
// checkReceiptAuthenticity: the window rule, the reasons and the options
// ------------------------------------------------------------------------------------------------

describe('checkReceiptAuthenticity with a key history', async () => {
  const key = throwaway('hist-b');
  const { iat, receipt, bundle } = await corpusBundle(key);
  const options = {
    issuer: CORPUS_ISSUER,
    trustedKeys: { keys: [key.jwk] },
    expectedContext: { audience: CORPUS_AUDIENCE },
  };
  const check = (history: unknown, b: unknown = bundle()) =>
    checkReceiptAuthenticity(b, { ...options, keyHistory: history as ReceiptKeyHistory });
  const refusal = (reason: string) =>
    expect.objectContaining({
      valid: false,
      reason,
      check: 'authenticity_at_signing',
      content: 'not_checked',
      actor: null,
      receipt: null,
      application_purpose: 'unchecked',
      live_eligibility: null,
      signing_time: null,
    });
  const facts = (over: Record<string, unknown>) => ({
    kid: key.kid,
    status: 'active',
    activated_at: at(iat - 9),
    retired_at: null,
    compromised_from: null,
    compromise_published_at: null,
    material: 'published',
    withdrawn_at: null,
    ...over,
  });

  it('is valid at both bounds of a retired key, and key_window one second outside either', async () => {
    await expect(check(historyOf(retired(key, CORPUS_ISSUER, at(iat), at(iat))))).resolves.toMatchObject({
      valid: true,
      reason: null,
    });
    await expect(check(historyOf(retired(key, CORPUS_ISSUER, at(iat + 1), at(iat + 9))))).resolves.toEqual(
      refusal('key_window'),
    );
    await expect(check(historyOf(retired(key, CORPUS_ISSUER, at(iat - 9), at(iat - 1))))).resolves.toEqual(
      refusal('key_window'),
    );
    await expect(check(historyOf(active(key, CORPUS_ISSUER, at(iat + 1))))).resolves.toEqual(
      refusal('key_window'),
    );
  });

  it('compares at whole seconds: each bound floored', async () => {
    // Activated 999 ms into the receipt's second: the floored bound covers it.
    await expect(
      check(historyOf(retired(key, CORPUS_ISSUER, at(iat, 999), at(iat, 999)))),
    ).resolves.toMatchObject({ valid: true });
    // Retired 999 ms into the second before it: outside.
    await expect(
      check(historyOf(retired(key, CORPUS_ISSUER, at(iat - 9), at(iat - 1, 999)))),
    ).resolves.toMatchObject({ valid: false, reason: 'key_window' });
  });

  it('gives key_compromised, key_withdrawn and key_trust_unavailable', async () => {
    await expect(
      check(historyOf(compromised(key, CORPUS_ISSUER, at(iat - 9), at(iat + 86_400)))),
    ).resolves.toEqual(refusal('key_compromised'));
    await expect(check(historyOf(withdrawn(key, CORPUS_ISSUER, at(iat - 9), at(iat + 9))))).resolves.toEqual(
      refusal('key_withdrawn'),
    );
    serveGlobally(new TypeError('network down'));
    await expect(check('fetch')).resolves.toEqual(refusal('key_trust_unavailable'));
    // Nothing is checked: not even a bundle that is not one.
    await expect(check('fetch', { not: 'a bundle' })).resolves.toEqual(refusal('key_trust_unavailable'));
  });

  it("judges the key after the receipt's own checks and before the content", async () => {
    const outside = historyOf(retired(key, CORPUS_ISSUER, at(iat - 9), at(iat - 1)));
    await expect(check(outside, bundle({ approved: false }))).resolves.toEqual(refusal('key_window'));
    const [h, p] = receipt.split('.');
    await expect(check(outside, bundle(CORPUS_INPUT, `${h}.${p}.${'A'.repeat(86)}`))).resolves.toMatchObject({
      valid: false,
      reason: 'signature',
    });
  });

  it("checks under the history's material: a kid it does not list, or lists for another issuer, is unknown", async () => {
    await expect(
      check(historyOf(active(throwaway('hist-other'), CORPUS_ISSUER, at(iat - 9)))),
    ).resolves.toMatchObject({ reason: 'unknown_kid', signing_key: null });
    await expect(check(historyOf(active(key, 'https://other.example', at(iat - 9))))).resolves.toMatchObject({
      reason: 'unknown_kid',
      signing_key: null,
    });
  });

  it("returns the signing key's facts for a valid result and for a refusal for the key, null otherwise", async () => {
    await expect(check(historyOf(active(key, CORPUS_ISSUER, at(iat - 9))))).resolves.toMatchObject({
      valid: true,
      signing_key: facts({}),
    });
    await expect(
      check(historyOf(retired(key, CORPUS_ISSUER, at(iat - 9), at(iat - 1)))),
    ).resolves.toMatchObject({
      reason: 'key_window',
      signing_key: facts({ status: 'retired', retired_at: at(iat - 1) }),
    });
    await expect(
      check(historyOf(compromised(key, CORPUS_ISSUER, at(iat - 9), 'unknown'))),
    ).resolves.toMatchObject({
      reason: 'key_compromised',
      signing_key: facts({
        status: 'compromised',
        compromised_from: 'unknown',
        compromise_published_at: '2030-01-02T00:00:00.000Z',
      }),
    });
    await expect(
      check(historyOf(withdrawn(key, CORPUS_ISSUER, at(iat - 9), at(iat + 9)))),
    ).resolves.toMatchObject({
      reason: 'key_withdrawn',
      signing_key: facts({
        status: 'retired',
        retired_at: at(iat + 9),
        material: 'withdrawn',
        withdrawn_at: '2030-01-01T00:00:00.000Z',
      }),
    });
    serveGlobally(new TypeError('network down'));
    await expect(check('fetch')).resolves.toMatchObject({ signing_key: null });
    const result = await check(historyOf(compromised(key, CORPUS_ISSUER, at(iat - 9), at(iat + 86_400))));
    expect(Object.keys(result.signing_key ?? {}).sort()).toEqual(
      [
        'activated_at',
        'compromise_published_at',
        'compromised_from',
        'kid',
        'material',
        'retired_at',
        'status',
        'withdrawn_at',
      ].sort(),
    );
  });

  // The receipt's own checks, each refused for its own reason with a key history that holds the
  // key, so the refusal is never the key's.
  describe("the receipt's own checks, with a history that holds the key", () => {
    const holds = () => historyOf(active(key, CORPUS_ISSUER, at(iat - 9)));
    const payload = claimsOf();

    it('shape: a bundle that is not one is malformed, and a receipt that is not a JWS is receipt_malformed', async () => {
      await expect(check(holds(), { ...bundle(), type: 'something-else' })).resolves.toEqual(
        refusal('malformed'),
      );
      await expect(check(holds(), { not: 'a bundle' })).resolves.toEqual(refusal('malformed'));
      await expect(check(holds(), bundle(CORPUS_INPUT, 'not-a-jws'))).resolves.toEqual(
        refusal('receipt_malformed'),
      );
    });

    it('algorithm: a header that is not EdDSA is refused as algorithm', async () => {
      const jws = unsignedJws({ alg: 'HS256', kid: key.kid, typ: 'sess-receipt+jwt' }, payload);
      await expect(check(holds(), bundle(CORPUS_INPUT, jws))).resolves.toEqual(refusal('algorithm'));
    });

    it('key: a header with no kid is refused as missing_kid', async () => {
      const jws = unsignedJws({ alg: 'EdDSA', typ: 'sess-receipt+jwt' }, payload);
      await expect(check(holds(), bundle(CORPUS_INPUT, jws))).resolves.toEqual(refusal('missing_kid'));
    });

    it('type: a receipt of another typ is refused as type', async () => {
      const jws = await signBytes(key, { kid: key.kid, typ: 'JWT' }, canonicalJson(payload));
      await expect(check(holds(), bundle(CORPUS_INPUT, jws))).resolves.toEqual(refusal('type'));
    });

    it("issuer: a receipt signed by the issuer's own key for another issuer is refused as issuer", async () => {
      const other = await corpusBundle(key, { issuer: 'https://other.example' });
      await expect(check(holds(), other.bundle())).resolves.toEqual(refusal('issuer'));
    });

    it('audience: a receipt for another workspace is refused as audience', async () => {
      await expect(
        checkReceiptAuthenticity(bundle(), {
          ...options,
          keyHistory: holds(),
          expectedContext: { audience: 'wks_someone_else' },
        }),
      ).resolves.toMatchObject({
        valid: false,
        reason: 'audience',
        context: { status: 'mismatch', mismatches: ['audience'] },
        signing_key: null,
      });
    });

    it('canonical claims: non-canonical bytes, a missing claim, and exp at or before iat are refused as claims', async () => {
      const header = { kid: key.kid, typ: 'sess-receipt+jwt' };
      const nonCanonical = await signBytes(key, header, reversedJson(payload));
      await expect(check(holds(), bundle(CORPUS_INPUT, nonCanonical))).resolves.toEqual(refusal('claims'));
      const { jti: _jti, ...missing } = payload;
      const noJti = await signBytes(key, header, canonicalJson(missing));
      await expect(check(holds(), bundle(CORPUS_INPUT, noJti))).resolves.toEqual(refusal('claims'));
      // At its own signing time a receipt cannot have expired: exp = iat and exp < iat are claims
      // out of form, never `expired`.
      for (const exp of [iat, iat - 1]) {
        const early = await signBytes(key, header, canonicalJson({ ...payload, exp }));
        await expect(check(holds(), bundle(CORPUS_INPUT, early))).resolves.toEqual(refusal('claims'));
      }
    });
  });

  it("fetches with 'fetch' from the issuer, and needs no trusted keys then", async () => {
    const calls = serveGlobally(historyOf(active(key, CORPUS_ISSUER, at(iat))));
    await expect(
      checkReceiptAuthenticity(bundle(), {
        issuer: CORPUS_ISSUER,
        keyHistory: 'fetch',
        expectedContext: { audience: CORPUS_AUDIENCE },
      }),
    ).resolves.toMatchObject({ valid: true });
    expect(calls).toEqual([`${CORPUS_ISSUER}${RECEIPT_KEY_HISTORY_PATH}`]);
  });

  it('throws a TypeError only for invalid options', async () => {
    await expect(check({ version: 1 })).rejects.toBeInstanceOf(TypeError);
    await expect(check('elsewhere')).rejects.toBeInstanceOf(TypeError);
    await expect(checkReceiptAuthenticity(bundle(), { issuer: CORPUS_ISSUER })).rejects.toBeInstanceOf(
      TypeError,
    );
    await expect(
      checkReceiptAuthenticity(bundle(), { issuer: '', keyHistory: 'fetch' }),
    ).rejects.toBeInstanceOf(TypeError);
  });
});

// ------------------------------------------------------------------------------------------------
// The rotation corpus (Amendment 14 §4 item 5 as Amendment 16 §2 has it)
// ------------------------------------------------------------------------------------------------

describe('the rotation corpus', async () => {
  const old = throwaway('rot-old');
  const next = throwaway('rot-next');
  const both = { keys: [next.jwk, old.jwk] };

  it('old and new keys in the set, a receipt from each: the live verifier verifies both', async () => {
    const f = fixture();
    for (const key of [old, next]) {
      const receipt = signPayload(
        independentCanonical(f.claims),
        { alg: 'EdDSA', kid: key.kid, typ: 'sess-receipt+jwt' },
        key.privateKey,
      );
      await expect(
        verifyDecisionReceipt({ ...f.input, receipt, keys: both }, { now: new Date(now) }),
      ).resolves.toMatchObject({ iat: f.claims.iat });
    }
  });

  it('and the historical check, with the old key retired and the new one active, verifies both', async () => {
    for (const key of [old, next]) {
      const { iat, bundle } = await corpusBundle(key);
      const rotated = historyOf(
        retired(old, CORPUS_ISSUER, at(iat - 3600), at(iat)),
        active(next, CORPUS_ISSUER, at(iat)),
      );
      await expect(
        checkReceiptAuthenticity(bundle(), {
          issuer: CORPUS_ISSUER,
          keyHistory: rotated,
          expectedContext: { audience: CORPUS_AUDIENCE },
        }),
      ).resolves.toMatchObject({ valid: true, signing_key: { kid: key.kid } });
    }
  });
});

// ------------------------------------------------------------------------------------------------
// The closing receipt with a key history (internal: the command's programmatic key history)
// ------------------------------------------------------------------------------------------------

describe('verifyClosingReceiptWith a key history (internal)', async () => {
  const key = throwaway('hist-c');
  const issuedAt = new Date('2026-10-09T12:20:01.000Z');
  const iat = issuedAt.getTime() / 1000;
  const claims = closingClaimsOf({
    issuer: CORPUS_ISSUER,
    workspaceId: CORPUS_AUDIENCE,
    sessionId: 'ses_corpus_session_1',
    closureId: 'cls_corpus_closure_1',
    cause: 'completed_by_owner',
    terminalEventId: 'evt_corpus_end',
    effectiveEndAt: new Date('2026-10-09T12:20:00.000Z'),
    recordedAt: new Date('2026-10-09T12:20:00.000Z'),
    issuedAt,
    rounds: ['a.b.c'],
  } as Parameters<typeof closingClaimsOf>[0]);
  const receipt = await new CompactSign(new TextEncoder().encode(canonicalJson(claims)))
    .setProtectedHeader({ alg: 'EdDSA', kid: key.kid, typ: 'sess-closing-receipt+jwt' })
    .sign(key.privateKey);
  const input = { receipt, issuer: CORPUS_ISSUER, audience: CORPUS_AUDIENCE, keys: { keys: [key.jwk] } };
  const check = async (history: unknown) =>
    (await verifyClosingReceiptWith(input, {}, keyHistoryLoader(history))).claims;
  const refused = (code: string) => expect.objectContaining({ kind: 'receipt_verification', code });

  it('passes at both bounds and refuses each reason', async () => {
    await expect(check(historyOf(retired(key, CORPUS_ISSUER, at(iat), at(iat))))).resolves.toMatchObject({
      iat,
    });
    await expect(check(historyOf(retired(key, CORPUS_ISSUER, at(iat - 9), at(iat - 1))))).rejects.toEqual(
      refused('KEY_WINDOW'),
    );
    await expect(check(historyOf(retired(key, CORPUS_ISSUER, at(iat + 1), at(iat + 9))))).rejects.toEqual(
      refused('KEY_WINDOW'),
    );
    await expect(
      check(historyOf(compromised(key, CORPUS_ISSUER, at(iat - 9), at(iat + 86_400)))),
    ).rejects.toEqual(refused('KEY_COMPROMISED'));
    await expect(check(historyOf(withdrawn(key, CORPUS_ISSUER, at(iat - 9), at(iat + 9))))).rejects.toEqual(
      refused('KEY_WITHDRAWN'),
    );
    serveGlobally(new TypeError('network down'));
    await expect(check('fetch')).rejects.toEqual(refused('KEY_TRUST_UNAVAILABLE'));
  });
});

// ------------------------------------------------------------------------------------------------
// checkClosingAuthenticity (Decision 0016 §5; ASTRA-93-2): the closing receipt's historical check
// ------------------------------------------------------------------------------------------------

describe('checkClosingAuthenticity', async () => {
  const key = throwaway('hist-cl');
  const issuedAt = new Date('2026-10-09T12:20:01.000Z');
  const iat = issuedAt.getTime() / 1000;
  const rounds = ['a.b.c', 'd.e.f'];
  const claims = closingClaimsOf({
    issuer: CORPUS_ISSUER,
    workspaceId: CORPUS_AUDIENCE,
    sessionId: 'ses_corpus_session_1',
    closureId: 'cls_corpus_closure_1',
    cause: 'completed_by_owner',
    terminalEventId: 'evt_corpus_end',
    effectiveEndAt: new Date('2026-10-09T12:20:00.000Z'),
    recordedAt: new Date('2026-10-09T12:20:00.000Z'),
    issuedAt,
    rounds,
  } as Parameters<typeof closingClaimsOf>[0]);
  const receipt = await new CompactSign(new TextEncoder().encode(canonicalJson(claims)))
    .setProtectedHeader({ alg: 'EdDSA', kid: key.kid, typ: 'sess-closing-receipt+jwt' })
    .sign(key.privateKey);
  const held = { keys: [key.jwk] };
  const input = { receipt, issuer: CORPUS_ISSUER, audience: CORPUS_AUDIENCE };
  const bound = {
    ...input,
    expected: { sessionId: 'ses_corpus_session_1', closureId: 'cls_corpus_closure_1' },
    rounds,
  };
  const facts = (over: Record<string, unknown>) => ({
    kid: key.kid,
    status: 'active',
    activated_at: at(iat - 9),
    retired_at: null,
    compromised_from: null,
    compromise_published_at: null,
    material: 'published',
    withdrawn_at: null,
    ...over,
  });
  const refusal = (reason: string, signing_key: unknown = null) => ({
    valid: false,
    reason,
    check: 'authenticity_at_signing',
    checked_at: expect.any(String),
    judged_at: at(iat),
    live_eligibility: null,
    context: expect.any(Object),
    round_set: 'not_checked',
    claims: null,
    signing_key,
  });

  it('a valid closing receipt with a key history: Verified, with its key facts, its bindings and the round set', async () => {
    const r = await checkClosingAuthenticity(bound, {
      keyHistory: historyOf(active(key, CORPUS_ISSUER, at(iat - 9))),
    });
    expect(r).toEqual({
      valid: true,
      reason: null,
      check: 'authenticity_at_signing',
      checked_at: expect.any(String),
      judged_at: at(iat),
      live_eligibility: null,
      context: { status: 'verified', checked: ['session_id', 'closure_id'] },
      round_set: 'matched',
      claims: expect.objectContaining({
        iat,
        session_id: 'ses_corpus_session_1',
        jti: 'cls_corpus_closure_1',
      }),
      signing_key: facts({}),
    });
  });

  it('without rounds or bindings it says nothing of the round set: valid, round_set not_checked, context unchecked', async () => {
    await expect(
      checkClosingAuthenticity(input, { keyHistory: historyOf(active(key, CORPUS_ISSUER, at(iat - 9))) }),
    ).resolves.toMatchObject({
      valid: true,
      context: { status: 'unchecked', checked: [] },
      round_set: 'not_checked',
    });
    // Without a history, the caller's keys decide and no key facts are given.
    await expect(checkClosingAuthenticity({ ...input, keys: held })).resolves.toMatchObject({
      valid: true,
      signing_key: null,
    });
  });

  it("ASTRA's control: a compromised key's closing receipt passes the live verifier with held keys, and is refused here with the facts", async () => {
    await expect(verifyClosingReceipt({ ...bound, keys: held })).resolves.toMatchObject({ iat });
    const history = historyOf(compromised(key, CORPUS_ISSUER, at(iat - 9), at(iat + 86_400)));
    await expect(
      checkClosingAuthenticity({ ...bound, keys: held }, { keyHistory: history }),
    ).resolves.toEqual(
      refusal(
        'key_compromised',
        facts({
          status: 'compromised',
          compromised_from: at(iat + 86_400),
          compromise_published_at: '2030-01-02T00:00:00.000Z',
        }),
      ),
    );
  });

  it('refuses key_window (both sides) and key_withdrawn with the facts, key_trust_unavailable without', async () => {
    await expect(
      checkClosingAuthenticity(bound, {
        keyHistory: historyOf(retired(key, CORPUS_ISSUER, at(iat - 9), at(iat - 1))),
      }),
    ).resolves.toEqual(refusal('key_window', facts({ status: 'retired', retired_at: at(iat - 1) })));
    await expect(
      checkClosingAuthenticity(bound, { keyHistory: historyOf(active(key, CORPUS_ISSUER, at(iat + 1))) }),
    ).resolves.toEqual(refusal('key_window', facts({ activated_at: at(iat + 1) })));
    await expect(
      checkClosingAuthenticity(bound, {
        keyHistory: historyOf(retired(key, CORPUS_ISSUER, at(iat), at(iat))),
      }),
    ).resolves.toMatchObject({ valid: true });
    await expect(
      checkClosingAuthenticity(bound, {
        keyHistory: historyOf(withdrawn(key, CORPUS_ISSUER, at(iat - 9), at(iat + 9))),
      }),
    ).resolves.toEqual(
      refusal(
        'key_withdrawn',
        facts({
          status: 'retired',
          retired_at: at(iat + 9),
          material: 'withdrawn',
          withdrawn_at: '2030-01-01T00:00:00.000Z',
        }),
      ),
    );
    const calls = serveGlobally(new TypeError('network down'));
    await expect(checkClosingAuthenticity(bound, { keyHistory: 'fetch' })).resolves.toEqual(
      refusal('key_trust_unavailable'),
    );
    expect(calls).toEqual([`${CORPUS_ISSUER}${RECEIPT_KEY_HISTORY_PATH}`]);
    // A kid the history does not hold for the issuer is the unknown key, with no facts.
    await expect(
      checkClosingAuthenticity(bound, {
        keyHistory: historyOf(active(throwaway('other'), CORPUS_ISSUER, at(iat - 9))),
      }),
    ).resolves.toEqual(refusal('unknown_kid'));
  });

  it('keeps the closure, context and round-set bindings with a key history', async () => {
    const keyHistory = historyOf(active(key, CORPUS_ISSUER, at(iat - 9)));
    await expect(
      checkClosingAuthenticity({ ...bound, expected: { sessionId: 'ses_someone_else' } }, { keyHistory }),
    ).resolves.toMatchObject({
      valid: false,
      reason: 'context_mismatch',
      context: { status: 'mismatch', checked: ['session_id'] },
      signing_key: null,
    });
    await expect(
      checkClosingAuthenticity({ ...bound, expected: { closureId: 'cls_another_closure' } }, { keyHistory }),
    ).resolves.toMatchObject({ valid: false, reason: 'context_mismatch' });
    for (const other of [['a.b.c'], ['d.e.f', 'a.b.c'], [...rounds, 'g.h.i']])
      await expect(
        checkClosingAuthenticity({ ...bound, rounds: other }, { keyHistory }),
      ).resolves.toMatchObject({
        valid: false,
        reason: 'rounds',
        round_set: 'not_checked',
        signing_key: null,
      });
    await expect(
      checkClosingAuthenticity({ ...bound, audience: 'wks_someone_else' }, { keyHistory }),
    ).resolves.toMatchObject({ valid: false, reason: 'audience' });
    const [h, p] = receipt.split('.');
    await expect(
      checkClosingAuthenticity({ ...bound, receipt: `${h}.${p}.${'A'.repeat(86)}` }, { keyHistory }),
    ).resolves.toMatchObject({ valid: false, reason: 'signature' });
  });

  // The closing receipt's own checks, each refused for its own reason with a key history that
  // holds the key, so the refusal is never the key's.
  describe("the closing receipt's own checks, with a history that holds the key", () => {
    const holds = () => historyOf(active(key, CORPUS_ISSUER, at(iat - 9)));
    const header = { kid: key.kid, typ: 'sess-closing-receipt+jwt' };
    const own = (reason: string) =>
      expect.objectContaining({
        valid: false,
        reason,
        check: 'authenticity_at_signing',
        live_eligibility: null,
        round_set: 'not_checked',
        claims: null,
        signing_key: null,
      });

    it('shape: a closing receipt that is not a compact JWS is receipt_malformed', async () => {
      for (const bad of ['not a jws', `${'a'.repeat(9000)}.b.c`])
        await expect(
          checkClosingAuthenticity({ ...bound, receipt: bad }, { keyHistory: holds() }),
        ).resolves.toEqual(own('receipt_malformed'));
    });

    it('algorithm: a header that is not EdDSA is refused as algorithm', async () => {
      const jws = unsignedJws({ alg: 'HS256', ...header }, claims);
      await expect(
        checkClosingAuthenticity({ ...bound, receipt: jws }, { keyHistory: holds() }),
      ).resolves.toEqual(own('algorithm'));
    });

    it('key: a header with no kid is refused as header', async () => {
      const jws = unsignedJws({ alg: 'EdDSA', typ: 'sess-closing-receipt+jwt' }, claims);
      await expect(
        checkClosingAuthenticity({ ...bound, receipt: jws }, { keyHistory: holds() }),
      ).resolves.toEqual(own('header'));
    });

    it("type: a round receipt signed by the issuer's own key is refused as type", async () => {
      const round = await corpusBundle(key);
      await expect(
        checkClosingAuthenticity({ ...bound, receipt: round.receipt }, { keyHistory: holds() }),
      ).resolves.toEqual(own('type'));
    });

    it("issuer: a closing receipt signed by the issuer's own key for another issuer is refused as issuer", async () => {
      const jws = await signBytes(key, header, canonicalJson({ ...claims, iss: 'https://other.example' }));
      await expect(
        checkClosingAuthenticity({ ...bound, receipt: jws }, { keyHistory: holds() }),
      ).resolves.toEqual(own('issuer'));
    });

    it('canonical claims: non-canonical bytes, a missing claim and an extra claim are refused as claims', async () => {
      const nonCanonical = await signBytes(key, header, reversedJson(claims));
      const { jti: _jti, ...missing } = claims;
      const noJti = await signBytes(key, header, canonicalJson(missing));
      const extra = await signBytes(key, header, canonicalJson({ ...claims, exp: iat + 60 }));
      for (const jws of [nonCanonical, noJti, extra])
        await expect(
          checkClosingAuthenticity({ ...bound, receipt: jws }, { keyHistory: holds() }),
        ).resolves.toEqual(own('claims'));
    });
  });

  it('the window compares at whole seconds, each bound floored', async () => {
    // Activated and retired 999 ms into the receipt's second: the floored bounds cover it.
    await expect(
      checkClosingAuthenticity(bound, {
        keyHistory: historyOf(retired(key, CORPUS_ISSUER, at(iat, 999), at(iat, 999))),
      }),
    ).resolves.toMatchObject({ valid: true });
    // Retired 999 ms into the second before it: outside.
    await expect(
      checkClosingAuthenticity(bound, {
        keyHistory: historyOf(retired(key, CORPUS_ISSUER, at(iat - 9), at(iat - 1, 999))),
      }),
    ).resolves.toEqual(refusal('key_window', facts({ status: 'retired', retired_at: at(iat - 1, 999) })));
  });

  it('a compromised key with compromised_from "unknown" is refused, with the facts', async () => {
    await expect(
      checkClosingAuthenticity(bound, {
        keyHistory: historyOf(compromised(key, CORPUS_ISSUER, at(iat - 9), 'unknown')),
      }),
    ).resolves.toEqual(
      refusal(
        'key_compromised',
        facts({
          status: 'compromised',
          compromised_from: 'unknown',
          compromise_published_at: '2030-01-02T00:00:00.000Z',
        }),
      ),
    );
  });

  it('the right kid listed under another issuer in the history is an unknown key, with no facts', async () => {
    await expect(
      checkClosingAuthenticity(bound, {
        keyHistory: historyOf(active(key, 'https://other.example', at(iat - 9))),
      }),
    ).resolves.toEqual(refusal('unknown_kid'));
  });

  // ASTRA-93-4: a closing receipt signed in the future, refused once its signature verified, with
  // the same 60-second tolerance as checkReceiptAuthenticity.
  it('signed in the future: iat at the clock + 60 s passes, + 61 s is not_yet_valid, and a forgery is still a forgery', async () => {
    const keyHistory = historyOf(active(key, CORPUS_ISSUER, at(iat - 9)));
    clockAt(iat - 60);
    await expect(checkClosingAuthenticity(bound, { keyHistory })).resolves.toMatchObject({
      valid: true,
      reason: null,
    });
    clockAt(iat - 61);
    await expect(checkClosingAuthenticity(bound, { keyHistory })).resolves.toEqual({
      ...refusal('not_yet_valid'),
      context: { status: 'not_checked', checked: ['session_id', 'closure_id'] },
    });
    // Without a key history too.
    await expect(checkClosingAuthenticity({ ...bound, keys: held })).resolves.toMatchObject({
      valid: false,
      reason: 'not_yet_valid',
      signing_key: null,
    });
    const [h, p] = receipt.split('.');
    await expect(
      checkClosingAuthenticity({ ...bound, receipt: `${h}.${p}.${'A'.repeat(86)}` }, { keyHistory }),
    ).resolves.toMatchObject({ valid: false, reason: 'signature' });
    // The live verifier is unchanged: it has no clock check.
    await expect(verifyClosingReceipt({ ...bound, keys: held })).resolves.toMatchObject({ iat });
  });

  it('a round receipt offered as a closing receipt is refused, and invalid input or options throw a TypeError', async () => {
    const roundKey = throwaway('hist-cl');
    const round = await corpusBundle(roundKey);
    await expect(
      checkClosingAuthenticity({ ...input, receipt: round.receipt, keys: held }),
    ).resolves.toMatchObject({ valid: false, reason: 'type' });
    await expect(checkClosingAuthenticity(input)).rejects.toBeInstanceOf(TypeError);
    await expect(
      checkClosingAuthenticity({ ...input, audience: '' }, { keyHistory: 'fetch' }),
    ).rejects.toBeInstanceOf(TypeError);
    await expect(
      checkClosingAuthenticity(input, { keyHistory: { version: 1 } as never }),
    ).rejects.toBeInstanceOf(TypeError);
  });
});

// ------------------------------------------------------------------------------------------------
// The reasons and the signed lines
// ------------------------------------------------------------------------------------------------

describe('the reasons', () => {
  it("are car 3's four, exported as values", () => {
    expect([...KEY_STANDING_REJECTIONS]).toEqual([
      'key_window',
      'key_compromised',
      'key_trust_unavailable',
      'key_withdrawn',
    ]);
    expect(Object.isFrozen(KEY_STANDING_REJECTIONS)).toBe(true);
  });

  // D8 to D11, signed 2026-11-30 19:17Z (the key history, item 4: "D8 to D11: signed"), in the
  // words of Fable's packet, section D. Each expectation is the signed line, copied. They are the
  // messages of the internal throwing closing check; the historical check returns reasons, with no
  // sentence (Amendment 14 §3).
  it('carry the signed messages, D8 to D11', () => {
    const messages = Object.fromEntries(
      KEY_STANDING_REJECTIONS.map((reason) => {
        const e = keyStandingError(reason);
        return [e.code, [e.kind, e.message]];
      }),
    );
    expect(messages).toEqual({
      KEY_WINDOW: [
        'receipt_verification',
        "The issuer's key history does not cover the time this receipt says it was signed.",
      ],
      KEY_COMPROMISED: [
        'receipt_verification',
        'The key that signed this receipt was compromised, and nothing shows the receipt was signed before that.',
      ],
      KEY_TRUST_UNAVAILABLE: [
        'receipt_verification',
        'The key history could not be read, so the receipt was not checked.',
      ],
      KEY_WITHDRAWN: [
        'receipt_verification',
        'The key that signed this receipt is no longer published, so the receipt cannot be checked.',
      ],
    });
  });

  // D7 was signed 2026-11-30 19:17Z "as written while the check is an option". The live methods
  // no longer take the option (ASTRA-93-1), so that paragraph is gone (ASTRA-93-3). Changed
  // expectation: the founder signed D7's rewording on 2026-12-02 at 17:29Z (part E): it stands once
  // on the API page, word for word, and it is the only rendered text that names `keyHistory`, which
  // it gives to the two historical checks, never to the live methods. HTML comments are not
  // rendered text.
  it('the docs carry D7 as signed on 2 Dec once, and no other rendered text names keyHistory', () => {
    const root = join(import.meta.dirname, '..', '..');
    const pages = ['README.md', ...readdirSync(join(root, 'docs'), { recursive: true }).map(String)]
      .filter((p) => p.endsWith('.md'))
      .map((p) => (p === 'README.md' ? p : join('docs', p)));
    expect(pages).toContain(join('docs', 'api.md'));
    const old =
      "With the option `keyHistory: 'fetch'`, or a key history you hold, `verifyResponse` and " +
      "`verifyClosing` also check the receipt's key against Sess's key history.";
    for (const page of pages) {
      const rendered = readFileSync(join(root, page), 'utf8')
        .replace(/<!--[\s\S]*?-->/g, '')
        .replace(/\s+/g, ' ');
      expect(rendered, page).not.toContain(old);
      const withoutD7 = rendered.split(D7_SIGNED).join('');
      expect(withoutD7, page).not.toContain('keyHistory');
      if (page === join('docs', 'api.md')) expect(rendered.split(D7_SIGNED).length - 1, page).toBe(1);
      else expect(rendered, page).not.toContain(D7_SIGNED);
    }
  });
});

// ------------------------------------------------------------------------------------------------
// L-1062 (ASTRA's note of 17 December, 19:22Z): keys that cannot be had are not a malformed
// receipt. checkClosingAuthenticity passes on a key resolver's failure, as its contract says, and
// keeps invalid trust input (a TypeError, or the resolver's own error) apart from invalid evidence
// (a typed result). The synthetic corpus only: tests/fixtures/kept.ts's rounds and closing receipt.
// ------------------------------------------------------------------------------------------------

describe('checkClosingAuthenticity when the keys cannot be had (L-1062)', async () => {
  const rounds = [await roundReceipt(1), await roundReceipt(2)];
  const receipt = await closingReceipt(rounds);
  const input = {
    receipt,
    issuer: CORPUS_ISSUER,
    audience: CORPUS_AUDIENCE,
    expected: { sessionId: KEPT_SESSION },
    rounds,
  };
  const jwk = corpusPublicJwks('current')[0]!;
  const iat = Date.parse('2026-10-09T12:20:01.000Z') / 1000;
  /** The corpus's current key as a key history holds it. */
  const corpusKey: Throwaway = { kid: CORPUS_KEYS.current.kid, privateKey: corpusPrivateKey('current'), jwk };
  const holds = () => historyOf(active(corpusKey, CORPUS_ISSUER, at(iat - 9)));
  const DETAIL = 'synthetic-upstream-detail-7f3a';
  const offline = (): never => {
    throw new Error(`upstream said: ${DETAIL}`);
  };
  /** Every way a resolver can fail on its own. */
  const outages: [string, () => unknown][] = [
    ['throws', offline],
    ['rejects', () => Promise.reject(new Error(DETAIL))],
    [
      'throws its own SessError naming a key-set code',
      () => {
        throw new SessError('receipt_verification', DETAIL, { code: 'INVALID_KEY_SET' });
      },
    ],
  ];
  /** Key sets that are not one, and the error each keeps (verifyClosingReceipt's own). */
  const notKeySets: [string, unknown, string][] = [
    ['an empty array', { keys: [] }, 'INVALID_KEY_SET'],
    ['an invalid public key', { keys: [{ ...jwk, x: 'not-a-key' }] }, 'INVALID_PUBLIC_KEY'],
    ['a private key', { keys: [{ ...jwk, d: jwk.x }] }, 'INVALID_PUBLIC_KEY'],
    ['duplicate keys', { keys: [jwk, jwk] }, 'DUPLICATE_KEY_ID'],
  ];
  const RESOLUTION_FAILED = {
    kind: 'receipt_verification',
    code: 'KEY_RESOLUTION_FAILED',
    message: 'The trusted receipt key resolver could not supply verification keys.',
  };
  const failureOf = (p: Promise<unknown>) =>
    p.then(
      (r) => {
        throw new Error(`expected a refusal to be passed on, got ${JSON.stringify(r)}`);
      },
      (e: unknown) => e as SessError,
    );
  /** The resolver's own words never reach the caller. */
  const sanitized = (e: SessError) => {
    expect(e).toBeInstanceOf(SessError);
    expect(`${e.message} ${JSON.stringify(e)} ${String((e as { cause?: unknown }).cause)}`).not.toContain(
      DETAIL,
    );
  };
  const MALFORMED = [
    'not a compact jws',
    `${Buffer.from('not json').toString('base64url')}.${receipt.split('.')[1]}.${receipt.split('.')[2]}`,
  ];

  it('up, down, up on the same bytes: valid, the sanitized KEY_RESOLUTION_FAILED passed on, valid again', async () => {
    let online = true;
    const keyResolver = vi.fn(() => (online ? corpusTrustedKeys() : offline()));
    const check = () => checkClosingAuthenticity({ ...input, keyResolver });
    await expect(check()).resolves.toMatchObject({ valid: true, reason: null, round_set: 'matched' });
    online = false;
    const down = await failureOf(check());
    expect(down).toMatchObject(RESOLUTION_FAILED);
    sanitized(down);
    online = true;
    await expect(check()).resolves.toMatchObject({ valid: true, reason: null, round_set: 'matched' });
    // The live verifier with the resolver down raises the very same error.
    online = false;
    await expect(verifyClosingReceipt({ ...input, keyResolver })).rejects.toMatchObject(RESOLUTION_FAILED);
    expect(keyResolver).toHaveBeenCalledTimes(4);
  });

  it('a resolver that fails in any way: never valid, never receipt_malformed, only the sanitized failure', async () => {
    for (const [how, keyResolver] of outages) {
      const e = await failureOf(
        checkClosingAuthenticity({ ...input, keyResolver: keyResolver as () => never }),
      );
      expect(e, how).toMatchObject(RESOLUTION_FAILED);
      sanitized(e);
    }
  });

  it('a key set from the resolver that is not one keeps its own error, as verifyClosingReceipt raises it', async () => {
    for (const [what, set, code] of notKeySets) {
      const keyResolver = () => set as never;
      const e = await failureOf(checkClosingAuthenticity({ ...input, keyResolver }));
      const live = await failureOf(verifyClosingReceipt({ ...input, keyResolver }));
      expect(e, what).toBeInstanceOf(SessError);
      expect({ kind: e.kind, code: e.code, message: e.message }, what).toEqual({
        kind: 'receipt_verification',
        code,
        message: live.message,
      });
      expect(live.code, what).toBe(code);
    }
  });

  it('keys supplied directly that are not a key set are a TypeError, with or without a key history', async () => {
    for (const [what, set] of notKeySets) {
      await expect(checkClosingAuthenticity({ ...input, keys: set as never }), what).rejects.toBeInstanceOf(
        TypeError,
      );
      await expect(
        checkClosingAuthenticity({ ...input, keys: set as never }, { keyHistory: holds() }),
        what,
      ).rejects.toBeInstanceOf(TypeError);
      // Trust input is judged before the evidence: invalid keys are never a malformed receipt.
      await expect(
        checkClosingAuthenticity({ ...input, receipt: MALFORMED[0]!, keys: set as never }),
        what,
      ).rejects.toBeInstanceOf(TypeError);
    }
  });

  it('a well-formed key set without the signing key is still unknown_kid, held or resolved', async () => {
    const without = { keys: corpusPublicJwks('retired') };
    for (const keys of [{ keys: without }, { keyResolver: () => without }])
      await expect(checkClosingAuthenticity({ ...input, ...keys })).resolves.toMatchObject({
        valid: false,
        reason: 'unknown_kid',
        claims: null,
        signing_key: null,
      });
  });

  it('a malformed receipt is still receipt_malformed, with the resolver up or down, and no key is asked for', async () => {
    for (const bad of MALFORMED) {
      const up = vi.fn(() => corpusTrustedKeys());
      const down = vi.fn(offline);
      for (const keys of [{ keyResolver: up }, { keyResolver: down }, { keys: corpusTrustedKeys() }])
        await expect(checkClosingAuthenticity({ ...input, receipt: bad, ...keys })).resolves.toMatchObject({
          valid: false,
          reason: 'receipt_malformed',
          claims: null,
        });
      expect(up).not.toHaveBeenCalled();
      expect(down).not.toHaveBeenCalled();
    }
  });

  it('a cancellation stays a cancellation, whatever the resolver does', async () => {
    const before = new AbortController();
    before.abort();
    await expect(
      checkClosingAuthenticity({ ...input, keyResolver: offline }, { signal: before.signal }),
    ).rejects.toMatchObject({ kind: 'aborted' });
    const pending = new AbortController();
    const waiting = checkClosingAuthenticity(
      { ...input, keyResolver: () => new Promise<never>(() => {}) },
      { signal: pending.signal },
    );
    pending.abort();
    await expect(waiting).rejects.toMatchObject({ kind: 'aborted' });
    // Cancelled while the resolver fails, or returns a set that is not one: still cancelled.
    for (const then of [offline, () => ({ keys: [] }) as never]) {
      const during = new AbortController();
      await expect(
        checkClosingAuthenticity(
          {
            ...input,
            keyResolver: () => {
              during.abort();
              return then();
            },
          },
          { signal: during.signal },
        ),
      ).rejects.toMatchObject({ kind: 'aborted' });
    }
  });

  it("with a key history the history's material decides: the resolver is not asked, and each control keeps its result", async () => {
    for (const [, keyResolver] of [...outages, ['not a key set', () => ({ keys: [] })] as const]) {
      const asked = vi.fn(keyResolver);
      await expect(
        checkClosingAuthenticity({ ...input, keyResolver: asked as never }, { keyHistory: holds() }),
      ).resolves.toMatchObject({ valid: true, reason: null, signing_key: { kid: CORPUS_KEYS.current.kid } });
      expect(asked).not.toHaveBeenCalled();
    }
    await expect(
      checkClosingAuthenticity(input, {
        keyHistory: historyOf(active(corpusKey, 'https://other.example', at(iat - 9))),
      }),
    ).resolves.toMatchObject({ valid: false, reason: 'unknown_kid', signing_key: null });
    for (const bad of MALFORMED)
      await expect(
        checkClosingAuthenticity({ ...input, receipt: bad }, { keyHistory: holds() }),
      ).resolves.toMatchObject({ valid: false, reason: 'receipt_malformed' });
    // A history that cannot be had is its own typed refusal, never valid and never malformed.
    serveGlobally(new TypeError('network down'));
    await expect(checkClosingAuthenticity(input, { keyHistory: 'fetch' })).resolves.toMatchObject({
      valid: false,
      reason: 'key_trust_unavailable',
      claims: null,
    });
    const cancelled = new AbortController();
    cancelled.abort();
    await expect(
      checkClosingAuthenticity(input, { keyHistory: holds(), signal: cancelled.signal }),
    ).rejects.toMatchObject({ kind: 'aborted' });
  });

  // Review B1 and N4: reading the value a resolver returns can run its code (a Proxy's traps).
  // Whatever such code throws, nothing of it reaches the caller: an imitation of this SDK's own
  // key-set refusal is rebuilt from the fixed text for its code; anything else is the sanitized
  // resolver failure. The same rule in all three public verifiers and the historical check.
  const trapping = (thrown: () => unknown) =>
    new Proxy({ keys: [jwk] } as Record<string, unknown>, {
      ownKeys() {
        throw thrown();
      },
    });
  /** What a trap throws, made with the SessError class of the package under test. */
  const imitationsOf = (
    SessError: typeof import('../../src/errors.js').SessError,
  ): [string, () => unknown, { code: string; message: string }][] => [
    [
      "a SessError imitating this SDK's INVALID_KEY_SET",
      () =>
        new SessError('receipt_verification', DETAIL, {
          code: 'INVALID_KEY_SET',
          requestId: DETAIL,
          operation: DETAIL,
        }),
      {
        code: 'INVALID_KEY_SET',
        message: 'The trusted receipt key set is malformed or exceeds its safety limit.',
      },
    ],
    [
      "a SessError imitating this SDK's INVALID_JSON",
      () => new SessError('receipt_verification', DETAIL, { code: 'INVALID_JSON' }),
      { code: 'INVALID_JSON', message: 'Verification data must be JSON without coercion.' },
    ],
    ['a plain Error', () => new Error(DETAIL), RESOLUTION_FAILED],
    [
      'a SessError of another kind with a key-set code',
      () => new SessError('api', DETAIL, { code: 'INVALID_KEY_SET', requestId: DETAIL }),
      RESOLUTION_FAILED,
    ],
    [
      'a value that cannot even be read',
      () =>
        new Proxy(new Error(DETAIL), {
          getPrototypeOf() {
            throw new Error(DETAIL);
          },
        }),
      RESOLUTION_FAILED,
    ],
  ];
  const imitations = imitationsOf(SessError);
  /** Nothing of the thrown value in the error's message, JSON form, own fields, stack or inspection. */
  const nothingOf = (e: SessError, what: string) => {
    expect(e, what).toBeInstanceOf(SessError);
    const ownFields = Object.entries(e);
    for (const rendered of [
      e.message,
      JSON.stringify(e),
      JSON.stringify(ownFields),
      String(e.stack),
      inspect(e),
    ])
      expect(rendered, what).not.toContain(DETAIL);
    expect(e.requestId, what).toBeUndefined();
    expect(e.operation, what).toBeUndefined();
  };
  /** Key sets that are not one, with the code and message each has had all along (pinned). */
  const pinned: [string, unknown, string, string][] = [
    [
      'an empty array',
      { keys: [] },
      'INVALID_KEY_SET',
      'The trusted receipt key set is malformed or exceeds its safety limit.',
    ],
    [
      'an invalid public key',
      { keys: [{ ...jwk, x: 'not-a-key' }] },
      'INVALID_PUBLIC_KEY',
      'Receipt keys must be unambiguous public Ed25519 verification keys.',
    ],
    [
      'a private key',
      { keys: [{ ...jwk, d: jwk.x }] },
      'INVALID_PUBLIC_KEY',
      'Receipt keys must be unambiguous public Ed25519 verification keys.',
    ],
    [
      'duplicate keys',
      { keys: [jwk, jwk] },
      'DUPLICATE_KEY_ID',
      'The trusted key set contains duplicate key IDs.',
    ],
    [
      'a set holding a function',
      { keys: [jwk], extra: () => 1 },
      'INVALID_JSON',
      'Verification data must be JSON without coercion.',
    ],
    [
      'a set with an accessor',
      Object.defineProperty({}, 'keys', { get: () => [jwk], enumerable: true }),
      'INVALID_JSON',
      'Verification objects cannot contain accessors or hidden properties.',
    ],
  ];
  /** The three public verifiers and the historical check, each with only this resolver. */
  const verifiers = (() => {
    const decision = fixture();
    const { keys: _held, ...decisionInput } = decision.input;
    const listText = independentCanonical({
      iat: Math.floor(Date.parse('2026-11-02T00:00:00Z') / 1000),
      identities: [{ renderer_version: 'sess-html-form-3', since: '2026-11-02' }],
      iss: FIXTURE_ISSUER,
      seq: 2,
      sess_renderer_identities: 1,
    });
    const [p, payload, signature] = signPayload(listText, {
      alg: 'EdDSA',
      kid: 'rfc8032-test-1',
      typ: 'sess-renderer-identities+jwt',
    }).split('.') as [string, string, string];
    return [
      [
        'checkClosingAuthenticity',
        (keyResolver: unknown) => checkClosingAuthenticity({ ...input, keyResolver: keyResolver as never }),
      ],
      [
        'verifyClosingReceipt',
        (keyResolver: unknown) => verifyClosingReceipt({ ...input, keyResolver: keyResolver as never }),
      ],
      [
        'verifyDecisionReceipt',
        (keyResolver: unknown) =>
          verifyDecisionReceipt(
            { ...decisionInput, keyResolver: keyResolver as never },
            { now: new Date(now) },
          ),
      ],
      [
        'verifyRendererIdentities',
        (keyResolver: unknown) =>
          verifyRendererIdentities(
            { protected: p, payload, signature },
            { issuer: FIXTURE_ISSUER, keyResolver: keyResolver as never },
          ),
      ],
    ] as const;
  })();

  it('a key set from a resolver whose reading throws: nothing of what was thrown reaches the caller, in every verifier', async () => {
    for (const [name, verify] of verifiers)
      for (const [what, thrown, expected] of imitations) {
        const e = await failureOf(verify(() => trapping(thrown)));
        expect({ kind: e.kind, code: e.code, message: e.message }, `${name}: ${what}`).toEqual({
          kind: 'receipt_verification',
          ...expected,
        });
        nothingOf(e, `${name}: ${what}`);
      }
  });

  it('a key set from a resolver that is not one keeps the code and message it has always had, in every verifier', async () => {
    for (const [name, verify] of verifiers)
      for (const [what, set, code, message] of pinned) {
        const e = await failureOf(verify(() => set));
        expect({ kind: e.kind, code: e.code, message: e.message }, `${name}: ${what}`).toEqual({
          kind: 'receipt_verification',
          code,
          message,
        });
      }
  });

  it('the resolver failure itself is unchanged in every verifier, and a cancellation while reading a trapping set stays a cancellation', async () => {
    for (const [name, verify] of verifiers) {
      const e = await failureOf(verify(offline));
      expect(e, name).toMatchObject(RESOLUTION_FAILED);
      nothingOf(e, name);
    }
    const during = new AbortController();
    await expect(
      checkClosingAuthenticity(
        {
          ...input,
          keyResolver: () =>
            new Proxy(
              { keys: [jwk] },
              {
                ownKeys() {
                  during.abort();
                  throw new SessError('receipt_verification', DETAIL, { code: 'INVALID_KEY_SET' });
                },
              },
            ),
        },
        { signal: during.signal },
      ),
    ).rejects.toMatchObject({ kind: 'aborted' });
  });

  it("the fixed messages are this SDK's own: every key-set and INVALID_JSON message the validators can give", () => {
    const root = join(import.meta.dirname, '..', '..');
    const source = ['verify.ts', 'json.ts']
      .map((f) => readFileSync(join(root, 'src', 'receipts', f), 'utf8'))
      .join('\n');
    for (const code of ['INVALID_KEY_SET', 'INVALID_PUBLIC_KEY', 'DUPLICATE_KEY_ID', 'INVALID_JSON']) {
      const thrown = [
        ...source.matchAll(new RegExp(`verificationError\\(\\s*'${code}',\\s*'([^']+)'`, 'g')),
      ].map((m) => m[1]);
      expect(thrown.length, code).toBeGreaterThan(0);
      expect([...(KEY_SET_MESSAGES[code] ?? [])].sort(), code).toEqual([...new Set(thrown)].sort());
    }
  });

  it('a KEY_RESOLUTION_FAILED imitated from elsewhere than the key lookup is never passed on as one', async () => {
    // A SessError imitating the lookup's failure, thrown from the caller's own `expected`, is not
    // the lookup's: it is not thrown on, and the check gives a refusal (as before L-1062).
    const expectedTrap = new Proxy(
      { sessionId: KEPT_SESSION },
      {
        ownKeys() {
          throw new SessError('receipt_verification', DETAIL, { code: 'KEY_RESOLUTION_FAILED' });
        },
      },
    );
    const r = await checkClosingAuthenticity({ ...input, expected: expectedTrap, keys: corpusTrustedKeys() });
    expect(r).toMatchObject({ valid: false, claims: null });
    expect(JSON.stringify(r)).not.toContain(DETAIL);
  });

  // Changed expectations (review): keys the caller supplies are trust input, judged first. Each of
  // these was a `receipt_malformed` result before L-1062 and is now a TypeError.
  it('keys supplied directly that are not a key set are a TypeError in every combination, with nothing of a trap', async () => {
    const empty = { keys: [] };
    const cases: [string, Promise<unknown>][] = [
      ['a well-formed receipt', checkClosingAuthenticity({ ...input, keys: empty as never })],
      ['keys: null', checkClosingAuthenticity({ ...input, keys: null as never })],
      [
        'with a key history that holds the key',
        checkClosingAuthenticity({ ...input, keys: empty as never }, { keyHistory: holds() }),
      ],
      [
        'together with a resolver',
        checkClosingAuthenticity({ ...input, keys: empty as never, keyResolver: () => corpusTrustedKeys() }),
      ],
    ];
    for (const [what, check] of cases) await expect(check, what).rejects.toBeInstanceOf(TypeError);
    serveGlobally(new TypeError('network down'));
    await expect(
      checkClosingAuthenticity({ ...input, keys: empty as never }, { keyHistory: 'fetch' }),
      'with a key history that cannot be had',
    ).rejects.toBeInstanceOf(TypeError);
    for (const [what, thrown] of imitations) {
      const e = (await failureOf(
        checkClosingAuthenticity({ ...input, keys: trapping(thrown) as never }),
      )) as unknown as Error;
      expect(e, what).toBeInstanceOf(TypeError);
      for (const rendered of [e.message, String(e.stack), inspect(e)])
        expect(rendered, what).not.toContain(DETAIL);
    }
  });

  it('reads the input as the caller holds it: inherited fields and getters count, as before', async () => {
    const inherited = Object.create({ ...input, keys: corpusTrustedKeys() }) as typeof input;
    class Accessors {
      get receipt() {
        return input.receipt;
      }
      get issuer() {
        return input.issuer;
      }
      get audience() {
        return input.audience;
      }
      get expected() {
        return input.expected;
      }
      get rounds() {
        return input.rounds;
      }
      get keyResolver() {
        return () => corpusTrustedKeys();
      }
    }
    for (const given of [inherited, new Accessors()])
      await expect(checkClosingAuthenticity(given as never)).resolves.toMatchObject({
        valid: true,
        reason: null,
        context: { status: 'verified', checked: ['session_id'] },
        round_set: 'matched',
      });
  });

  it('the public entry and the built package (its ./receipts export) behave the same', async () => {
    expect(publicReceipts.checkClosingAuthenticity).toBe(checkClosingAuthenticity);
    const root = join(import.meta.dirname, '..', '..');
    const manifest = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as {
      exports: Record<string, { import: string }>;
    };
    const built = (await import(
      pathToFileURL(join(root, manifest.exports['./receipts']!.import)).href
    )) as typeof publicReceipts;
    let online = true;
    const keyResolver = () => (online ? corpusTrustedKeys() : offline());
    const check = () => built.checkClosingAuthenticity({ ...input, keyResolver });
    await expect(check()).resolves.toMatchObject({ valid: true, reason: null });
    online = false;
    const down = await failureOf(check());
    expect(down).toMatchObject({ ...RESOLUTION_FAILED, name: 'SessError' });
    expect(`${down.message} ${JSON.stringify(down)}`).not.toContain(DETAIL);
    online = true;
    await expect(check()).resolves.toMatchObject({ valid: true, reason: null });
    for (const [what, set, code] of notKeySets) {
      await expect(
        built.checkClosingAuthenticity({ ...input, keyResolver: () => set as never }),
        what,
      ).rejects.toMatchObject({ kind: 'receipt_verification', code });
      await expect(
        built.checkClosingAuthenticity({ ...input, keys: set as never }),
        what,
      ).rejects.toBeInstanceOf(TypeError);
    }
    await expect(
      built.checkClosingAuthenticity({ ...input, keys: { keys: corpusPublicJwks('retired') } }),
    ).resolves.toMatchObject({ valid: false, reason: 'unknown_kid' });
    await expect(
      built.checkClosingAuthenticity({ ...input, receipt: MALFORMED[1]!, keyResolver: offline }),
    ).resolves.toMatchObject({ valid: false, reason: 'receipt_malformed' });
    // A trapping set from the resolver: only this SDK's fixed text, in the built package too (an
    // imitation is made with the built package's own SessError, as a caller of it would).
    const builtRoot = (await import(
      pathToFileURL(join(root, manifest.exports['.']!.import)).href
    )) as typeof import('../../src/index.js');
    for (const [what, thrown, expected] of imitationsOf(builtRoot.SessError)) {
      const e = await failureOf(
        built.checkClosingAuthenticity({ ...input, keyResolver: () => trapping(thrown) as never }),
      );
      expect({ kind: e.kind, code: e.code, message: e.message }, what).toEqual({
        kind: 'receipt_verification',
        ...expected,
      });
      for (const rendered of [e.message, JSON.stringify(e), String(e.stack), inspect(e)])
        expect(rendered, what).not.toContain(DETAIL);
    }
  });
});
