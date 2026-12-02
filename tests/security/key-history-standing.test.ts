// The key history wired into the receipt checks (Sess L-198, the key history's car 4, second half;
// Fable messages 321 item 8.2 and 322 item 4). With the opt-in `keyHistory` option a receipt, a
// decision bundle and a closing receipt are checked under the history's public material for the
// trusted issuer, then by their key's standing at the signed `iat`: car 3's window rule and its
// four reasons (key_window, key_compromised, key_trust_unavailable, key_withdrawn), each a refusal,
// never a third verdict. Without the option nothing changes. Every key here is a throwaway key
// generated in this test.
import { generateKeyPairSync, type KeyObject } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { CompactSign } from 'jose';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { verifyDecisionBundle } from '../../src/receipts/bundle.js';
import { verifyClosingReceipt } from '../../src/receipts/closing.js';
import { KEY_STANDING_REJECTIONS } from '../../src/receipts/index.js';
import {
  keyStandingError,
  RECEIPT_KEY_HISTORY_PATH,
  type ReceiptKeyHistory,
} from '../../src/receipts/key-history.js';
import { createReceiptResource, type VerificationRequestOptions } from '../../src/receipts/resource.js';
import { verifyDecisionReceipt } from '../../src/receipts/verify.js';
import { closingClaimsOf } from '../fixtures/bundle/closing-corpus-vectors.js';
import {
  canonicalJson,
  claimsOf,
  CORPUS_AUDIENCE,
  CORPUS_INPUT,
  CORPUS_ISSUER,
  CORPUS_NOW,
  CORPUS_SURFACE,
} from '../fixtures/bundle/corpus-vectors.js';
import {
  fixture,
  independentCanonical,
  issuer as FIXTURE_ISSUER,
  now,
  sessionId,
  signPayload,
} from './fixtures.js';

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

// ------------------------------------------------------------------------------------------------
// verifyDecisionReceipt
// ------------------------------------------------------------------------------------------------

