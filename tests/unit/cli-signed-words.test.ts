// Every line `sess verify` prints is a signed row of Sess's copy ("sess-sdk 0.7.0:
// `sess verify` and the README"): SV-01 to SV-69, SV-R1 and SV-R2, signed
// 2026-11-29, seven of them in the signer's own wording (SV-27, SV-28, SV-40, SV-50, SV-53, SV-54,
// SV-55); and R19's PDF lines, VR-PDF-01, VR-PDF-04 and VR-PDF-05, signed 2026-11-28 18:41Z. Each
// expectation below is the row's words, copied from the signed text, so a string that drifts from
// its row fails here. `{…}` in a row is filled by the command (a path, a URL, a time, an ID).
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { KEYS_FETCHED, REASON_TEXT, USAGE, WORDS, keysRow, runCli, EXIT } from '../../src/cli/verify.js';
import { SDK_VERSION } from '../../src/internal/version.js';

const ROOT = join(import.meta.dirname, '..', '..');
const read = (path: string) => readFileSync(join(ROOT, path), 'utf8');
const oneLine = (text: string) => text.replace(/\s+/g, ' ').trim();

describe('sess verify prints exactly the signed rows', () => {
  it('the 23 reason lines, SV-38 to SV-60', () => {
    expect(REASON_TEXT).toEqual({
      malformed: 'This file is not a receipt, bundle or kept file this command reads.', // SV-38
      kept_malformed: 'This kept file is not in a form this command reads.', // SV-39
      oversized: 'This bundle is larger than a decision bundle may be.', // SV-40, his wording
      receipt_malformed: 'The receipt cannot be read.', // SV-41
      algorithm: 'The receipt does not use the EdDSA algorithm.', // SV-42
      missing_kid: 'The receipt names no key.', // SV-43
      unknown_kid: 'This receipt names a key that is not among the keys used for this check.', // SV-44
      type: 'The receipt has the wrong type.', // SV-45
      signature: 'The signature does not match the key it names.', // SV-46
      issuer: 'This receipt names another issuer.', // SV-47
      audience: 'This receipt belongs to another workspace.', // SV-48
      expired: 'The receipt had expired at the time it was checked.', // SV-49
      claims: "The receipt's contents are not valid for a receipt.", // SV-50, his wording
      revision: 'The revision envelope is missing or is not the one the receipt signed.', // SV-51
      not_yet_valid: 'The receipt is dated after the time it was checked.', // SV-52
      surface_mismatch: 'The page in this file is not the one the receipt signed.', // SV-53, his wording
      input_mismatch: 'The answer in this file is not the one the receipt signed.', // SV-54, his wording
      // SV-55, his wording
      context_mismatch: 'This receipt does not match the Session, event, revision or action you named.',
      renderer: 'The receipt names a renderer identity that is neither known nor on the signed list.', // SV-56
      header: 'The receipt header has missing or unsupported fields.', // SV-57
      unsupported: 'The receipt format version is not supported.', // SV-58
      rounds: 'The closing receipt does not cover exactly the answers in this file.', // SV-59
      // SV-60
      round_context:
        'An answer in this file names another issuer, workspace or Session than the closing receipt.',
    });
  });

  it('a newer file, the keys, the refusals and the fixed row values', () => {
    expect(WORDS).toEqual({
      // SV-23, SV-24 ({SDK} is the package version)
      NEWER_FILE: `This file is newer than @sess.si/sdk ${SDK_VERSION}. Update @sess.si/sdk to check it.`,
      NEWER_BUNDLE: `This bundle is newer than @sess.si/sdk ${SDK_VERSION}. Update @sess.si/sdk to check it.`,
      // VR-PDF-01 and VR-PDF-04 (R19, 2026-11-28 18:41Z items 1 and 3). They replace SV-16, which
      // the SV rows took from the packet before R19 merged: no code path prints it since R19.
      PDF_UNREADABLE: "this PDF can't be read as a Sess receipt, so it was not checked",
      PDF_TOO_LARGE: 'this PDF is larger than a Sess receipt PDF can be, so it was not read',
      // SV-17, SV-18, SV-19
      REFUSE_QR:
        'this looks like a receipt code from a QR code, and this command does not read receipt codes: check the kept file (.json) instead',
      REFUSE_LONE_ROUND:
        "this is one answer's receipt on its own: check it with its content, in its decision bundle or the kept file that holds it",
      REFUSE_ROUND_FLAGS:
        '--event, --revision and --action check one answer: use them with a decision bundle',
      // SV-25, SV-26 (their `Keys` row follows them)
      KEYS_UNREACHABLE:
        "Sess's published keys couldn't be reached, so this receipt wasn't checked. Try again in a moment.",
      KEYS_UNUSABLE:
        "The keys published at this address aren't a key set this command can use, so this receipt wasn't checked.",
      NOT_CHECKED_ROUND: 'not checked: this file holds no content for it', // SV-64, its second form
      ACTOR: "someone holding the Session's human link (not a verified person)", // SV-31
      AT_SIGNING: '(when Sess says it was signed)', // SV-33
      // SV-67
      NOT_READ:
        "the file's archival records, holder keys and witness evidence (this command checks the receipts)",
    });
  });

  it('the Keys row: SV-27 with --keys and SV-28 without, in his wording', () => {
    expect(keysRow({ kind: 'file', where: 'keys.json' })).toBe(
      'your file keys.json; nothing was fetched from the internet',
    );
    expect(
      keysRow({ kind: 'published', where: 'https://api.sess.si/.well-known/sess-receipt-keys.json' }),
    ).toBe("Sess's published keys at https://api.sess.si/.well-known/sess-receipt-keys.json, fetched once");
  });

  it('the help, SV-01, with SV-R2’s words for what is fetched and VR-PDF-05 as its last line', () => {
    expect(USAGE).toBe(
      [
        'Usage: sess verify <file> [options]',
        '',
        'Checks a Sess receipt on this computer: a decision bundle (one answer and its content), a closing',
        'receipt, or a kept file (.json). Keys inside the file are never trusted.',
        '',
        'Keys:',
        "  --keys <file>       the issuer's public keys (a JWK Set) you obtained yourself; with it,",
        '                      nothing is fetched',
        '  --issuer <url>      the receipt issuer you trust (default https://api.sess.si)',
        // Changed from SV-01's first lines ("Without --keys, the command fetches the issuer's
        // published keys once (<issuer>/.well-known/sess-receipt-keys.json) and sends nothing
        // else."): a later signed item gives the help SV-R2's words, so help and README agree.
        "  Without --keys, it fetches Sess's published receipt keys once, from",
        '  https://api.sess.si/.well-known/sess-receipt-keys.json (or from the --issuer you name), and',
        '  nothing else; the file you check is never sent. With --keys and your own key file, it fetches',
        '  nothing.',
        '',
        'Expected context (optional; only what you pass is checked):',
        '  --audience <id>     the workspace the receipt must belong to',
        '  --workspace <id>    the workspace ID',
        '  --session <id>      the Session ID',
        '  --event <id>        the Event ID (a decision bundle only)',
        '  --revision <n>      the Surface revision (a decision bundle only)',
        '  --action <id>       the action ID (a decision bundle only)',
        '',
        'Renderer identity (optional):',
        "  --renderers <file>  the issuer's signed renderer list you obtained yourself",
        '                      (<issuer>/.well-known/sess-renderer-identities.json); also checks that each',
        "                      answer's renderer identity is one this release knows or one on that list",
        '',
        'Other:',
        '  --now <time>        check at this RFC 3339 time; without it, each answer is checked at the',
        "                      time Sess says it signed it, and a receipt dated after this computer's",
        '                      time is refused',
        '  --json              print the full result as JSON',
        '  -h, --help          show this help',
        '',
        'Exit status: 0 verified, 1 unverified, 2 usage or file error, 3 newer than this version checks,',
        '4 the published keys could not be fetched, 5 not everything in the file could be checked.',
        '',
        // VR-PDF-05 (R19, 2026-11-28 18:41Z item 4), the help's last line. It replaces SV-01's
        // "It does not read PDFs or receipt codes from a QR code: check the kept file (.json)
        // instead.", which the SV rows took from the packet before R19 let the command read PDFs.
        'It checks a receipt PDF from Sess. It does not read QR codes.',
        '',
      ].join('\n'),
    );
  });

  it('the help and the README say the same thing about what is fetched (SV-01 and SV-R2, item 3)', () => {
    const readme = oneLine(read('README.md').replace(/`/g, ''));
    // SV-R2 as signed, without the README's code marks.
    const signed =
      "Without --keys, it fetches Sess's published receipt keys once, from https://api.sess.si/.well-known/sess-receipt-keys.json (or from the --issuer you name), and nothing else; the file you check is never sent. With --keys and your own key file, it fetches nothing.";
    expect(KEYS_FETCHED).toBe(signed);
    expect(readme).toContain(signed);
    expect(oneLine(USAGE)).toContain(KEYS_FETCHED);
  });

  it('the README’s first paragraph under "Check a receipt" is SV-R1, its first sentence as re-signed', () => {
    // The first sentence is as signed on 2026-12-03 (after the lines of 30 Nov), naming the PDF
    // first; the second is SV-R1's, unchanged.
    expect(oneLine(read('README.md'))).toContain(
      'The `sess` command in this package checks a receipt on your own computer: a Sess receipt PDF, a kept file (`.json`), a decision bundle (one answer and its content) or a closing receipt. Keys inside the file are never trusted.',
    );
  });

  // Changed expectation (0.9.0): R21-I2, signed 2026-11-30 19:42Z item 3, follows CD-08 in the
  // description with the next release (was CD-08 alone after the first sentence).
  // Changed expectation (0.12.2): it opens with the shared line approved 2026-12-27, which says that
  // an agent answers as well as asks (was "Ask a person from your server and continue with their
  // verified answer."). The sentences after it are unchanged. The shared line is the one approved
  // 2026-12-30.
  it('the package description is the shared line, then CD-08, then R21-I2', () => {
    expect(JSON.parse(read('package.json')).description).toBe(
      'Ask people or AI agents by link. Get structured answers and signed receipts. Any agent can check a Sess receipt with no account and no key, on Verify or through the public check routes. It can also be checked without Sess, on your own computer, with `npx @sess.si/sdk verify`. Sess API client with receipt and webhook verification.',
    );
  });
});

describe('the usage errors print their signed rows (SV-02 to SV-12)', () => {
  let dir: string;
  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), 'sess-cli-words-'));
    await writeFile(join(dir, 'file.json'), '{}');
  });
  afterAll(async () => {
    if (dir) await rm(dir, { recursive: true, force: true });
  });

  async function usage(args: string[]): Promise<string> {
    let stdout = '';
    let stderr = '';
    const code = await runCli(args, {
      stdout: (t) => (stdout += t),
      stderr: (t) => (stderr += t),
      fetch: async () => {
        throw new Error('no network in this test');
      },
    });
    expect([code, stdout]).toEqual([EXIT.usage, '']);
    // SV-02: `sess: {message}`, then the help pointer, on standard error.
    const [line, pointer, rest] = stderr.split('\n');
    expect([pointer, rest]).toEqual(['Run "sess --help" for usage.', '']);
    expect(line!.startsWith('sess: ')).toBe(true);
    return line!.slice('sess: '.length);
  }

  it('each message is its row', async () => {
    const file = join(dir, 'file.json');
    expect(await usage(['verify', file, '--bogus'])).toBe('unknown option or missing option value'); // SV-03
    expect(await usage(['verify', file, '--session', 'a', '--session', 'b'])).toBe(
      '--session is given more than once', // SV-04
    );
    expect(await usage(['check', file])).toBe(
      'the commands are: verify <file> and answer <link>', // SV-05
    );
    expect(await usage(['verify'])).toBe('give exactly one file'); // SV-06
    expect(await usage(['verify', file, '--session='])).toBe('--session needs a value'); // SV-07
    expect(await usage(['verify', file, '--issuer', 'http://x.test'])).toBe(
      '--issuer must be an https origin (for example https://api.sess.si) to fetch its published keys; or give --keys', // SV-08
    );
    expect(await usage(['verify', file, '--keys', file, '--revision', '0'])).toBe(
      '--revision must be a positive integer', // SV-09
    );
    expect(await usage(['verify', file, '--keys', file, '--now', 'today'])).toBe(
      '--now must be an RFC 3339 time, for example 2026-10-09T12:05:00Z', // SV-10
    );
    const absent = join(dir, 'absent.json');
    expect(await usage(['verify', absent, '--keys', file])).toBe(`cannot read the file: ${absent}`); // SV-11
    expect(await usage(['verify', dir, '--keys', file])).toBe(`the file is not a file: ${dir}`); // SV-12
  });
});
