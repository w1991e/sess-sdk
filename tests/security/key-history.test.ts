// The reader of the receipt key history (Sess L-198, the key history's car 4): the strict parse of
// the runtime's historical key-status document, its fetch, keyWindowFor and a key's standing at a
// receipt's signed time (Sess car 3's rule and reasons; Decision 0009 Amendment 16 §7). The fixture
// is the Sess repository's packages/security/receipt-key-history.json byte for byte (Sess car 2,
// 02cc54b4). Every other key here is a throwaway key generated in this test.
import { generateKeyPairSync } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  fetchReceiptKeyHistory,
  historyKeysFor,
  keyWindowFor,
  MAX_RECEIPT_KEY_HISTORY_BYTES,
  MAX_RECEIPT_KEY_HISTORY_KEYS,
  parseReceiptKeyHistory,
  RECEIPT_KEY_HISTORY_PATH,
  receiptKeyStanding,
  unknownKidStanding,
  type FetchKeyHistory,
  type KeyHistorySource,
} from '../../src/receipts/key-history.js';
import * as receipts from '../../src/receipts/index.js';
import * as root from '../../src/index.js';

const CAR2_TEXT = readFileSync(new URL('../fixtures/receipt-key-history.json', import.meta.url), 'utf8');
type Doc = { version: number; revision: number; keys: Record<string, unknown>[] };
const car2 = () => JSON.parse(CAR2_TEXT) as Doc;
const ISSUER = 'https://api.sess.si';

const throwawayX = (): string => {
  const { publicKey } = generateKeyPairSync('ed25519');
  return String(publicKey.export({ format: 'jwk' }).x);
};
const jwk = (kid: string) => ({ kty: 'OKP', crv: 'Ed25519', x: throwawayX(), kid, alg: 'EdDSA', use: 'sig' });

const ACTIVATED = '2026-11-01T10:00:00.000Z';
const RETIRED = '2026-11-20T10:00:00.000Z';
const sec = (at: string) => Date.parse(at) / 1000;

/**
 * The production issuer's served document after a rotation: one retired, one active, one
 * compromised and one retired key whose material is withdrawn.
 */
function rotated(): Doc {
  return {
    version: 1,
    revision: 3,
    keys: [
      {
        kid: 'old-1',
        issuer: ISSUER,
        uses: ['receipt', 'archival_core'],
        public_jwk: jwk('old-1'),
        activated_at: ACTIVATED,
        retired_at: RETIRED,
        status: 'retired',
        reason: 'Rotated.',
        material: 'published',
      },
      {
        kid: 'new-1',
        issuer: ISSUER,
        uses: ['receipt', 'archival_core'],
        public_jwk: jwk('new-1'),
        activated_at: RETIRED,
        retired_at: null,
        status: 'active',
        reason: 'Current.',
        material: 'published',
      },
      {
        kid: 'bad-1',
        issuer: ISSUER,
        uses: ['receipt'],
        public_jwk: jwk('bad-1'),
        activated_at: '2026-10-01T00:00:00.000Z',
        retired_at: '2026-10-15T00:00:00.000Z',
        status: 'compromised',
        reason: 'Leaked.',
        compromised_from: 'unknown',
        compromise_discovered_at: '2026-10-20T00:00:00.000Z',
        compromise_published_at: '2026-10-21T00:00:00.000Z',
        material: 'published',
      },
      {
        kid: 'gone-1',
        issuer: ISSUER,
        uses: ['receipt'],
        activated_at: '2026-09-01T00:00:00.000Z',
        retired_at: '2026-09-15T00:00:00.000Z',
        status: 'retired',
        reason: 'Nothing it signed remains.',
        material: 'withdrawn',
        withdrawn_at: '2026-10-30T00:00:00.000Z',
      },
    ],
  };
}

const rejects = (value: unknown) =>
  expect(() => parseReceiptKeyHistory(value)).toThrow(
    expect.objectContaining({ kind: 'receipt_verification', code: 'INVALID_KEY_HISTORY' }),
  );