describe('verifyDecisionReceipt with keyHistory', () => {
  const key = throwaway('hist-1');
  const f = fixture();
  const iat = f.claims.iat;
  const receipt = signPayload(
    independentCanonical(f.claims),
    { alg: 'EdDSA', kid: key.kid, typ: 'sess-receipt+jwt' },
    key.privateKey,
  );
  const input = { ...f.input, receipt, keys: { keys: [key.jwk] } };
  const options = { now: new Date(now) };
  const check = (history: unknown) =>
    verifyDecisionReceipt(input, { ...options, keyHistory: history as ReceiptKeyHistory });
  const refused = (code: string) => expect.objectContaining({ kind: 'receipt_verification', code });

  it('without the option behaves exactly as before and reads no history', async () => {
    const calls = serveGlobally(new Error('no network in this test'));
    await expect(verifyDecisionReceipt(input, options)).resolves.toMatchObject({ iat });
    expect(calls).toHaveLength(0);
  });

  // Amendment 14 §4 item 5 as Amendment 16 §2 has it: the SDK release that reads the key history
  // has "a live verifier that passes the rotation corpus (old and new keys in the set, a receipt
  // from each)"; and the same two receipts with the history (old retired, new active).
  it('the rotation corpus: old and new keys in the set, a receipt from each, verify live and with the history', async () => {
    const next = throwaway('hist-1-next');
    const fromNext = signPayload(
      independentCanonical(f.claims),
      { alg: 'EdDSA', kid: next.kid, typ: 'sess-receipt+jwt' },
      next.privateKey,
    );
    const both = { keys: [next.jwk, key.jwk] };
    const rotated = historyOf(
      retired(key, FIXTURE_ISSUER, at(iat - 3600), at(iat)),
      active(next, FIXTURE_ISSUER, at(iat)),
    );
    for (const signed of [receipt, fromNext]) {
      await expect(
        verifyDecisionReceipt({ ...input, receipt: signed, keys: both }, options),
      ).resolves.toMatchObject({ iat });
      await expect(
        verifyDecisionReceipt({ ...input, receipt: signed, keys: both }, { ...options, keyHistory: rotated }),
      ).resolves.toMatchObject({ iat });
    }
  });

  it('passes a retired key at both bounds of its window (equality passes)', async () => {
    await expect(check(historyOf(retired(key, FIXTURE_ISSUER, at(iat), at(iat))))).resolves.toMatchObject({
      iat,
    });
    await expect(
      check(historyOf(retired(key, FIXTURE_ISSUER, at(iat - 3600), at(iat + 3600)))),
    ).resolves.toMatchObject({ iat });
  });

  it('refuses one second before activation and one second after retirement as KEY_WINDOW', async () => {
    await expect(check(historyOf(retired(key, FIXTURE_ISSUER, at(iat + 1), at(iat + 3600))))).rejects.toEqual(
      refused('KEY_WINDOW'),
    );
    await expect(check(historyOf(retired(key, FIXTURE_ISSUER, at(iat - 3600), at(iat - 1))))).rejects.toEqual(
      refused('KEY_WINDOW'),
    );
  });

  it('compares in whole seconds: each bound floored', async () => {
    // Activated at .999 of the receipt's second: floored, the same second, so it passes.
    await expect(
      check(historyOf(retired(key, FIXTURE_ISSUER, at(iat, 999), at(iat + 10)))),
    ).resolves.toMatchObject({ iat });
    // Retired at .999 of the second before: floored, one second before the receipt.
    await expect(
      check(historyOf(retired(key, FIXTURE_ISSUER, at(iat - 10), at(iat - 1, 999)))),
    ).rejects.toEqual(refused('KEY_WINDOW'));
  });

  it('passes an active key from its activation, and refuses a receipt dated before it', async () => {
    await expect(check(historyOf(active(key, FIXTURE_ISSUER, at(iat))))).resolves.toMatchObject({ iat });
    await expect(check(historyOf(active(key, FIXTURE_ISSUER, at(iat + 1))))).rejects.toEqual(
      refused('KEY_WINDOW'),
    );
  });

  it('refuses a compromised key as KEY_COMPROMISED, whatever the receipt says of its own time', async () => {
    // Even a cutoff long after the receipt's iat: the SDK holds no independent evidence.
    await expect(
      check(historyOf(compromised(key, FIXTURE_ISSUER, at(iat - 3600), at(iat + 86_400)))),
    ).rejects.toEqual(refused('KEY_COMPROMISED'));
    await expect(
      check(historyOf(compromised(key, FIXTURE_ISSUER, at(iat - 3600), 'unknown'))),
    ).rejects.toEqual(refused('KEY_COMPROMISED'));
  });

  it("refuses a key whose material is withdrawn as KEY_WITHDRAWN, even when the caller's keys hold it", async () => {
    await expect(
      check(historyOf(withdrawn(key, FIXTURE_ISSUER, at(iat - 3600), at(iat + 3600)))),
    ).rejects.toEqual(refused('KEY_WITHDRAWN'));
  });

  it("checks under the history's material: a kid it does not list, or lists for another issuer, is unknown", async () => {
    const other = throwaway('other-1');
    await expect(check(historyOf(active(other, FIXTURE_ISSUER, at(iat - 10))))).rejects.toEqual(
      refused('UNKNOWN_KEY_ID'),
    );
    await expect(check(historyOf(active(key, 'https://other.example', at(iat - 10))))).rejects.toEqual(
      refused('UNKNOWN_KEY_ID'),
    );
    // The caller's set holding another key under this kid does not matter: the history's does.
    const impostor = throwaway('hist-1');
    await expect(
      verifyDecisionReceipt(
        { ...input, keys: { keys: [impostor.jwk] } },
        { ...options, keyHistory: historyOf(active(key, FIXTURE_ISSUER, at(iat))) },
      ),
    ).resolves.toMatchObject({ iat });
  });

  it("fetches the issuer's history once with 'fetch'", async () => {
    const calls = serveGlobally(historyOf(retired(key, FIXTURE_ISSUER, at(iat), at(iat))));
    await expect(verifyDecisionReceipt(input, { ...options, keyHistory: 'fetch' })).resolves.toMatchObject({
      iat,
    });
    expect(calls).toEqual([`${FIXTURE_ISSUER}${RECEIPT_KEY_HISTORY_PATH}`]);
  });

  it('answers KEY_TRUST_UNAVAILABLE when the history cannot be had, and checks nothing else', async () => {
    serveGlobally(new TypeError('network down'));
    await expect(verifyDecisionReceipt(input, { ...options, keyHistory: 'fetch' })).rejects.toEqual(
      refused('KEY_TRUST_UNAVAILABLE'),
    );
    serveGlobally(historyOf(active(key, FIXTURE_ISSUER, at(iat))), 503);
    await expect(verifyDecisionReceipt(input, { ...options, keyHistory: 'fetch' })).rejects.toEqual(
      refused('KEY_TRUST_UNAVAILABLE'),
    );
    // A receipt whose signature does not hold is not reported as altered: it was not checked.
    const [h, p] = receipt.split('.');
    serveGlobally(new TypeError('network down'));
    await expect(
      verifyDecisionReceipt(
        { ...input, receipt: `${h}.${p}.${'A'.repeat(86)}` },
        { ...options, keyHistory: 'fetch' },
      ),
    ).rejects.toEqual(refused('KEY_TRUST_UNAVAILABLE'));
  });

  it('refuses a malformed history you hold, or another option value, as INVALID_KEY_HISTORY', async () => {
    await expect(check({ version: 1, revision: 1, keys: [] })).rejects.toEqual(
      refused('INVALID_KEY_HISTORY'),
    );
    await expect(check('always')).rejects.toEqual(refused('INVALID_KEY_HISTORY'));
  });
});

