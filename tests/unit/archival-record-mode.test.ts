// checkReceiptFile's `archivalRecord` option: a caller can refuse a supplied receipt record, or
// accept only one, before anything leaves. Each refusal is its own reason and sends nothing (the
// fetch is never called). Without the option, or with `check`, the check is the one it was. Under
// `only`, a record is still checked against its contract before it is sent.
import { describe, expect, it } from 'vitest';
import { ARCHIVAL_RECORD_REFUSED, ARCHIVAL_RECORD_REQUIRED, checkReceiptFile } from '../../src/index.js';
import type { ArchivalRecordMode } from '../../src/index.js';
import { ARCHIVAL_RECORD_MAX_BYTES } from '../../src/receipts/supplied.js';
import { CORPUS_ISSUER, corpusPublicJwks } from '../fixtures/bundle/corpus-vectors.js';
import { bundleOf, closingReceipt, keptFile, roundReceipt } from '../fixtures/kept.js';
import { KEY_HISTORY_PATH, corpusKeyHistory } from '../fixtures/receipt-key-history.js';

const KEYS_URL = `${CORPUS_ISSUER}/.well-known/sess-receipt-keys.json`;
const HISTORY_URL = `${CORPUS_ISSUER}${KEY_HISTORY_PATH}`;
const ARCHIVAL_URL = `${CORPUS_ISSUER}/v1/receipts/verify-archival`;
const RECEIPT = 'synthetic-header.synthetic-claims.synthetic-signature';
const future = { acceptedAt: new Date(Date.now() - 60_000), expiresAt: new Date(Date.now() + 3_600_000) };

const record = () => ({
  type: 'sess.archival-envelope',
  version: 1,
  receipt: RECEIPT,
  signed_core: {
    type: 'sess.signed-archival-core',
    version: 1,
    core: {},
    signature: { alg: 'Ed25519', kid: 'k', value: 'v' },
  },
  evidence: [],
});

/** A fetch that records every call; it answers the key documents and the public record check. */
function network() {
  const sent: { url: string; method: string; body: string }[] = [];
  const fetch = async (url: string, init: RequestInit) => {
    sent.push({ url, method: init.method ?? 'GET', body: String(init.body ?? '') });
    if (url === KEYS_URL) return Response.json({ keys: corpusPublicJwks('current') });
    if (url === HISTORY_URL) return Response.json(corpusKeyHistory());
    if (url === ARCHIVAL_URL)
      return Response.json({
        signature: { status: 'valid', reason: 'verified' },
        key_trust: { status: 'valid', reason: 'trusted' },
        live_expiry: { status: 'valid', reason: 'unexpired', expires_at: null },
        claims: { session_id: 'ses_x', workspace_id: 'wks_x', accepted_at: '2026-12-01T00:00:00.000Z' },
        signing_key: { status: 'active', material: 'published', retired_at: null },
      });
    throw new Error(`no such address in this test: ${url}`);
  };
  return { sent, fetch };
}

async function run(file: Uint8Array | string, archivalRecord?: ArchivalRecordMode) {
  const net = network();
  const v = await checkReceiptFile(file, {
    issuer: CORPUS_ISSUER,
    fetch: net.fetch,
    ...(archivalRecord === undefined ? {} : { archivalRecord }),
  });
  return { v, sent: net.sent };
}

const NOT_CHECKED = {
  genuine_at_signing: 'not_checked',
  eligible_now: 'not_checked',
  content: 'not_checked',
  rounds: 'not_checked',
  answers: [],
  sent: 'nothing',
};

/** Every kind of file that is not a receipt record, with the kind the check reads it as. */
async function others(): Promise<[string, Uint8Array | string, string][]> {
  const r1 = await roundReceipt(1, future);
  const r2 = await roundReceipt(2, future);
  return [
    ['a decision bundle', JSON.stringify(bundleOf(r1)), 'decision_bundle'],
    [
      'a kept file',
      JSON.stringify(
        keptFile(1, [
          { receipt: r1, bundle: bundleOf(r1) },
          { receipt: r2, bundle: bundleOf(r2) },
        ]),
      ),
      'kept_file',
    ],
    ['a closing receipt', await closingReceipt([r1, r2]), 'closing_receipt'],
    ['a PDF', new Uint8Array(Buffer.from('%PDF-1.7\n%%EOF\n', 'latin1')), 'receipt_pdf'],
    ['an unrecognized file', JSON.stringify({ type: 'something-else' }), 'unrecognized'],
    ['bytes that are not text', new Uint8Array([0xff, 0xfe, 0x00, 0x80]), 'unrecognized'],
  ];
}

