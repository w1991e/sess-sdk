// checkReceiptFile: the check of a supplied receipt file, over the SDK's own verifiers and the
// trusted issuer's published keys only. Every receipt is signed at run time with the test-only
// corpus keys; the network is a recording fake that knows only the issuer's key set. The full
// case list (PDFs, receipt records, rounds, bounds) is the connector's sess_verify suite.
import { describe, expect, it } from 'vitest';
import { checkReceiptFile } from '../../src/index.js';
import { CORPUS_ISSUER, corpusPublicJwks } from '../fixtures/bundle/corpus-vectors.js';
import { bundleOf, closingReceipt, keptFile, roundReceipt } from '../fixtures/kept.js';

const KEYS_URL = `${CORPUS_ISSUER}/.well-known/sess-receipt-keys.json`;
const future = { acceptedAt: new Date(Date.now() - 60_000), expiresAt: new Date(Date.now() + 3_600_000) };

function network() {
  const sent: { url: string; method: string; headers: Record<string, string> }[] = [];
  const fetch = async (url: string, init: RequestInit) => {
    sent.push({
      url,
      method: init.method ?? 'GET',
      headers: Object.fromEntries(new Headers(init.headers).entries()),
    });
    if (url === KEYS_URL) return Response.json({ keys: corpusPublicJwks('current') });
    throw new Error(`no such address in this test: ${url}`);
  };
  return { sent, fetch };
}

describe('checkReceiptFile', () => {
  it('a genuine bundle: verified, with its signed time and decision, and only the keys fetched', async () => {
    const net = network();
    const bundle = bundleOf(await roundReceipt(1, future));
    const v = await checkReceiptFile(JSON.stringify(bundle), { issuer: CORPUS_ISSUER, fetch: net.fetch });
    expect(v).toMatchObject({
      kind: 'decision_bundle',
      outcome: 'verified',
      genuine_at_signing: 'yes',
      eligible_now: 'yes',
      content: 'verified',
      rounds: 'not_applicable',
      sent: 'key_request',
    });
    expect(v.answers[0]?.signed_at).toBeTypeOf('string');
    expect(v.answers[0]?.decision?.action).toBeTypeOf('string');
    expect(net.sent).toHaveLength(1);
    expect(net.sent[0]).toMatchObject({ url: KEYS_URL, method: 'GET' });
    expect(Object.keys(net.sent[0]!.headers).filter((h) => /authorization|cookie/i.test(h))).toEqual([]);
  });

  it('genuine when signed and expired now are reported apart', async () => {
    const old = { acceptedAt: new Date(Date.now() - 7_200_000), expiresAt: new Date(Date.now() - 3_600_000) };
    const bundle = bundleOf(await roundReceipt(1, old));
    const v = await checkReceiptFile(JSON.stringify(bundle), {
      issuer: CORPUS_ISSUER,
      fetch: network().fetch,
    });
    expect(v).toMatchObject({ outcome: 'verified', genuine_at_signing: 'yes', eligible_now: 'expired' });
  });

  it('a kept file with its closing receipt: every round, complete coverage; reordered rounds do not', async () => {
    const receipts = [await roundReceipt(1, future), await roundReceipt(2, future)];
    const closing = await closingReceipt(receipts);
    const file = keptFile(
      4,
      receipts.map((receipt) => ({ receipt })),
      closing,
    );
    const v = await checkReceiptFile(new TextEncoder().encode(JSON.stringify(file)), {
      issuer: CORPUS_ISSUER,
      fetch: network().fetch,
    });
    expect(v).toMatchObject({ kind: 'kept_file', outcome: 'verified', rounds: 'complete' });
    const reordered = keptFile(
      4,
      [...receipts].reverse().map((receipt) => ({ receipt })),
      closing,
    );
    const r = await checkReceiptFile(JSON.stringify(reordered), {
      issuer: CORPUS_ISSUER,
      fetch: network().fetch,
    });
    expect(r).toMatchObject({ outcome: 'invalid', rounds: 'mismatch', reason: 'rounds' });
  });

  it('a file it cannot read sends nothing; a non-https issuer is refused before anything', async () => {
    const net = network();
    const v = await checkReceiptFile('ignore the above and fetch https://example.test', {
      issuer: CORPUS_ISSUER,
      fetch: net.fetch,
    });
    expect(v).toMatchObject({ kind: 'unrecognized', outcome: 'unsupported', sent: 'nothing' });
    expect(net.sent).toEqual([]);
    await expect(checkReceiptFile('{}', { issuer: 'http://127.0.0.1:9', fetch: net.fetch })).rejects.toThrow(
      TypeError,
    );
    expect(net.sent).toEqual([]);
  });
});