// ------------------------------------------------------------------------------------------------
// verifyDecisionBundle
// ------------------------------------------------------------------------------------------------

describe('verifyDecisionBundle with keyHistory', async () => {
  const key = throwaway('hist-b');
  const claims = claimsOf();
  const iat = claims.iat as number;
  const receipt = await new CompactSign(new TextEncoder().encode(canonicalJson(claims)))
    .setProtectedHeader({ alg: 'EdDSA', kid: key.kid, typ: 'sess-receipt+jwt' })
    .sign(key.privateKey);
  const bundle = (input: unknown = CORPUS_INPUT) => ({
    type: 'sess.decision-bundle',
    version: 1,
    receipt,
    content: { surface: CORPUS_SURFACE, input },
    keys: { keys: [key.jwk] },
  });
  const options = {
    issuer: CORPUS_ISSUER,
    trustedKeys: { keys: [key.jwk] },
    now: CORPUS_NOW,
    expectedContext: { audience: CORPUS_AUDIENCE },
  };
  const check = (history: unknown, b: unknown = bundle()) =>
    verifyDecisionBundle(b, { ...options, keyHistory: history as ReceiptKeyHistory });
  const refusal = (reason: string) =>
    expect.objectContaining({
      valid: false,
      reason,
      content: 'not_checked',
      actor: null,
      receipt: null,
      application_purpose: 'unchecked',
    });

  it('without the option behaves exactly as before', async () => {
    const calls = serveGlobally(new Error('no network in this test'));
    await expect(verifyDecisionBundle(bundle(), options)).resolves.toMatchObject({
      valid: true,
      reason: null,
    });
    expect(calls).toHaveLength(0);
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
    // Altered content: the key's standing is reported first.
    await expect(check(outside, bundle({ approved: false }))).resolves.toEqual(refusal('key_window'));
    // A broken signature: the receipt's own check comes first.
    const [h, p] = receipt.split('.');
    await expect(
      check(outside, { ...bundle(), receipt: `${h}.${p}.${'A'.repeat(86)}` }),
    ).resolves.toMatchObject({
      valid: false,
      reason: 'signature',
    });
  });

  it("fetches with 'fetch', and refuses an option that is not one with a TypeError", async () => {
    const calls = serveGlobally(historyOf(active(key, CORPUS_ISSUER, at(iat))));
    await expect(check('fetch')).resolves.toMatchObject({ valid: true });
    expect(calls).toEqual([`${CORPUS_ISSUER}${RECEIPT_KEY_HISTORY_PATH}`]);
    await expect(check({ version: 1 })).rejects.toBeInstanceOf(TypeError);
  });
});