describe("archivalRecord: 'refuse' refuses a supplied receipt record here; nothing is sent", () => {
  const oversize = () => ({ ...record(), evidence: [{ pad: 'a'.repeat(ARCHIVAL_RECORD_MAX_BYTES) }] });
  const malformed = () => ({ ...record(), extra: true });
  it.each([
    ['a record with its contract’s shape', record],
    ['a record over the contract’s size', oversize],
    ['a record without its contract’s shape', malformed],
  ])('%s: refused with its own reason; the fetch is never called', async (_, make) => {
    const { v, sent } = await run(JSON.stringify(make()), 'refuse');
    expect(v).toEqual({
      kind: 'archival_envelope',
      outcome: 'unsupported',
      reason: ARCHIVAL_RECORD_REFUSED,
      ...NOT_CHECKED,
      issuer: CORPUS_ISSUER,
      checked_at: v.checked_at,
    });
    expect(sent).toEqual([]);
  });

  it('a person record is refused the same way', async () => {
    const person = {
      type: 'sess.archival-person-envelope',
      version: 2,
      receipt: RECEIPT,
      revision_envelope: { sess_revision: 2 },
      signed_projection: {
        type: 'sess.signed-archival-person-projection',
        version: 1,
        projection: {},
        signature: { alg: 'Ed25519', kid: 'k', value: 'v' },
      },
      evidence: [{}],
    };
    const { v, sent } = await run(JSON.stringify(person), 'refuse');
    expect(v).toMatchObject({ kind: 'archival_envelope', reason: ARCHIVAL_RECORD_REFUSED, sent: 'nothing' });
    expect(sent).toEqual([]);
  });

  it('every other kind is checked as without the option', async () => {
    for (const [, file] of await others()) {
      const a = await run(file, 'refuse');
      const b = await run(file);
      expect({ ...a.v, checked_at: '' }).toEqual({ ...b.v, checked_at: '' });
      expect(a.sent.map((s) => [s.method, s.url])).toEqual(b.sent.map((s) => [s.method, s.url]));
      expect(a.v.reason).not.toBe(ARCHIVAL_RECORD_REFUSED);
    }
  });

  it('a genuine bundle still verifies, with only the two key documents fetched', async () => {
    const { v, sent } = await run(JSON.stringify(bundleOf(await roundReceipt(1, future))), 'refuse');
    expect(v).toMatchObject({ kind: 'decision_bundle', outcome: 'verified', sent: 'key_request' });
    expect(sent.map((s) => [s.method, s.url])).toEqual([
      ['GET', HISTORY_URL],
      ['GET', KEYS_URL],
    ]);
  });
});

describe("archivalRecord: 'only' checks a supplied receipt record and refuses anything else here", () => {
  it('every other kind is refused with its own reason; the fetch is never called', async () => {
    for (const [, file, kind] of await others()) {
      const { v, sent } = await run(file, 'only');
      expect(v).toEqual({
        kind,
        outcome: 'unsupported',
        reason: ARCHIVAL_RECORD_REQUIRED,
        ...NOT_CHECKED,
        issuer: CORPUS_ISSUER,
        checked_at: v.checked_at,
      });
      expect(sent).toEqual([]);
    }
  });

  it('a record with its contract’s shape goes to the public check, as checked, and nothing else is requested', async () => {
    const { v, sent } = await run(JSON.stringify(record()), 'only');
    const plain = await run(JSON.stringify(record()));
    expect(v).toMatchObject({ kind: 'archival_envelope', sent: 'record_to_issuer' });
    expect({ ...v, checked_at: '' }).toEqual({ ...plain.v, checked_at: '' });
    expect(sent.map((s) => [s.method, s.url])).toEqual([['POST', ARCHIVAL_URL]]);
    expect(JSON.parse(sent[0]!.body)).toEqual(record());
  });

  it('the contract check still comes first: a record without its shape, or over its size, sends nothing', async () => {
    const malformed = await run(JSON.stringify({ ...record(), extra: true }), 'only');
    expect(malformed.v).toMatchObject({ outcome: 'invalid', reason: 'malformed', sent: 'nothing' });
    expect(malformed.sent).toEqual([]);
    const big = { ...record(), evidence: [{ pad: 'a'.repeat(ARCHIVAL_RECORD_MAX_BYTES) }] };
    const oversize = await run(JSON.stringify(big), 'only');
    expect(oversize.v).toMatchObject({ outcome: 'unsupported', reason: 'too_large', sent: 'nothing' });
    expect(oversize.sent).toEqual([]);
  });

  it('a duplicate key still never carries a second value to the issuer', async () => {
    const text = JSON.stringify(record()).replace(
      '"receipt":',
      '"receipt":"synthetic-shadowed-value","receipt":',
    );
    const { sent } = await run(text, 'only');
    expect(sent).toHaveLength(1);
    expect(sent[0]!.body).not.toContain('synthetic-shadowed-value');
  });
});