describe('parseReceiptKeyHistory', () => {
  it("accepts car 2's exact file and returns each key's kid, public key, dates and status", () => {
    const history = parseReceiptKeyHistory(JSON.parse(CAR2_TEXT));
    expect(history.version).toBe(1);
    expect(history.revision).toBe(1);
    expect(JSON.stringify(history)).toBe(JSON.stringify(JSON.parse(CAR2_TEXT)));
    expect(Object.isFrozen(history.keys[0])).toBe(true);
    const window = keyWindowFor(history, 'rcpt-202610');
    expect(window).toEqual({
      kid: 'rcpt-202610',
      publicKey: car2().keys[0]!.public_jwk,
      status: 'active',
      material: 'published',
      activated_at: '2026-10-11T20:04:09.000Z',
      retired_at: null,
    });
    expect(keyWindowFor(history, 'nope')).toBeUndefined();
  });

  it('accepts retired, compromised and withdrawn entries as the runtime publishes them', () => {
    const history = parseReceiptKeyHistory(rotated());
    expect(keyWindowFor(history, 'bad-1')).toMatchObject({
      status: 'compromised',
      compromised_from: 'unknown',
    });
    const gone = keyWindowFor(history, 'gone-1');
    expect(gone).toMatchObject({ material: 'withdrawn', withdrawn_at: '2026-10-30T00:00:00.000Z' });
    expect(gone).not.toHaveProperty('publicKey');
  });

  it('rejects an extra or missing member at every level', () => {
    rejects({ ...car2(), extra: 1 });
    const { revision: _r, ...noRevision } = car2();
    rejects(noRevision);
    const withExtra = car2();
    withExtra.keys[0]!.note = 'x';
    rejects(withExtra);
    const noReason = car2();
    delete noReason.keys[0]!.reason;
    rejects(noReason);
    const noRetired = car2();
    delete noRetired.keys[0]!.retired_at;
    rejects(noRetired);
    const jwkExtra = car2();
    (jwkExtra.keys[0]!.public_jwk as Record<string, unknown>).key_ops = ['verify'];
    rejects(jwkExtra);
    const jwkMissing = car2();
    delete (jwkMissing.keys[0]!.public_jwk as Record<string, unknown>).use;
    rejects(jwkMissing);
    // Compromise members only on a compromised key, and all three of them.
    const strayCompromise = car2();
    strayCompromise.keys[0]!.compromised_from = 'unknown';
    rejects(strayCompromise);
    const partialCompromise = rotated();
    delete (partialCompromise.keys[2] as Record<string, unknown>).compromise_published_at;
    rejects(partialCompromise);
    // Published material carries public_jwk and no withdrawn_at; withdrawn material the reverse.
    const withdrawnWithKey = rotated();
    (withdrawnWithKey.keys[3] as Record<string, unknown>).public_jwk = jwk('gone-1');
    rejects(withdrawnWithKey);
    const publishedNoKey = car2();
    delete publishedNoKey.keys[0]!.public_jwk;
    rejects(publishedNoKey);
  });

  it('rejects values that break the rules one revision can show', () => {
    rejects({ ...car2(), version: 2 });
    rejects({ ...car2(), revision: 0 });
    rejects({ ...car2(), keys: [] });
    const dupKid = car2();
    dupKid.keys[1] = { ...dupKid.keys[0]!, issuer: 'https://api.preview.sess.si' };
    rejects(dupKid);
    const twoActive = rotated();
    twoActive.keys[0] = { ...twoActive.keys[0]!, status: 'active', retired_at: null };
    rejects(twoActive);
    const retiredBeforeActive = rotated();
    retiredBeforeActive.keys[0]!.retired_at = '2026-10-01T00:00:00.000Z';
    rejects(retiredBeforeActive);
    const loose = rotated();
    loose.keys[0]!.retired_at = '2026-11-20T10:00:00Z';
    rejects(loose);
    const httpIssuer = car2();
    httpIssuer.keys[0]!.issuer = 'http://api.sess.si';
    rejects(httpIssuer);
    const kidMismatch = car2();
    (kidMismatch.keys[0]!.public_jwk as Record<string, unknown>).kid = 'other';
    rejects(kidMismatch);
  });

  it('rejects an oversize document and too many keys', () => {
    const many = rotated();
    const filler = (i: number) => ({
      kid: `k-${i}`,
      issuer: ISSUER,
      uses: ['receipt'],
      public_jwk: jwk(`k-${i}`),
      activated_at: ACTIVATED,
      retired_at: RETIRED,
      status: 'retired',
      reason: 'Rotated.',
      material: 'published',
    });
    many.keys = [
      many.keys[1]!,
      ...Array.from({ length: MAX_RECEIPT_KEY_HISTORY_KEYS - 1 }, (_, i) => filler(i)),
    ];
    expect(parseReceiptKeyHistory(many).keys).toHaveLength(MAX_RECEIPT_KEY_HISTORY_KEYS);
    many.keys.push(filler(999));
    rejects(many);
    // Within the field bounds no document reaches the byte bound, so it is the first check a padded
    // document meets (before the schema); the fetch's body bound is tested below.
    const oversize = car2();
    oversize.keys[0]!.reason = 'x'.repeat(MAX_RECEIPT_KEY_HISTORY_BYTES);
    rejects(oversize);
  });
});