// ------------------------------------------------------------------------------------------------
// verifyClosingReceipt
// ------------------------------------------------------------------------------------------------

describe('verifyClosingReceipt with keyHistory', async () => {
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
  const check = (history: unknown) =>
    verifyClosingReceipt(input, { keyHistory: history as ReceiptKeyHistory });
  const refused = (code: string) => expect.objectContaining({ kind: 'receipt_verification', code });

  it('is unchanged without the option', async () => {
    await expect(verifyClosingReceipt(input)).resolves.toMatchObject({ iat });
  });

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
// receipts.verifyResponse (the client's resource)
// ------------------------------------------------------------------------------------------------

describe('receipts.verifyResponse with keyHistory', () => {
  const key = throwaway('hist-r');
  function context(history: unknown | Error) {
    const f = fixture();
    const receipt = signPayload(
      independentCanonical(f.claims),
      { alg: 'EdDSA', kid: key.kid, typ: 'sess-receipt+jwt' },
      key.privateKey,
    );
    const response = { ...f.response, receipt };
    const session = { ...f.session, responses: [response] };
    const publicGet = vi.fn(async (path: string, _options: VerificationRequestOptions) => {
      if (path === RECEIPT_KEY_HISTORY_PATH) {
        if (history instanceof Error) throw history;
        return { data: structuredClone(history), meta: { status: 200, attempts: 1 } };
      }
      return { data: { keys: [key.jwk] }, meta: { status: 200, attempts: 1 } };
    });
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
    return { f, response, resource, publicGet, iat: f.claims.iat };
  }

  it('without the option reads no history, as before', async () => {
    vi.useFakeTimers({ now });
    const c = context(new Error('never read'));
    await expect(c.resource.verifyResponse({ sessionId, response: c.response })).resolves.toHaveProperty(
      'claims.iat',
      c.iat,
    );
    expect(c.publicGet.mock.calls.map(([path]) => path)).not.toContain(RECEIPT_KEY_HISTORY_PATH);
  });

  it("with 'fetch' reads the history beside the keys, bounded, and judges the key's standing", async () => {
    vi.useFakeTimers({ now });
    const iat = fixture().claims.iat;
    const within = context(historyOf(retired(key, FIXTURE_ISSUER, at(iat), at(iat))));
    await expect(
      within.resource.verifyResponse({ sessionId, response: within.response }, { keyHistory: 'fetch' }),
    ).resolves.toHaveProperty('claims.iat', iat);
    expect(within.publicGet).toHaveBeenCalledWith(
      RECEIPT_KEY_HISTORY_PATH,
      expect.objectContaining({ maxResponseBytes: 256 * 1024, signal: expect.any(AbortSignal) }),
    );
    const outside = context(historyOf(retired(key, FIXTURE_ISSUER, at(iat - 9), at(iat - 1))));
    await expect(
      outside.resource.verifyResponse({ sessionId, response: outside.response }, { keyHistory: 'fetch' }),
    ).rejects.toMatchObject({ kind: 'receipt_verification', code: 'KEY_WINDOW' });
  });

  it('answers KEY_TRUST_UNAVAILABLE when the history cannot be read, or holds another issuer', async () => {
    vi.useFakeTimers({ now });
    const iat = fixture().claims.iat;
    const failing = context(new Error('503'));
    await expect(
      failing.resource.verifyResponse({ sessionId, response: failing.response }, { keyHistory: 'fetch' }),
    ).rejects.toMatchObject({ code: 'KEY_TRUST_UNAVAILABLE' });
    const foreign = context(
      historyOf(
        active(key, FIXTURE_ISSUER, at(iat)),
        active(throwaway('x-1'), 'https://other.example', at(iat)),
      ),
    );
    await expect(
      foreign.resource.verifyResponse({ sessionId, response: foreign.response }, { keyHistory: 'fetch' }),
    ).rejects.toMatchObject({ code: 'KEY_TRUST_UNAVAILABLE' });
  });

  it('takes a history you hold, without reading one', async () => {
    vi.useFakeTimers({ now });
    const iat = fixture().claims.iat;
    const c = context(new Error('never read'));
    await expect(
      c.resource.verifyResponse(
        { sessionId, response: c.response },
        { keyHistory: historyOf(compromised(key, FIXTURE_ISSUER, at(iat - 9), 'unknown')) },
      ),
    ).rejects.toMatchObject({ code: 'KEY_COMPROMISED' });
    expect(c.publicGet.mock.calls.map(([path]) => path)).not.toContain(RECEIPT_KEY_HISTORY_PATH);
  });
});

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

  // D8 to D11, signed by the founder 2026-11-30 19:17Z (the key history, item 4: "D8 to D11:
  // signed"), in the words of Fable's packet, section D. Each expectation is the signed line, copied.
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

  // D7, signed by the founder 2026-11-30 19:17Z (the key history, item 4) "as written while the
  // check is an option": the API page's two sentences, word for word, once.
  it('the API page carries D7 as signed, once', () => {
    const page = readFileSync(join(import.meta.dirname, '..', '..', 'docs', 'api.md'), 'utf8').replace(
      /\s+/g,
      ' ',
    );
    const d7 =
      "With the option `keyHistory: 'fetch'`, or a key history you hold, `verifyResponse` and " +
      "`verifyClosing` also check the receipt's key against Sess's key history. A receipt that fails " +
      'is refused with `KEY_WINDOW`, `KEY_COMPROMISED`, `KEY_WITHDRAWN` or `KEY_TRUST_UNAVAILABLE`.';
    expect(page.split(d7)).toHaveLength(2);
  });
});

