// Field observation 14 (17 December, production): the released verifier
// (`npx @sess.si/sdk verify …`) could not fetch Sess's published receipt keys and exited 4 twice;
// minutes later the comparison of receipts and a one-number edit of a copy behaved correctly.
// Reproduced here on isolated fixtures only (the bundle corpus's public test keys, scripted key
// fetches and a preloaded fake fetch in a real Node process; nothing reaches a Sess deployment):
// every way the key fetch can fail gives exit 4 with the signed words and no verdict for or
// against the file, no key inside the file and no other key is trusted in its place, and when the
// keys return the same original file verifies while a one-number edit of a copy is rejected.
// Covered on the library function the command uses (fetchPublishedKeys), the command in process
// (runCli), the command built from source as a real Node process (src/cli/main.ts bundled with
// esbuild, as tests/unit/cli.test.ts does; not the published package), and the SDK's own receipt
// verification (sess.receipts). Timing: one test waits the real 5-second key-fetch deadline; the
// SDK receipt cases move only the fake Date and elapsed-time (performance) clocks; nothing else sleeps.
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { build } from 'esbuild';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { EXIT, WORDS, runCli } from '../../src/cli/verify.js';
import { RECEIPT_KEYS_PATH, fetchPublishedKeys } from '../../src/cli/keys.js';
import { Sess, SessError } from '../../src/index.js';
import { CORPUS_ISSUER, corpusPublicJwks, corpusTrustedKeys } from '../fixtures/bundle/corpus-vectors.js';
import { createFakeRuntime, FAKE_SESSION_ID } from '../fixtures/fake-runtime.mjs';
import { API_KEY, INTERACTION } from '../fixtures/api.js';
import { bundleOf, keptFile, roundReceipt } from '../fixtures/kept.js';

const KEYS_URL = `${CORPUS_ISSUER}${RECEIPT_KEYS_PATH}`;
const INPUT = { amount: 120 };
/** The signed words the command pins (Sess copy.md; tests/unit/cli-signed-words.test.ts). */
const UNREACHABLE =
  "Sess's published keys couldn't be reached, so this receipt wasn't checked. Try again in a moment.";
const UNUSABLE =
  "The keys published at this address aren't a key set this command can use, so this receipt wasn't checked.";

const json = (body: unknown, status = 200, type = 'application/json') =>
  new Response(typeof body === 'string' ? body : JSON.stringify(body), {
    status,
    headers: { 'content-type': type },
  });

/** Every way the published-key fetch fails, as the field could meet it, and what it is called. */
type Failure = [
  label: string,
  respond: (init: RequestInit) => Promise<Response>,
  why: 'unreachable' | 'unusable',
];
const FAILURES: Failure[] = [
  [
    'connection refused',
    () =>
      Promise.reject(
        new TypeError('fetch failed', {
          cause: Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:443'), { code: 'ECONNREFUSED' }),
        }),
      ),
    'unreachable',
  ],
  ['a gateway 504', async () => json('<html>504 Gateway Time-out</html>', 504, 'text/html'), 'unreachable'],
  [
    'a timeout',
    () => Promise.reject(new DOMException('The operation was aborted due to timeout', 'TimeoutError')),
    'unreachable',
  ],
  [
    'an HTML error page with 200',
    async () => json('<html><body>Error</body></html>', 200, 'text/html'),
    'unusable',
  ],
  ['malformed JSON', async () => json('{"keys": [', 200), 'unusable'],
  ['an empty key set', async () => json({ keys: [] }), 'unusable'],
];

let dir: string;
let original: string;
let edited: string;
let bundleFile: string;
let attacker: string;
let attackerBundle: string;
let keysFile: string;

interface Result {
  code: number;
  stdout: string;
  stderr: string;
  urls: string[];
}

/** `sess <args>` in process; the published-key fetch is `respond`, every call recorded. */
async function sess(args: string[], respond: (init: RequestInit) => Promise<Response>): Promise<Result> {
  let stdout = '';
  let stderr = '';
  const urls: string[] = [];
  const code = await runCli(args, {
    stdout: (t) => (stdout += t),
    stderr: (t) => (stderr += t),
    fetch: async (url, init) => {
      urls.push(url);
      return respond(init);
    },
  });
  return { code, stdout, stderr, urls };
}
const published = async () => json(corpusTrustedKeys());
const fetchless = async (): Promise<Response> => {
  throw new Error('nothing may be fetched here');
};
const verify = (file: string, ...extra: string[]) => ['verify', file, '--issuer', CORPUS_ISSUER, ...extra];
const digest = async (file: string) =>
  createHash('sha256')
    .update(await readFile(file))
    .digest('hex');