/** A fetch that answers one body, recording each call. */
function serve(body: string | Uint8Array<ArrayBuffer>, status = 200) {
  const calls: { url: string; init: RequestInit }[] = [];
  const fetch: FetchKeyHistory = async (url, init) => {
    calls.push({ url, init });
    return new Response(body, { status, headers: { 'content-type': 'application/json' } });
  };
  return { calls, fetch };
}

describe('fetchReceiptKeyHistory', () => {
  const served = () => JSON.stringify({ ...car2(), keys: [car2().keys[0]] });

  it("reads the issuer's served document with one credential-free GET", async () => {
    const { calls, fetch } = serve(served());
    const result = await fetchReceiptKeyHistory(ISSUER, { fetch });
    expect(result.ok).toBe(true);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe(`${ISSUER}${RECEIPT_KEY_HISTORY_PATH}`);
    expect(calls[0]!.init).toMatchObject({ method: 'GET', redirect: 'error', credentials: 'omit' });
    expect(calls[0]!.init.headers).toEqual({ accept: 'application/json' });
  });

  const unavailable = { ok: false, reason: 'key_trust_unavailable' };

  it('answers unavailable when the fetch fails or the answer is not 200', async () => {
    const failing: FetchKeyHistory = async () => {
      throw new TypeError('network down');
    };
    expect(await fetchReceiptKeyHistory(ISSUER, { fetch: failing })).toEqual(unavailable);
    expect(await fetchReceiptKeyHistory(ISSUER, serve(served(), 503))).toEqual(unavailable);
    expect(await fetchReceiptKeyHistory(ISSUER, serve(served(), 404))).toEqual(unavailable);
  });

  it('answers unavailable on bad JSON, a malformed document or an oversize body', async () => {
    expect(await fetchReceiptKeyHistory(ISSUER, serve('{"version":1,'))).toEqual(unavailable);
    expect(await fetchReceiptKeyHistory(ISSUER, serve(new Uint8Array([0xff, 0xfe])))).toEqual(unavailable);
    expect(await fetchReceiptKeyHistory(ISSUER, serve(JSON.stringify({ ...car2(), extra: 1 })))).toEqual(
      unavailable,
    );
    expect(
      await fetchReceiptKeyHistory(ISSUER, serve(' '.repeat(MAX_RECEIPT_KEY_HISTORY_BYTES + 1))),
    ).toEqual(unavailable);
  });

  it("answers unavailable for an entry under another issuer, or an issuer that isn't a bare https origin", async () => {
    // Car 2's whole file holds both issuers; the runtime serves only its own entries.
    expect(await fetchReceiptKeyHistory(ISSUER, serve(CAR2_TEXT))).toEqual(unavailable);
    const { calls, fetch } = serve(served());
    expect(await fetchReceiptKeyHistory('http://api.sess.si', { fetch })).toEqual(unavailable);
    expect(await fetchReceiptKeyHistory('https://api.sess.si/', { fetch })).toEqual(unavailable);
    expect(calls).toHaveLength(0);
  });
});