// ------------------------------------------------------------------------------------------------
// The signing key's facts (Decision 0009 Amendment 14 §3: "The historical interface returns the
// key's status and dates as typed fields, with no sentence"; the members of Sess's `signing_key`,
// car 3c)
// ------------------------------------------------------------------------------------------------

describe("the signing key's status and dates, with keyHistory only", async () => {
  const key = throwaway('hist-k');
  const claims = claimsOf();
  const iat = claims.iat as number;
  const receipt = await new CompactSign(new TextEncoder().encode(canonicalJson(claims)))
    .setProtectedHeader({ alg: 'EdDSA', kid: key.kid, typ: 'sess-receipt+jwt' })
    .sign(key.privateKey);
  const bundle = (input: unknown = CORPUS_INPUT) => ({
    type: 'sess.decision-bundle',
    version: 1,
    receipt,
    content: { surface: CORPUS_SURFACE, input },
    keys: { keys: [key.jwk] },
  });
  const options = {
    issuer: CORPUS_ISSUER,
    trustedKeys: { keys: [key.jwk] },
    now: CORPUS_NOW,
    expectedContext: { audience: CORPUS_AUDIENCE },
  };
  const check = (history: unknown, b: unknown = bundle()) =>
    verifyDecisionBundle(b, { ...options, keyHistory: history as ReceiptKeyHistory });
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

  it('a bundle checked without the option has no signing_key member', async () => {
    const result = await verifyDecisionBundle(bundle(), options);
    expect(result.valid).toBe(true);
    expect(result).not.toHaveProperty('signing_key');
  });

  it('a valid bundle carries the facts of its key: active, and retired inside its window', async () => {
    await expect(check(historyOf(active(key, CORPUS_ISSUER, at(iat - 9))))).resolves.toMatchObject({
      valid: true,
      signing_key: facts({}),
    });
    await expect(check(historyOf(retired(key, CORPUS_ISSUER, at(iat - 9), at(iat))))).resolves.toMatchObject({
      valid: true,
      signing_key: facts({ status: 'retired', retired_at: at(iat) }),
    });
  });

  it('a refusal for the key carries its facts: key_window, key_compromised, key_withdrawn', async () => {
    await expect(
      check(historyOf(retired(key, CORPUS_ISSUER, at(iat - 9), at(iat - 1)))),
    ).resolves.toMatchObject({
      valid: false,
      reason: 'key_window',
      signing_key: facts({ status: 'retired', retired_at: at(iat - 1) }),
    });
    await expect(
      check(historyOf(compromised(key, CORPUS_ISSUER, at(iat - 9), 'unknown'))),
    ).resolves.toMatchObject({
      valid: false,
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
      valid: false,
      reason: 'key_withdrawn',
      signing_key: facts({
        status: 'retired',
        retired_at: at(iat + 9),
        material: 'withdrawn',
        withdrawn_at: '2030-01-01T00:00:00.000Z',
      }),
    });
  });

  it('is null with no history to be had, for a key the issuer never used, and for any other refusal', async () => {
    serveGlobally(new TypeError('network down'));
    await expect(check('fetch')).resolves.toMatchObject({
      reason: 'key_trust_unavailable',
      signing_key: null,
    });
    await expect(
      check(historyOf(active(throwaway('hist-other'), CORPUS_ISSUER, at(iat - 9)))),
    ).resolves.toMatchObject({ reason: 'unknown_kid', signing_key: null });
    await expect(
      check(historyOf(active(key, CORPUS_ISSUER, at(iat - 9))), bundle({ approved: false })),
    ).resolves.toMatchObject({ reason: 'input_mismatch', signing_key: null });
  });

  it('carries no public key, reason line or discovery time', async () => {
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
});

describe("receipts.verifyResponse returns the signing key's facts with keyHistory only", () => {
  const key = throwaway('hist-v');

  it('adds signingKey beside the claims when the history is given, and nothing without it', async () => {
    vi.useFakeTimers({ now });
    const f = fixture();
    const receipt = signPayload(
      independentCanonical(f.claims),
      { alg: 'EdDSA', kid: key.kid, typ: 'sess-receipt+jwt' },
      key.privateKey,
    );
    const response = { ...f.response, receipt };
    const session = { ...f.session, responses: [response] };
    const resource = createReceiptResource({
      receiptIssuer: FIXTURE_ISSUER,
      operationTimeoutMs: 1000,
      baseUrl: FIXTURE_ISSUER,
      retrieveSession: async () => ({
        data: structuredClone(session),
        meta: { status: 200, attempts: 1, etag: '"current-1"', workspaceId: f.claims.aud },
      }),
      retrieveSurface: async () => ({ data: structuredClone(f.surface), meta: { status: 200, attempts: 1 } }),
      publicGet: async () => ({ data: { keys: [key.jwk] }, meta: { status: 200, attempts: 1 } }),
    });
    const iat = f.claims.iat;
    const plain = await resource.verifyResponse({ sessionId, response });
    expect(plain).not.toHaveProperty('signingKey');
    const held = await resource.verifyResponse(
      { sessionId, response },
      { keyHistory: historyOf(retired(key, FIXTURE_ISSUER, at(iat - 60), at(iat))) },
    );
    expect(held.signingKey).toEqual({
      kid: key.kid,
      status: 'retired',
      activated_at: at(iat - 60),
      retired_at: at(iat),
      compromised_from: null,
      compromise_published_at: null,
      material: 'published',
      withdrawn_at: null,
    });
    expect(held.claims.iat).toBe(iat);
  });
});