/** Nothing printed for a failed key fetch can be read as a verdict on the file. */
function noVerdict(r: Result, why: 'unreachable' | 'unusable') {
  expect(r.code).toBe(EXIT.keysUnavailable);
  expect(r.stderr).toBe('');
  expect(r.stdout).toBe(
    `${why === 'unusable' ? UNUSABLE : UNREACHABLE}\n  ${'Keys'.padEnd(11)} ${KEYS_URL}\n`,
  );
  expect(r.stdout).not.toMatch(/verified|valid|reason|answer \d|signature|edited|changed/i);
  expect(r.urls).toEqual([KEYS_URL]);
}

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), 'sess-l1059-keys-'));
  const receipt = await roundReceipt(1, { input: INPUT });
  const kept = JSON.stringify(keptFile(1, [{ receipt, bundle: bundleOf(receipt, false, INPUT) }]));
  original = join(dir, 'kept.json');
  await writeFile(original, kept);
  // A copy with one number edited: the answer's amount, the only place it appears in the file.
  expect(kept.split('"amount":120').length).toBe(2);
  edited = join(dir, 'kept-edited.json');
  await writeFile(edited, kept.replace('"amount":120', '"amount":121'));
  bundleFile = join(dir, 'bundle.json');
  await writeFile(bundleFile, JSON.stringify(bundleOf(receipt, false, INPUT)));
  // An attacker's receipt under the issuer's current kid, carrying the attacker's own key inside.
  const forged = await roundReceipt(1, { input: INPUT, key: 'stranger' });
  const forgedBundle = { ...bundleOf(forged, false, INPUT), keys: { keys: corpusPublicJwks('stranger') } };
  attacker = join(dir, 'kept-attacker.json');
  await writeFile(attacker, JSON.stringify(keptFile(1, [{ receipt: forged, bundle: forgedBundle }])));
  attackerBundle = join(dir, 'bundle-attacker.json');
  await writeFile(attackerBundle, JSON.stringify(forgedBundle));
  keysFile = join(dir, 'keys.json');
  await writeFile(keysFile, JSON.stringify(corpusTrustedKeys()));
});

afterAll(async () => {
  if (dir) await rm(dir, { recursive: true, force: true });
});

afterEach(() => vi.useRealTimers());

describe('observation 14: the library function the command uses (fetchPublishedKeys)', () => {
  // 14: each failure is reported as unreachable or unusable, and never carries keys.
  it.each(FAILURES)('reports %s without any keys', async (_label, respond, why) => {
    const result = await fetchPublishedKeys(KEYS_URL, (_u, init) => respond(init));
    expect(result).toEqual({ ok: false, why });
    expect('keys' in result).toBe(false);
  });

  // 14: a fetch that never answers ends at the command's own deadline (5 s), as unreachable.
  it('ends a fetch that never answers at its deadline, with no keys', { timeout: 15_000 }, async () => {
    const started = performance.now();
    const result = await fetchPublishedKeys(
      KEYS_URL,
      (_u, init) =>
        new Promise((_resolve, reject) =>
          init.signal?.addEventListener('abort', () => reject(init.signal?.reason), { once: true }),
        ),
    );
    expect(result).toEqual({ ok: false, why: 'unreachable' });
    expect(performance.now() - started).toBeLessThan(10_000);
  });

  // 14: when the keys return, the same function returns exactly the published set.
  it('returns the published set once it is served again', async () => {
    expect(await fetchPublishedKeys(KEYS_URL, published)).toEqual({ ok: true, keys: corpusTrustedKeys() });
  });
});