describe('receiptKeyStanding (Sess car 3: the window rule and its four reasons)', () => {
  const available = (doc: Doc = rotated()): KeyHistorySource => ({
    status: 'available',
    history: parseReceiptKeyHistory(doc),
  });
  const standing = (kid: string, iat: number, source = available()) =>
    receiptKeyStanding(source, { issuer: ISSUER, kid, iat });

  it('passes a retired key at both boundaries of its window and inside it', () => {
    expect(standing('old-1', sec(ACTIVATED))).toMatchObject({ ok: true, entry: { kid: 'old-1' } });
    expect(standing('old-1', sec(RETIRED))).toMatchObject({ ok: true });
    expect(standing('old-1', sec(ACTIVATED) + 3600)).toMatchObject({ ok: true });
  });

  it('gives key_window one second before activation and one second after retirement', () => {
    expect(standing('old-1', sec(ACTIVATED) - 1)).toEqual({ ok: false, reason: 'key_window' });
    expect(standing('old-1', sec(RETIRED) + 1)).toEqual({ ok: false, reason: 'key_window' });
  });

  it('compares at whole seconds: each bound floored', () => {
    const doc = rotated();
    doc.keys[0]!.activated_at = '2026-11-01T10:00:00.500Z';
    doc.keys[0]!.retired_at = '2026-11-20T10:00:00.250Z';
    const h = available(doc);
    // A receipt signed at 10:00:00.700 carries iat 10:00:00; one signed at .100 on retirement day too.
    expect(standing('old-1', sec('2026-11-01T10:00:00.000Z'), h)).toMatchObject({ ok: true });
    expect(standing('old-1', sec('2026-11-20T10:00:00.000Z'), h)).toMatchObject({ ok: true });
    expect(standing('old-1', sec('2026-11-20T10:00:01.000Z'), h)).toEqual({
      ok: false,
      reason: 'key_window',
    });
  });

  it('passes an active key from its activation with no end, and gives key_window before it', () => {
    expect(standing('new-1', sec(RETIRED))).toMatchObject({ ok: true });
    expect(standing('new-1', sec(RETIRED) + 86_400 * 365)).toMatchObject({ ok: true });
    expect(standing('new-1', sec(RETIRED) - 1)).toEqual({ ok: false, reason: 'key_window' });
  });

  it('gives key_compromised for a compromised key whatever its iat, key_withdrawn for withdrawn material', () => {
    expect(standing('bad-1', sec('2026-10-02T00:00:00.000Z'))).toEqual({
      ok: false,
      reason: 'key_compromised',
    });
    expect(standing('gone-1', sec('2026-09-02T00:00:00.000Z'))).toEqual({
      ok: false,
      reason: 'key_withdrawn',
    });
  });

  it('gives unknown_kid for a kid on no entry of the issuer', () => {
    expect(standing('never', sec(ACTIVATED))).toEqual({ ok: false, reason: 'unknown_kid' });
    expect(
      receiptKeyStanding(available(), { issuer: 'https://other.example', kid: 'old-1', iat: sec(ACTIVATED) }),
    ).toEqual({ ok: false, reason: 'unknown_kid' });
  });

  it('gives key_trust_unavailable when the history could not be fetched or read, never a guessed cutoff', async () => {
    const failed = await fetchReceiptKeyHistory(ISSUER, serve('not json'));
    expect(failed).toEqual({ ok: false, reason: 'key_trust_unavailable' });
    expect(standing('old-1', sec(ACTIVATED), { status: 'unavailable' })).toEqual({
      ok: false,
      reason: 'key_trust_unavailable',
    });
  });

  it('refuses an iat that is not whole seconds as key_window, never a pass', () => {
    expect(standing('old-1', sec(ACTIVATED) + 0.5)).toEqual({ ok: false, reason: 'key_window' });
  });

  it("lists the issuer's published material only, and tells a withdrawn kid from an unknown one", () => {
    const h = available();
    const keys = historyKeysFor(parseReceiptKeyHistory(rotated()), ISSUER);
    expect(keys.map((k) => k.kid)).toEqual(['old-1', 'new-1', 'bad-1']);
    expect(unknownKidStanding(h, ISSUER, 'gone-1')).toBe('key_withdrawn');
    expect(unknownKidStanding(h, ISSUER, 'never')).toBeNull();
    expect(unknownKidStanding({ status: 'unavailable' }, ISSUER, 'never')).toBe('key_trust_unavailable');
    expect(unknownKidStanding(undefined, ISSUER, 'gone-1')).toBeNull();
  });
});

describe('the packed public API', () => {
  it('does not export the key-history reader or the standing functions from any entry point', () => {
    for (const entry of [receipts, root] as Record<string, unknown>[])
      for (const name of [
        'parseReceiptKeyHistory',
        'fetchReceiptKeyHistory',
        'keyWindowFor',
        'receiptKeyStanding',
        'unknownKidStanding',
        'historyKeysFor',
        'keyHistoryLoader',
        'signingKeyOf',
        'signingKeyFor',
      ])
        expect(entry).not.toHaveProperty(name);
    // The reasons are exported as values, from the receipts entry point only.
    expect(receipts).toHaveProperty('KEY_STANDING_REJECTIONS');
    expect(root).not.toHaveProperty('KEY_STANDING_REJECTIONS');
  });
});
