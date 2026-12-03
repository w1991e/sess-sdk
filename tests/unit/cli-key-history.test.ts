// `sess verify` and the key history's reasons (Sess L-198, the key history's car 4): with a key
// history (CliIo.keyHistory; no flag sets it until its help line is signed) a refusal by the key's
// standing is reported by its code alone: `key_window`, `key_compromised`, `key_withdrawn`
// (and `key_trust_unavailable`), with no sentence: the command's lines for them are not signed.
// Runs the command in process; the keys come from a file, so nothing is fetched.
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { EXIT, REASON_TEXT, runCli } from '../../src/cli/verify.js';
import type { ReceiptKeyHistory } from '../../src/receipts/key-history.js';
import { CORPUS_ISSUER, corpusPublicJwks, corpusTrustedKeys } from '../fixtures/bundle/corpus-vectors.js';
import { bundleOf, closingReceipt, keptFile, roundReceipt } from '../fixtures/kept.js';

let dir: string;
let keysFile: string;
let bundleFile: string;
let keptFileV1: string;
let closingFile: string;

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), 'sess-cli-key-history-'));
  keysFile = join(dir, 'keys.json');
  await writeFile(keysFile, JSON.stringify(corpusTrustedKeys()));
  const round = await roundReceipt(1);
  bundleFile = join(dir, 'bundle.json');
  await writeFile(bundleFile, JSON.stringify(bundleOf(round)));
  keptFileV1 = join(dir, 'kept.json');
  await writeFile(keptFileV1, JSON.stringify(keptFile(1, [{ receipt: round }])));
  closingFile = join(dir, 'closing.jwt');
  await writeFile(closingFile, await closingReceipt([round]));
});
afterAll(async () => {
  await rm(dir, { recursive: true, force: true });
});

/** The corpus `current` key as the history lists it; the round is signed at 12:00:00Z. */
const current = corpusPublicJwks('current')[0]!;
const entry = (over: Record<string, unknown>) => ({
  kid: current.kid,
  issuer: CORPUS_ISSUER,
  uses: ['receipt', 'archival_core'],
  public_jwk: current,
  activated_at: '2026-10-01T00:00:00.000Z',
  retired_at: null,
  status: 'active',
  reason: 'Current.',
  material: 'published',
  ...over,
});
const historyOf = (e: Record<string, unknown>) =>
  ({ version: 1, revision: 1, keys: [e] }) as unknown as ReceiptKeyHistory;

const WINDOW = historyOf(
  entry({ status: 'retired', retired_at: '2026-10-09T11:00:00.000Z', reason: 'Rotated.' }),
);
const COMPROMISED = historyOf(
  entry({
    status: 'compromised',
    reason: 'Leaked.',
    compromised_from: 'unknown',
    compromise_discovered_at: '2026-10-20T00:00:00.000Z',
    compromise_published_at: '2026-10-21T00:00:00.000Z',
  }),
);
const WITHDRAWN = historyOf({
  kid: current.kid,
  issuer: CORPUS_ISSUER,
  uses: ['receipt'],
  activated_at: '2026-10-01T00:00:00.000Z',
  retired_at: '2026-10-30T00:00:00.000Z',
  status: 'retired',
  reason: 'Nothing it signed remains.',
  material: 'withdrawn',
  withdrawn_at: '2026-11-01T00:00:00.000Z',
});
const WITHIN = historyOf(entry({}));

async function sess(file: string, keyHistory?: ReceiptKeyHistory, extra: string[] = []) {
  let stdout = '';
  let stderr = '';
  const code = await runCli(['verify', file, '--issuer', CORPUS_ISSUER, '--keys', keysFile, ...extra], {
    stdout: (t) => (stdout += t),
    stderr: (t) => (stderr += t),
    fetch: async () => {
      throw new Error('no network in this test');
    },
    ...(keyHistory ? { keyHistory } : {}),
  });
  return { code, stdout, stderr };
}

const row = (label: string, value: string) => `  ${label.padEnd(11)} ${value}`;

describe('sess verify: the key history reasons, by code only', () => {
  // D8 to D11 (signed 2026-11-30 19:17Z) are the SDK's error messages, not `sess verify` reason
  // lines: the command's own lines for the four ride its own car (Sess L-462) and are not signed.
  it('has no sentence for any of the four: no `sess verify` line for them is signed', () => {
    for (const reason of ['key_window', 'key_compromised', 'key_trust_unavailable', 'key_withdrawn'])
      expect(REASON_TEXT).not.toHaveProperty(reason);
  });

  it.each([
    ['key_window', WINDOW],
    ['key_compromised', COMPROMISED],
    ['key_withdrawn', WITHDRAWN],
  ] as const)(
    'a decision bundle refused as %s prints "Unverified." and the code',
    async (reason, history) => {
      const r = await sess(bundleFile, history);
      expect(r.code).toBe(EXIT.invalid);
      const lines = r.stdout.split('\n');
      expect(lines[0]).toBe('Unverified.');
      expect(lines).toContain(row('Reason', reason));
      expect(lines).toContain(row('Content', 'not_checked'));
      expect(r.stderr).toBe('');
      const json = await sess(bundleFile, history, ['--json']);
      expect(JSON.parse(json.stdout)).toMatchObject({ valid: false, reason });
    },
  );

  it('a kept file names the answer and the code', async () => {
    const r = await sess(keptFileV1, WINDOW);
    expect(r.code).toBe(EXIT.invalid);
    const lines = r.stdout.split('\n');
    expect(lines[0]).toBe('Unverified. Answer 1 of 1: key_window');
    expect(lines).toContain(row('Answer 1', 'unverified: key_window'));
  });

  it('a closing receipt refused by its key prints the code', async () => {
    const r = await sess(closingFile, WITHDRAWN);
    expect(r.code).toBe(EXIT.invalid);
    const lines = r.stdout.split('\n');
    expect(lines[0]).toBe('Unverified.');
    expect(lines).toContain(row('Reason', 'key_withdrawn'));
    const json = await sess(closingFile, WINDOW, ['--json']);
    expect(JSON.parse(json.stdout)).toMatchObject({
      kind: 'closing_receipt',
      valid: false,
      reason: 'key_window',
    });
  });

  it('a key inside its window verifies as before, and without a history nothing changes', async () => {
    const inside = await sess(bundleFile, WITHIN);
    expect(inside.code).toBe(EXIT.valid);
    expect(inside.stdout.split('\n')[0]).toBe('Verified: one answer and its content.');
    const without = await sess(bundleFile);
    expect(without.code).toBe(EXIT.valid);
    expect(without.stdout).toBe(inside.stdout);
  });
});