describe('observation 14: sess verify, in process', () => {
  // 14: a genuine kept file gives exit 4 and no verdict, in text and in JSON, for every failure.
  it.each(FAILURES)(
    'exits 4 with no verdict on a genuine kept file when %s',
    async (_label, respond, why) => {
      noVerdict(await sess(verify(original), respond), why);
      const asJson = await sess(verify(original, '--json'), respond);
      expect(asJson.code).toBe(EXIT.keysUnavailable);
      // The JSON names only that the keys failed: no status, no rounds, no checked answer. As it is
      // today: it says `"valid": false`, which a reader of `valid` alone could take
      // for a rejection; `reason: keys_*` and exit 4 tell it apart. A deliberate correction of this
      // field is an explained expectation change, not a regression.
      expect(JSON.parse(asJson.stdout)).toEqual({ valid: false, reason: `keys_${why}`, keys_url: KEYS_URL });
    },
  );

  // 14: a decision bundle on its own is not checked either.
  it.each(FAILURES)('exits 4 with no verdict on a decision bundle when %s', async (_label, respond, why) => {
    noVerdict(await sess(verify(bundleFile), respond), why);
  });

  // 14: the attacker's key inside the file is never trusted when the fetch fails: exit 4, not 0.
  it.each(FAILURES)('never trusts a key carried inside the file when %s', async (_label, respond, why) => {
    noVerdict(await sess(verify(attacker), respond), why);
    noVerdict(await sess(verify(attackerBundle), respond), why);
  });

  // 14: after failures, the same original file verifies once the keys are served again; a
  // one-number edit of a copy is rejected (exit 1, not 4); the attacker's file is rejected.
  it('verifies the same original file when the keys return, and rejects the edited copy', async () => {
    const before = await digest(original);
    for (const [, respond, why] of FAILURES) noVerdict(await sess(verify(original), respond), why);
    expect(await digest(original)).toBe(before);
    const ok = await sess(verify(original), published);
    expect([ok.code, ok.stderr, ok.urls]).toEqual([EXIT.valid, '', [KEYS_URL]]);
    expect(ok.stdout.split('\n')[0]).toBe('Verified: a kept file with 1 answer, each checked.');
    const bundleOk = await sess(verify(bundleFile), published);
    expect([bundleOk.code, bundleOk.stdout.split('\n')[0]]).toEqual([
      EXIT.valid,
      'Verified: one answer and its content.',
    ]);
    const copy = await sess(verify(edited), published);
    expect(copy.code).toBe(EXIT.invalid);
    expect(copy.stdout.split('\n').slice(0, 2)).toEqual([
      'Unverified. Answer 1 of 1: The answer in this file is not the one the receipt signed.',
      '  Answer 1    unverified: input_mismatch',
    ]);
    const forged = await sess(verify(attacker), published);
    expect(forged.code).toBe(EXIT.invalid);
    expect(forged.stdout.split('\n').slice(0, 2)).toEqual([
      'Unverified. Answer 1 of 1: The signature does not match the key it names.',
      '  Answer 1    unverified: signature',
    ]);
    expect((await sess(verify(attackerBundle), published)).code).toBe(EXIT.invalid);
  });

  // 14: only the documented --keys option replaces the fetch: then nothing is fetched at all.
  it('uses other keys only when --keys is given, and then fetches nothing', async () => {
    const r = await sess(verify(original, '--keys', keysFile), fetchless);
    expect([r.code, r.urls]).toEqual([EXIT.valid, []]);
    expect((await sess(verify(edited, '--keys', keysFile), fetchless)).code).toBe(EXIT.invalid);
    expect((await sess(verify(attacker, '--keys', keysFile), fetchless)).code).toBe(EXIT.invalid);
  });

  // 14: the pinned words are the command's own constants.
  it('prints the signed words the command pins', () => {
    expect([WORDS.KEYS_UNREACHABLE, WORDS.KEYS_UNUSABLE]).toEqual([UNREACHABLE, UNUSABLE]);
  });
});

// The preloaded fake: the only fetch the executable can make is the issuer's key-set URL, answered
// as SESS_FIXTURE_KEYS says; any other network entry point ends the process with status 97.
const PRELOAD = `
import dns from 'node:dns';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import tls from 'node:tls';
import { readFileSync } from 'node:fs';
const deny = (name) => () => { process.stderr.write('NETWORK-ATTEMPT:' + name + '\\n'); process.exit(97); };
net.connect = net.createConnection = deny('net');
net.Socket.prototype.connect = deny('socket');
tls.connect = deny('tls');
dns.lookup = deny('dns');
dns.resolve = deny('dns');
dns.promises.lookup = deny('dns');
http.request = http.get = deny('http');
https.request = https.get = deny('https');
globalThis.WebSocket = deny('websocket');
globalThis.fetch = async (url) => {
  if (String(url) !== ${JSON.stringify(KEYS_URL)}) deny('fetch ' + String(url))();
  const mode = process.env.SESS_FIXTURE_KEYS;
  if (mode === 'refused')
    throw new TypeError('fetch failed', { cause: Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' }) });
  if (mode === '504') return new Response('<html>504</html>', { status: 504, headers: { 'content-type': 'text/html' } });
  if (mode === 'html') return new Response('<html>Error</html>', { status: 200, headers: { 'content-type': 'text/html' } });
  if (mode === 'up')
    return new Response(readFileSync(process.env.SESS_FIXTURE_KEYS_FILE), { headers: { 'content-type': 'application/json' } });
  deny('fetch mode ' + mode)();
};
`;