describe('the default is unchanged', () => {
  it("no option and 'check' answer and send exactly the same for every kind", async () => {
    const files = [...(await others()).map(([, f]) => f), JSON.stringify(record())];
    for (const file of files) {
      const a = await run(file);
      const b = await run(file, 'check');
      expect({ ...b.v, checked_at: '' }).toEqual({ ...a.v, checked_at: '' });
      expect(b.sent).toEqual(a.sent);
      expect([ARCHIVAL_RECORD_REFUSED, ARCHIVAL_RECORD_REQUIRED]).not.toContain(a.v.reason);
    }
  });

  it('without the option a record goes to the public check, and other kinds fetch the keys', async () => {
    const rec = await run(JSON.stringify(record()));
    expect(rec.v).toMatchObject({ kind: 'archival_envelope', sent: 'record_to_issuer' });
    expect(rec.sent.map((s) => s.url)).toEqual([ARCHIVAL_URL]);
    const bundle = await run(JSON.stringify(bundleOf(await roundReceipt(1, future))));
    expect(bundle.v).toMatchObject({ kind: 'decision_bundle', outcome: 'verified', sent: 'key_request' });
  });

  it('a value the option does not have is a TypeError, before anything is sent', async () => {
    const net = network();
    await expect(
      checkReceiptFile(JSON.stringify(record()), {
        issuer: CORPUS_ISSUER,
        fetch: net.fetch,
        archivalRecord: 'never' as ArchivalRecordMode,
      }),
    ).rejects.toThrow(TypeError);
    expect(net.sent).toEqual([]);
  });

  it.each([
    ['null', null],
    ['a wrong string', 'never'],
    ['a number', 1],
    ['an object', { mode: 'check' }],
    ['an empty string', ''],
  ])(
    '%s is refused as a TypeError before any request, for a record and for any other file',
    async (_, value) => {
      const files = [JSON.stringify(record()), JSON.stringify(bundleOf(await roundReceipt(1, future)))];
      let calls = 0;
      const fetch = async (url: string) => {
        calls += 1;
        throw new Error(`no request may be made: ${url}`);
      };
      for (const file of files) {
        await expect(
          checkReceiptFile(file, {
            issuer: CORPUS_ISSUER,
            fetch,
            archivalRecord: value as unknown as ArchivalRecordMode,
          }),
        ).rejects.toThrow(TypeError);
      }
      expect(calls).toBe(0);
    },
  );

  it('only an absent option takes the default', async () => {
    const net = network();
    const v = await checkReceiptFile(JSON.stringify(record()), {
      issuer: CORPUS_ISSUER,
      fetch: net.fetch,
      archivalRecord: undefined,
    });
    expect(v).toMatchObject({ kind: 'archival_envelope', sent: 'record_to_issuer' });
    expect(net.sent.map((s) => s.url)).toEqual([ARCHIVAL_URL]);
  });

  it('the two reasons are their own words', () => {
    expect(ARCHIVAL_RECORD_REFUSED).toBe('archival_record_refused');
    expect(ARCHIVAL_RECORD_REQUIRED).toBe('archival_record_required');
  });
});