describe('observation 14: the command built from source, as a process', () => {
  let cli: string;
  let preload: string;
  beforeAll(async () => {
    cli = join(dir, 'sess.mjs');
    preload = join(dir, 'fake-keys.mjs');
    await build({
      entryPoints: [fileURLToPath(new URL('../../src/cli/main.ts', import.meta.url))],
      bundle: true,
      platform: 'node',
      format: 'esm',
      target: 'node22',
      outfile: cli,
      logLevel: 'silent',
    });
    await writeFile(preload, PRELOAD);
  }, 30_000);

  function run(
    args: string[],
    mode: string,
  ): Promise<{ code: number | null; stdout: string; stderr: string }> {
    return new Promise((resolve) => {
      execFile(
        process.execPath,
        ['--import', pathToFileURL(preload).href, cli, ...args],
        {
          encoding: 'utf8',
          env: { PATH: process.env.PATH ?? '', SESS_FIXTURE_KEYS: mode, SESS_FIXTURE_KEYS_FILE: keysFile },
        },
        (error, stdout, stderr) =>
          resolve({ code: error ? ((error as { code?: number }).code ?? null) : 0, stdout, stderr }),
      );
    });
  }

  // 14: the command built from source, as a process, exits 4 while the keys fail, then verifies the
  // same file when they return.
  it('exits 4 with no verdict while the keys fail, then verifies the same file and rejects the edit', async () => {
    const before = await digest(original);
    for (const [mode, why] of [
      ['refused', 'unreachable'],
      ['504', 'unreachable'],
      ['html', 'unusable'],
    ] as const) {
      for (const file of [original, attacker]) {
        const r = await run(verify(file), mode);
        expect([r.code, r.stderr], `${mode} ${file}`).toEqual([EXIT.keysUnavailable, '']);
        expect(r.stdout).toBe(
          `${why === 'unusable' ? UNUSABLE : UNREACHABLE}\n  ${'Keys'.padEnd(11)} ${KEYS_URL}\n`,
        );
      }
    }
    expect(await digest(original)).toBe(before);
    const ok = await run(verify(original), 'up');
    expect([ok.code, ok.stderr, ok.stdout.split('\n')[0]]).toEqual([
      EXIT.valid,
      '',
      'Verified: a kept file with 1 answer, each checked.',
    ]);
    const copy = await run(verify(edited), 'up');
    expect([copy.code, copy.stderr]).toEqual([EXIT.invalid, '']);
    expect(copy.stdout).toMatch(/^Unverified\. /);
    expect((await run(verify(attacker), 'up')).code).toBe(EXIT.invalid);
  }, 30_000);
});

describe('observation 14: the SDK’s receipt verification (sess.receipts)', () => {
  // 14: with the key endpoint failing, verifyResponse rejects and never returns a verified answer;
  // once the keys are served again it verifies the same answer.
  it.each([
    ['a gateway 504', () => json('<html>504</html>', 504, 'text/html')],
    ['an HTML error page with 200', () => json('<html>Error</html>', 200, 'text/html')],
    ['malformed JSON', () => json('{"keys": [', 200)],
    ['an empty key set', () => json({ keys: [] })],
  ])('never verifies while the keys fail (%s), then verifies the same answer', async (_label, failing) => {
    // Date and the elapsed-time clock the key cache measures its cooldown with (performance).
    vi.useFakeTimers({ toFake: ['Date', 'performance'] });
    const runtime = createFakeRuntime();
    const sess = new Sess({ apiKey: API_KEY, fetch: runtime.fetch, maxRetries: 0 });
    await sess.sessions.create({ interaction: INTERACTION });
    const eventId = runtime.answer({ amount: 120 });
    const { data } = await sess.sessions.retrieve(FAKE_SESSION_ID);
    if (!('responses' in data)) throw new Error('expected an interactive Session');
    const response = data.responses[0]!;
    let down = true;
    runtime.setHook(({ path }) => (path === RECEIPT_KEYS_PATH && down ? failing() : undefined));
    for (let attempt = 0; attempt < 2; attempt++) {
      const error = await sess.receipts.verifyResponse({ sessionId: FAKE_SESSION_ID, response }).then(
        () => {
          throw new Error('verified without keys');
        },
        (e: unknown) => e,
      );
      // As it is today: the outage is reported as receipt_verification with the code
      // KEY_RESOLUTION_FAILED (the resolver could not supply keys), never as a verified answer.
      expect(error).toBeInstanceOf(SessError);
      expect(error).toMatchObject({ kind: 'receipt_verification', code: 'KEY_RESOLUTION_FAILED' });
    }
    // The second try fell inside the key cache's refresh cooldown: one key request, not two.
    const keyRequests = () => runtime.requests.filter((r) => r.path === RECEIPT_KEYS_PATH).length;
    expect(keyRequests()).toBe(1);
    down = false;
    // The SDK's key cache waits out its documented refresh cooldown after a failed fetch. The
    // cooldown is elapsed time, so the time passes on the clock; a wall-clock step would not end it.
    vi.advanceTimersByTime(11_000);
    const verified = await sess.receipts.verifyResponse({ sessionId: FAKE_SESSION_ID, response });
    expect(verified.claims.event_id).toBe(eventId);
    expect(verified.response).toEqual(response);
    expect(keyRequests()).toBe(2);
  });
});
