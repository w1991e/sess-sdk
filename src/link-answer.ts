// Sess Decision 0022 §4 A3 (car d): `answer`, the optional function that does a link's three
// requests in one call. It reads the link as JSON, makes the answer's grant and stores its secret
// in a file only its owner can read before anything is sent, posts the answer, fetches the signed
// file with native Keep, checks that it is this answer's, saves it, and returns only once it is
// saved. `readLink`, `answerLink` and `keepLink` stay usable on their own; the raw three requests
// stay the contract.
//
// Three facts are held apart and never stand in for each other:
//   acknowledged  Sess's 200 for this exact answer; written beside the grant as soon as it is
//                 received, so a later call only fetches the file and sends no further answer.
//   verified      the file's signatures check against the issuer's published keys, and a round in
//                 it is this answer: its question, revision, action and recorded values.
//   saved         the whole file is on disk at `out`, which never replaces another file.
// Without an acknowledgment only a verified file that Keep returned for this answer's secret shows
// that the answer was accepted: never a file found on disk, however good. A later refusal, a failed
// download or a file that does not verify does not show that it was not; only a 422
// VALIDATION_FAILED or a 400 ACTION_NOT_FOUND does (see `neverAccepted`).
//
// A grant file means "this answer may have been sent". One made in a call is removed when that
// call's send was definitely refused or never left; an earlier call's only after one of those two.
//
// The link is never stored: a grant file holds the SHA-256 of its origin and path, to refuse a
// grant used on another link. Nothing here prints or logs the link or the secret.
import { createHash, randomBytes } from 'node:crypto';
import { link as hardLink, lstat, mkdir, open, rename, rm, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { RECEIPT_KEYS_PATH, fetchPublishedKeys } from './cli/keys.js';
import { MAX_KEPT_FILE_BYTES, isKeptFile, readKeptFile } from './cli/kept.js';
import { SessError } from './errors.js';
import { isLoopback } from './internal/decode.js';
import { serializeBody } from './internal/json.js';
import { verifyDecisionBundle } from './receipts/bundle.js';
import { verifyClosingReceipt } from './receipts/closing.js';
import { canonicalJson, isRecord, jsonDigest } from './receipts/json.js';
import type { ReceiptKeySet } from './receipts/verify.js';
import { LINK_ANSWER_UNKNOWN } from './transport.js';
import {
  answerLink,
  isStartCard,
  keepLink,
  linkGrant,
  newLinkGrant,
  parseLink,
  readLink,
  type LinkAnswerAcknowledgment,
  type LinkGrant,
  type LinkOptions,
  type LinkRun,
} from './links.js';

export interface AnswerInput {
  /** The `surface_revision` of the read the decision was made on. */
  surface_revision: number;
  /** One of the question's `interaction.actions[].id`. */
  action_id: string;
  /** The typed answer, matching the read's `response_schema`. */
  data: Record<string, unknown>;
}

export interface AnswerOptions extends LinkOptions {
  /**
   * The grant file: the answer's secret, made on the first call (owner-only permissions) and
   * reused on every later call for the same answer. Default
   * `<dir>/grants/<link digest>-r<revision>.json`.
   */
  grantFile?: string;
  /**
   * Where the signed file is saved. Default `<dir>/kept/<link digest>-r<revision>.json`. A file
   * already there is never replaced: another file refuses the call before anything is sent, and
   * the file an earlier call saved for this answer is left as it is. A later call for the same answer may name
   * another path.
   */
  out?: string;
  /** The directory of the defaults, `~/.sess` unless given. */
  dir?: string;
  /**
   * The receipt issuer whose published keys check the signed file: an HTTPS origin. Default: the
   * link's own origin, or the `api.` host beside it (for a `sess.si` link, `https://api.sess.si`),
   * whichever the file names. A file of any other issuer is refused.
   * For a link on another host than Sess's, the check shows only that host's word.
   */
  receiptIssuer?: string;
}

export interface AnswerResult {
  /** The acknowledgment, or null when only the signed file shows that the answer was accepted. */
  acknowledgment: LinkAnswerAcknowledgment | null;
  /**
   * The path of the saved signed file (a kept file), as Sess returned it for this answer's secret
   * and checked: its signatures, question, revision, action and answer. For a link on another host
   * than Sess's, the check shows only that host's word. The file itself names no link and no
   * secret: on its own it cannot be told from the file of another link that asked the very same
   * question, at the same revision, and got the very same answer.
   */
  file: string;
  /** The path of the grant file. Keep it: its secret fetches the signed file again. */
  grantFile: string;
  /**
   * Only for a public link (an Ask's link or an inbox's address), where the answer started your own
   * exchange: that exchange's private link, when this call sent or resent the answer. Read, wait and
   * answer later questions there, never at the public link. It is a secret: keep it as privately as
   * the grant file. The grant file does not hold it; another call with the same answer gets it again
   * by an exact resend, never a second start. Sess answers that resend with the same private link
   * until the exchange is revoked or purged.
   */
  link?: string;
  /**
   * Only for a public link, when the answer is known accepted (its file is saved and checked) but
   * this call could not get the exchange's private link again: `reason` `unreachable` (Sess could
   * not be reached, or did not answer clearly: call again with the same answer), or `refused` (Sess
   * refused the exact resend, as it does once the exchange is revoked or purged; `code` and
   * `status` are what it answered). The answer stays accepted and its file saved either way.
   */
  linkNotRecovered?: { reason: 'refused' | 'unreachable'; code?: string; status?: number };
}

const GRANT_TYPE = 'sess.link-grant';
const MAX_GRANT_FILE_BYTES = 512 * 1024;
const DIGEST = /^sha256:[0-9a-f]{64}$/;

/** A refusal before anything is sent. Each code is written `code: '…'`, where the adapter finds it. */
const configuration = (message: string, detail: { code: string }) =>
  new SessError('configuration', message, { ...detail, outcome: 'not_sent' });

// ------------------------------------------------------------------------------------------------
// Files
// ------------------------------------------------------------------------------------------------

const errno = (e: unknown) => (e as NodeJS.ErrnoException | null)?.code ?? '';

/** Makes a directory entry durable, where the system can sync a directory at all. */
async function syncDirectory(path: string): Promise<void> {
  try {
    const handle = await open(path, 'r');
    try {
      await handle.sync();
    } finally {
      await handle.close();
    }
  } catch (e) {
    if (process.platform !== 'win32' && !['EINVAL', 'ENOTSUP', 'EOPNOTSUPP'].includes(errno(e))) throw e;
  }
}

/** The file's directory, made owner-only where it is missing, each new entry synced. */
async function makeDirectory(path: string): Promise<string> {
  const dir = dirname(resolve(path));
  const first = await mkdir(dir, { recursive: true, mode: 0o700 });
  if (first !== undefined)
    for (let made = dir; ; made = dirname(made)) {
      await syncDirectory(dirname(made));
      if (made === resolve(first) || made === dirname(made)) break;
    }
  return dir;
}

/**
 * Writes a synced owner-only file where there is none; EEXIST, with nothing touched, where there is
 * one. Nothing is left of a file whose write or sync fails.
 */
async function writeNew(path: string, text: string): Promise<void> {
  const handle = await open(path, 'wx', 0o600);
  try {
    try {
      await handle.writeFile(text, 'utf8');
      await handle.sync();
    } finally {
      await handle.close();
    }
  } catch (e) {
    await rm(path, { force: true }).catch(() => undefined);
    throw e;
  }
}

/** A temporary file with this text, in `dir`. */
async function writeTemporary(dir: string, text: string): Promise<string> {
  const temp = join(dir, `.sess-${randomBytes(8).toString('hex')}.partial`);
  await writeNew(temp, text);
  return temp;
}

/**
 * Creates a file whole or not at all, and only where there is none: true once it is durable, false
 * when something is already at the path (then nothing there is touched). Where the filesystem has no
 * hard links, a power cut during the write can leave part of it.
 */
async function createFile(path: string, text: string): Promise<boolean> {
  const dir = await makeDirectory(path);
  const temp = await writeTemporary(dir, text);
  try {
    try {
      await hardLink(temp, path);
    } catch (e) {
      if (errno(e) === 'EEXIST') return false;
      // A filesystem with no hard links: an exclusive write of its own.
      if (!['EPERM', 'ENOTSUP', 'EOPNOTSUPP', 'ENOSYS'].includes(errno(e))) throw e;
      try {
        await writeNew(path, text);
      } catch (copy) {
        if (errno(copy) === 'EEXIST') return false;
        throw copy;
      }
    }
    try {
      await syncDirectory(dir);
    } catch (e) {
      await rm(path, { force: true }).catch(() => undefined);
      throw e;
    }
    return true;
  } finally {
    await rm(temp, { force: true }).catch(() => undefined);
  }
}

/** The bytes at a path: undefined when nothing is there, null when it is no file to read whole. */
async function bytesAt(path: string, max: number): Promise<Buffer | null | undefined> {
  try {
    await lstat(path);
  } catch (e) {
    if (errno(e) === 'ENOENT' || errno(e) === 'ENOTDIR') return undefined;
    throw e;
  }
  try {
    // Asked before opening: opening a pipe would wait for its writer.
    if (!(await stat(path)).isFile()) return null;
    const handle = await open(path, 'r');
    try {
      const info = await handle.stat();
      return info.isFile() && info.size <= max ? await handle.readFile() : null;
    } finally {
      await handle.close();
    }
  } catch {
    return null;
  }
}

// ------------------------------------------------------------------------------------------------
// The grant file
// ------------------------------------------------------------------------------------------------

/** How the acceptance is known, once it is: Sess's acknowledgment, or only its verified file. */
type AcceptedBy = 'acknowledgment' | 'file';

interface StoredGrant {
  grant: LinkGrant;
  /** The digest of the question that was read: what the signed receipt commits to. */
  question: string;
  /** True when the file existed before this call: an earlier call may have sent this answer. */
  existed: boolean;
  accepted: AcceptedBy | undefined;
  /**
   * The files Keep returned for this secret that verified as this answer's: the digest of the round
   * receipt they all carry, and of each one's bytes. Only these make a file on disk this answer's
   * own: a file that merely verifies may be another link's, with the same question and answer.
   */
  receipt: string | undefined;
  files: readonly string[];
}

/** A file Keep returned for this answer's secret, verified as its own. */
interface SignedFile {
  text: string;
  /** The digest of its round receipt for this answer. */
  receipt: string;
}

/** Everything one call of `answer` works on, copied from its caller. */
interface Run {
  /** The link, as its origin and path. */
  link: string;
  digest: string;
  input: AnswerInput;
  grantFile: string;
  out: string;
  options: LinkOptions;
  /** The receipt issuers trusted for this link. */
  issuers: readonly string[];
  /** The published keys already fetched in this call, by issuer. */
  keys: Map<string, ReceiptKeySet>;
  /** A public link: the answer is the start of a private exchange, where Keep is asked. */
  public?: boolean;
  /** The private link of the exchange this answer started (public links only); never stored. */
  started?: string;
  /** A connected agent's address: this grant's answer is its start (`startLink`), never `answer`'s. */
  connected?: boolean;
}

const sha256 = (bytes: string | Buffer) => `sha256:${createHash('sha256').update(bytes).digest('hex')}`;

function grantText(run: Run, stored: StoredGrant): string {
  return `${JSON.stringify({
    type: GRANT_TYPE,
    version: 1,
    link_sha256: run.digest,
    question_sha256: stored.question,
    secret: stored.grant.secret,
    answer: run.input,
    ...(run.public === true ? { public_link: true } : {}),
    ...(run.connected === true ? { connected_start: true } : {}),
    ...(stored.accepted !== undefined
      ? {
          accepted: {
            by: stored.accepted,
            ...(stored.receipt !== undefined
              ? { receipt_sha256: stored.receipt, files_sha256: stored.files }
              : {}),
          },
        }
      : {}),
  })}\n`;
}

/**
 * The stored grant of this answer, when the file exists: it must hold this same answer for this
 * same link. Undefined when there is no file yet.
 */
async function loadGrant(run: Run): Promise<StoredGrant | undefined> {
  const invalid = () =>
    configuration('The grant file is not a Sess grant file.', { code: 'INVALID_GRANT_FILE' });
  let bytes: Buffer | null | undefined;
  try {
    bytes = await bytesAt(run.grantFile, MAX_GRANT_FILE_BYTES);
  } catch {
    throw configuration('The grant file cannot be read.', { code: 'INVALID_GRANT_FILE' });
  }
  if (bytes === undefined) return undefined;
  if (bytes === null) throw invalid();
  let stored: unknown;
  let grant: LinkGrant;
  try {
    stored = JSON.parse(bytes.toString('utf8'));
    if (!isRecord(stored)) throw invalid();
    grant = linkGrant(stored.secret as string);
  } catch {
    throw invalid();
  }
  const accepted = isRecord(stored.accepted) ? stored.accepted : undefined;
  const { by, receipt_sha256: receipt, files_sha256: files = [] } = accepted ?? {};
  const question = stored.question_sha256;
  const digest = (v: unknown): v is string => typeof v === 'string' && DIGEST.test(v);
  if (
    stored.type !== GRANT_TYPE ||
    stored.version !== 1 ||
    typeof stored.link_sha256 !== 'string' ||
    !digest(question) ||
    !(by === 'acknowledgment' || by === 'file' || (by === undefined && stored.accepted === undefined)) ||
    !(receipt === undefined || digest(receipt)) ||
    !Array.isArray(files) ||
    !files.every(digest) ||
    !(stored.public_link === undefined || stored.public_link === true) ||
    !(
      stored.connected_start === undefined ||
      (stored.connected_start === true && stored.public_link === true)
    )
  )
    throw invalid();
  // A public link's grant: its file is kept in the exchange the answer started.
  if (stored.public_link === true) run.public = true;
  // A connected agent's start: `startLink`'s alone.
  if (stored.connected_start === true) run.connected = true;
  let same = false;
  try {
    same = stored.link_sha256 === run.digest && canonicalJson(stored.answer) === canonicalJson(run.input);
  } catch {
    same = false;
  }
  if (!same)
    throw configuration('This grant file belongs to another answer or link. This call sent nothing.', {
      code: 'GRANT_MISMATCH',
    });
  return { grant, question, existed: true, accepted: by, receipt, files };
}

/**
 * A new grant for this answer, whole, owner-only and durable before any send. Where another call
 * made the grant first, that one is loaded: it may have sent this answer already.
 */
async function createGrant(run: Run, question: string): Promise<StoredGrant> {
  const stored: StoredGrant = {
    grant: newLinkGrant(),
    question,
    existed: false,
    accepted: undefined,
    receipt: undefined,
    files: [],
  };
  // Again only when the other call's grant is gone by the time it is read.
  for (let tries = 0; tries < 3; tries++) {
    try {
      if (await createFile(run.grantFile, grantText(run, stored))) return stored;
    } catch {
      break; // nothing is left of it
    }
    const other = await loadGrant(run);
    if (other !== undefined) return other;
  }
  throw configuration('The grant file cannot be written. Nothing was sent.', {
    code: 'INVALID_GRANT_FILE',
  });
}

/**
 * Writes beside the grant that the answer was accepted and, with `file`, that this file is its own:
 * whole or not at all, keeping what another call for the same answer has recorded. False when it
 * could not be written; the fact holds for this call either way.
 */
async function recordAccepted(
  run: Run,
  stored: StoredGrant,
  by: AcceptedBy,
  file?: SignedFile,
): Promise<boolean> {
  stored.accepted ??= by;
  let temp: string | undefined;
  try {
    const now = await loadGrant(run);
    if (now !== undefined && now.grant.secret !== stored.grant.secret) return false;
    if (now?.accepted === 'acknowledgment') stored.accepted = now.accepted;
    stored.receipt = file?.receipt ?? stored.receipt ?? now?.receipt;
    // Bounded, so that the grant file stays within the size it is read back at.
    stored.files = [
      ...new Set([...(now?.files ?? []), ...stored.files, ...(file ? [sha256(file.text)] : [])]),
    ].slice(-1000);
    const dir = await makeDirectory(run.grantFile);
    temp = await writeTemporary(dir, grantText(run, stored));
    await rename(temp, run.grantFile);
    await syncDirectory(dir);
    return true;
  } catch {
    if (temp !== undefined) await rm(temp, { force: true }).catch(() => undefined);
    return false;
  }
}

/**
 * Puts the grant back where it is gone: another call for the same answer, refused, removes the one
 * it made. An outcome is only reported unknown with its secret on disk, as far as this can do it.
 * The gap: if the other call removes the grant and this process is killed before it reports, the
 * secret is gone. An answer Sess accepted then reads as not answered on the next run, and its signed
 * file cannot be fetched; Sess still takes one answer a revision, never two.
 */
async function keepGrant(run: Run, stored: StoredGrant): Promise<void> {
  await createFile(run.grantFile, grantText(run, stored)).catch(() => false);
}

/**
 * Removes the grant of a definitely refused or unsent answer, while the file still holds its secret
 * and no acceptance.
 */
async function removeGrant(run: Run, stored: StoredGrant): Promise<void> {
  try {
    const now = await loadGrant(run);
    if (now?.grant.secret !== stored.grant.secret || now.accepted !== undefined) return;
    await rm(run.grantFile);
    await syncDirectory(dirname(resolve(run.grantFile)));
  } catch {
    /* a grant that stays only ever means "may have been sent" */
  }
}

// ------------------------------------------------------------------------------------------------
// The signed file: verified, and this answer's
// ------------------------------------------------------------------------------------------------

/**
 * The values Sess records for this `data` on the question the receipt signs (Sess decodeFields and
 * decodeItems): an unticked box is false; blank text, an empty choice and an omitted field are
 * absent; line breaks are LF; choices are in the question's order; an items list has its rows in
 * order and its stated quantities where none was sent. Undefined when `data` cannot be read so.
 */
function recordedData(
  surface: Record<string, unknown>,
  data: Record<string, unknown>,
): Record<string, unknown> | undefined {
  const source = surface.source;
  if (!isRecord(source) || !Array.isArray(source.components)) return undefined;
  const out: Record<string, unknown> = {};
  const names = new Set<string>();
  for (const c of source.components as unknown[]) {
    if (!isRecord(c) || typeof c.name !== 'string') continue;
    names.add(c.name);
    const value = Object.hasOwn(data, c.name) ? data[c.name] : undefined;
    const schema = isRecord(c.schema) ? c.schema : {};
    let recorded: unknown = value;
    if (c.type === 'items') {
      const sent = value ?? {};
      if (!isRecord(sent)) return undefined;
      const items: Record<string, unknown> = {};
      if (c.select !== undefined) {
        const selected = sent.selected ?? [];
        if (!Array.isArray(selected)) return undefined;
        items.selected = [...(selected as number[])].sort((a, b) => a - b);
      }
      if (c.editable !== undefined) {
        const rows: unknown[] = Array.isArray(c.rows) ? c.rows : [];
        items.quantities =
          sent.quantities ??
          rows.map((row) => (isRecord(row) && isRecord(row.quantity) ? row.quantity.value : null));
      }
      recorded = items;
    } else if (schema.type === 'boolean') recorded = value ?? false;
    else if (schema.type === 'array') {
      const chosen = value ?? [];
      if (!Array.isArray(chosen)) return undefined;
      const order: unknown[] =
        isRecord(schema.items) && Array.isArray(schema.items.enum) ? schema.items.enum : [];
      recorded = [...(chosen as unknown[])].sort((a, b) => order.indexOf(a) - order.indexOf(b));
    } else if (typeof value === 'string') {
      if (Array.isArray(schema.enum)) recorded = value === '' ? undefined : value;
      else recorded = value.trim() === '' ? undefined : value.replace(/\r\n?/g, '\n');
    }
    if (recorded !== undefined) out[c.name] = recorded;
  }
  return Object.keys(data).every((name) => names.has(name)) ? out : undefined;
}

/**
 * The time a receipt is judged at, as `sess verify` judges it: its own signing time (which the
 * signature covers), never later than this computer's clock.
 */
function judgedAt(receipt: string): Date {
  let iat: unknown;
  try {
    const payload = Buffer.from(receipt.split('.')[1] ?? '', 'base64url').toString('utf8');
    iat = (JSON.parse(payload) as { iat?: unknown } | null)?.iat;
  } catch {
    /* the verifier refuses it on its own terms */
  }
  return new Date(Math.min(Number.isSafeInteger(iat) ? (iat as number) * 1000 : 0, Date.now()));
}

async function publishedKeys(run: Run, issuer: string): Promise<ReceiptKeySet | undefined> {
  const known = run.keys.get(issuer);
  if (known !== undefined) return known;
  const { signal } = run.options;
  const fetchKeys = run.options.fetch ?? globalThis.fetch;
  const published = await fetchPublishedKeys(`${issuer}${RECEIPT_KEYS_PATH}`, (url, init) =>
    fetchKeys(
      url,
      signal && init.signal ? { ...init, signal: AbortSignal.any([signal, init.signal]) } : init,
    ),
  );
  if (published.ok) run.keys.set(issuer, published.keys);
  return published.ok ? published.keys : undefined;
}

/** A check's result: the digest of the round receipt that is this answer's, or why there is none. */
type Checked = { receipt: string; why?: undefined } | { receipt?: undefined; why: string };

/**
 * Whether this text is a signed file that fits this answer: it reads as a kept file, every round
 * that holds its content and the closing receipt verify against the trusted issuer's published
 * keys, and one of those rounds is the question that was read, at this revision, with this action
 * and the values Sess records for this data.
 *
 * That alone never makes a file this answer's own. A kept file carries no link, no
 * `client_event_id` and no grant: a validly signed file of another link that asked the very same
 * question at the same revision and got the very same answer fits too. What binds it is where it
 * came from: Sess serves Keep only the rounds whose secret is sent. So only a file Keep returned in
 * this call, or one recorded beside the grant when it was, counts.
 *
 * `why` is the verifier's own code, or: `keys_unavailable`, `content_unavailable` (the file holds
 * this revision's round without its content), `other_answer`, `closing_receipt`, `newer`.
 */
async function check(run: Run, stored: StoredGrant, text: string): Promise<Checked> {
  let file: unknown;
  try {
    file = JSON.parse(text);
  } catch {
    return { why: 'malformed' };
  }
  if (!isKeptFile(file)) return { why: 'malformed' };
  const read = readKeptFile(file);
  if (!read.ok) return { why: read.reason };
  const { issuer, workspace_id: workspaceId, session_id: sessionId } = file;
  if (typeof issuer !== 'string' || !run.issuers.includes(issuer)) return { why: 'issuer' };
  if (typeof workspaceId !== 'string' || !workspaceId || typeof sessionId !== 'string' || !sessionId)
    return { why: 'malformed' };
  const keys = await publishedKeys(run, issuer);
  if (keys === undefined) return { why: 'keys_unavailable' };
  let found: string | undefined;
  let withheld = false;
  for (const [i, round] of read.rounds.entries()) {
    const outer = (file.rounds as Record<string, unknown>[])[i]!;
    if (round.bundle === null) {
      withheld ||= outer.revision === run.input.surface_revision;
      continue;
    }
    if (typeof outer.event_id !== 'string' || !outer.event_id) return { why: 'malformed' };
    const result = await verifyDecisionBundle(round.bundle, {
      issuer,
      trustedKeys: keys,
      expectedContext: { audience: workspaceId, workspaceId, sessionId, eventId: outer.event_id },
      now: judgedAt(round.receipt),
    });
    if (!result.valid || result.receipt === null)
      return { why: result.reason === 'unsupported_version' ? 'newer' : (result.reason ?? 'malformed') };
    // The verifier matched the bundle's surface and input to the receipt's signed digests.
    const { receipt } = result;
    const { surface, input } = (
      round.bundle as { content: Record<'surface' | 'input', Record<string, unknown>> }
    ).content;
    const recorded = recordedData(surface, run.input.data);
    if (
      outer.revision === receipt.surface.revision &&
      receipt.surface.revision === run.input.surface_revision &&
      receipt.surface.hash === stored.question &&
      receipt.action.id === run.input.action_id &&
      recorded !== undefined &&
      canonicalJson(recorded) === canonicalJson(input)
    )
      found ??= sha256(round.receipt);
  }
  if (typeof read.closing === 'string')
    try {
      await verifyClosingReceipt({
        receipt: read.closing,
        issuer,
        audience: workspaceId,
        keys,
        expected: { sessionId },
        rounds: read.rounds.map((r) => r.receipt),
      });
    } catch (e) {
      return { why: e instanceof SessError && e.kind === 'receipt_newer' ? 'newer' : 'closing_receipt' };
    }
  if (found !== undefined) return { receipt: found };
  return { why: withheld ? 'content_unavailable' : 'other_answer' };
}

/**
 * Where Keep is asked: the link itself, or for a public link the private link of the exchange the
 * answer started, learnt from its acknowledgment or, in a later call, by an exact resend of the
 * same answer with the same grant (it returns the same private link and never starts a second
 * exchange). A resend that fails throws: nothing is known.
 */
async function keepAt(run: Run, stored: StoredGrant): Promise<string> {
  if (run.public !== true) return run.link;
  if (run.started === undefined) {
    const { data } = await answerLink(run.link, { ...run.input, grant: stored.grant }, run.options);
    if (data.link === undefined) throw new SessError('protocol', 'Sess did not return the exchange.', {});
    run.started = data.link;
  }
  return run.started;
}

/** Why the exact resend did not give a public link's exchange back (see `linkNotRecovered`). */
function notRecovered(e: unknown): NonNullable<AnswerResult['linkNotRecovered']> {
  // Sess answered the resend with a 4xx of its own (a write's refusal comes as `unknown_outcome`
  // with Sess's status and code): refused. No answer, a 5xx, 408, 429 or a reply that cannot be
  // read: unreachable for now.
  if (
    !(e instanceof SessError) ||
    (e.kind !== 'api' && e.kind !== 'unknown_outcome') ||
    e.status === undefined ||
    e.status < 400 ||
    e.status >= 500 ||
    e.status === 408 ||
    e.status === 429
  )
    return { reason: 'unreachable' };
  return { reason: 'refused', ...(e.code !== undefined ? { code: e.code } : {}), status: e.status };
}

/**
 * This answer's file from Keep, or why what Keep returned is not known to be it. The same bytes as
 * a file recorded before need no second check, and no keys. A Keep that fails throws.
 */
async function fetchFile(run: Run, stored: StoredGrant): Promise<SignedFile | { why: string }> {
  const { text } = (await keepLink(await keepAt(run, stored), stored.grant, run.options)).data;
  if (stored.receipt !== undefined && stored.files.includes(sha256(text)))
    return { text, receipt: stored.receipt };
  const checked = await check(run, stored, text);
  return checked.why === undefined ? { text, receipt: checked.receipt } : { why: checked.why };
}

// ------------------------------------------------------------------------------------------------
// Errors that hold the three facts apart
// ------------------------------------------------------------------------------------------------

/** Accepted; the file could not be fetched. */
function notSaved(cause: unknown): SessError {
  return new SessError(
    cause instanceof SessError && cause.kind !== 'configuration' ? cause.kind : 'transport',
    'The answer was accepted; its signed file is not saved yet. Call answer again with the same answer to save it.',
    {
      code: 'FILE_NOT_SAVED',
      ...(cause instanceof SessError ? { status: cause.status, reason: cause.reason } : {}),
    },
  );
}

/** Accepted; the file cannot be put at `out`. */
function notWritten(reason: 'out_exists' | 'save_failed'): SessError {
  return new SessError(
    'transport',
    'The answer was accepted; its signed file could not be written to out. Call answer again with the same answer and another out.',
    { code: 'FILE_NOT_SAVED', reason },
  );
}

/** Accepted; what Sess returned now is not known to be its file. An earlier copy may be saved. */
function notVerified(reason: string): SessError {
  return new SessError(
    reason === 'newer' ? 'receipt_newer' : 'receipt_verification',
    'The answer was accepted; the file Sess returned could not be checked, so that copy is not saved. Call answer again with the same answer to try again.',
    { code: 'FILE_NOT_VERIFIED', reason },
  );
}

/** Not acknowledged and not shown by a file: never success, and never a refusal. */
function unknownOutcome(cause: unknown, reason?: string): SessError {
  const e = cause instanceof SessError ? cause : undefined;
  return new SessError('unknown_outcome', LINK_ANSWER_UNKNOWN, {
    code: e?.code,
    status: e?.status,
    field: e?.field,
    reason: reason ?? e?.reason,
    requestId: e?.requestId,
    retryAfterMs: e?.retryAfterMs,
    operation: 'links.answer',
    attempts: e?.attempts,
    outcome: 'unknown',
  });
}

const outExists = () =>
  configuration('Something is already where the signed file would be saved. Give another path as out.', {
    code: 'OUT_EXISTS',
  });
const outUnusable = () =>
  configuration('The signed file cannot be saved at that path. Give another path as out.', {
    code: 'INVALID_OUT',
  });

// ------------------------------------------------------------------------------------------------
// answer
// ------------------------------------------------------------------------------------------------

/** What is at `out` now; a path that cannot be looked at is refused. */
async function atOut(run: Run): Promise<Buffer | null | undefined> {
  if (/[\\/]$/.test(run.out) || resolve(run.out) === resolve(run.grantFile)) throw outUnusable();
  try {
    return await bytesAt(run.out, MAX_KEPT_FILE_BYTES);
  } catch {
    throw outUnusable();
  }
}

/** Shows that a file can be made beside `out`, before the answer that cannot be taken back. */
async function checkWritable(run: Run): Promise<void> {
  try {
    await rm(await writeTemporary(await makeDirectory(run.out), ''));
  } catch {
    throw outUnusable();
  }
}

/**
 * Records the file Keep returned as this answer's own, then saves it where nothing is. A file that
 * appeared there meanwhile is this answer's when it is the same bytes, or verifies and carries the
 * very same round receipt (another call saved its own copy); any other file is left as it is. A
 * file that cannot be recorded is not saved: a later call could not tell that it is this answer's.
 */
async function save(run: Run, stored: StoredGrant, file: SignedFile): Promise<void> {
  if (!(await recordAccepted(run, stored, 'file', file))) throw notSaved(undefined);
  let there: Buffer | null | undefined;
  try {
    if (await createFile(run.out, file.text)) return;
    there = await bytesAt(run.out, MAX_KEPT_FILE_BYTES);
  } catch {
    throw notWritten('save_failed');
  }
  if (there?.equals(Buffer.from(file.text, 'utf8'))) return;
  const text = there?.toString('utf8') ?? '';
  if ((await check(run, stored, text)).receipt !== file.receipt) throw notWritten('out_exists');
  await recordAccepted(run, stored, 'file', { text, receipt: file.receipt });
}

/**
 * Whether Sess refused the answer in a way that proves this grant has no accepted answer and never
 * will, whatever was sent before: 422 VALIDATION_FAILED and 400 ACTION_NOT_FOUND. On a link's JSON
 * answer both come only from one decision (Sess packages/core/src/interactive.ts decideSubmission,
 * 1527 and 1533-1540), which first looks for an accepted answer with this `client_event_id`
 * (1508-1512: it is replayed or 409 IDEMPOTENCY_CONFLICT), read under the Session's row lock
 * (packages/db/src/index.ts submitHumanAction, 2412 and 2422-2429) from append-only Events. The
 * same request on the same immutable revision is refused again, so one still on its way cannot be
 * accepted either. 400 INVALID_SCHEMA is not one: it is also answered before that lookup
 * (apps/api/src/link-answer.ts 423-426 and 442-446).
 */
const neverAccepted = (e: unknown): e is SessError =>
  e instanceof SessError &&
  ((e.status === 422 && e.code === 'VALIDATION_FAILED') ||
    (e.status === 400 && e.code === 'ACTION_NOT_FOUND'));

/** That refusal, also where an earlier attempt was lost and the send itself was left uncertain. */
const refused = (e: SessError) =>
  new SessError('api', 'The Sess API returned an error. See the status and code fields.', {
    code: e.code,
    status: e.status,
    field: e.field,
    reason: e.reason,
    requestId: e.requestId,
    operation: 'links.answer',
    attempts: e.attempts,
    outcome: 'rejected',
  });

/** The trusted receipt issuers of a link: the one given, else its own origin and its `api.` host. */
function issuersOf(origin: string, options: AnswerOptions): string[] {
  const given = options.receiptIssuer;
  if (given === undefined) {
    const api = new URL(origin);
    if (api.protocol !== 'https:') return [origin];
    api.host = `api.${api.host}`;
    return [origin, api.origin];
  }
  let url: URL | undefined;
  try {
    url = new URL(given);
  } catch {
    /* refused below */
  }
  if (
    url?.origin !== given ||
    !(
      url.protocol === 'https:' ||
      (url.protocol === 'http:' && options.allowInsecureLocalhost === true && isLoopback(url.hostname))
    )
  )
    throw new SessError(
      'configuration',
      'receiptIssuer must be an https origin, for example https://api.sess.si.',
      { outcome: 'not_sent' },
    );
  return [given];
}

/** What `checkKeptAnswer` checks a kept file against: one decision, as it was read and sent. */
export interface KeptAnswerExpectation {
  /** `sha256:` and the hex SHA-256 of the canonical JSON of the question read (its `interaction`). */
  question_sha256: string;
  /** The revision the answer was sent for. */
  surface_revision: number;
  /** The action sent. */
  action_id: string;
  /** The data sent, exactly as sent. */
  data: Record<string, unknown>;
}

/** The result of `checkKeptAnswer`: the round receipt's digest, or why the file is not this decision's. */
export type KeptAnswerCheck = { ok: true; receipt_sha256: string } | { ok: false; reason: string };

/**
 * Checks a kept file, as `keepLink` returned it, against one decision, by the same check `answer`
 * makes: every round with content and the closing receipt verify against the trusted issuer's
 * published keys, and one round is this question, at this revision, with this action and the
 * values Sess records for this data. `receipt_sha256` is that round receipt's digest; otherwise
 * `reason` is the verifier's code or `keys_unavailable`, `content_unavailable`, `other_answer`,
 * `closing_receipt`, `newer`, `issuer` or `malformed`. It sends nothing but the key fetch.
 *
 * A kept file names no link and no grant: a file of another link that asked the very same question
 * and got the very same answer passes too. It is this decision's only when Keep returned it for
 * this decision's grant on this link; bind it that way.
 */
export async function checkKeptAnswer(
  link: string | URL,
  text: string,
  expected: KeptAnswerExpectation,
  options: LinkOptions & Pick<AnswerOptions, 'receiptIssuer'> = {},
): Promise<KeptAnswerCheck> {
  if (typeof options !== 'object' || options === null)
    throw configuration('Options must be an object.', { code: 'INVALID_ANSWER' });
  const { origin, path } = parseLink(link, options.allowInsecureLocalhost === true);
  if (typeof text !== 'string') return { ok: false, reason: 'malformed' };
  const { question_sha256: question, surface_revision: revision, action_id: actionId, data } = expected ?? {};
  if (
    typeof question !== 'string' ||
    !DIGEST.test(question) ||
    !Number.isSafeInteger(revision) ||
    typeof actionId !== 'string' ||
    !isRecord(data)
  )
    throw configuration('Give the question’s digest, the revision, the action and the data sent.', {
      code: 'INVALID_ANSWER',
    });
  const run: Run = {
    link: `${origin}${path}`,
    digest: '',
    input: {
      surface_revision: revision,
      action_id: actionId,
      data: JSON.parse(serializeBody(data)) as Record<string, unknown>,
    },
    grantFile: '',
    out: '',
    options: { ...options },
    issuers: issuersOf(origin, options),
    keys: new Map(),
  };
  const stored = { question, files: [] as string[] } as unknown as StoredGrant;
  const checked = await check(run, stored, text);
  return checked.why === undefined
    ? { ok: true, receipt_sha256: checked.receipt }
    : { ok: false, reason: checked.why };
}

/**
 * Answers a Sess link and saves the signed file of the answer: reads the link, stores the grant,
 * sends the answer, fetches the file, checks that it is this answer's, saves it, and returns only
 * once it is saved. Answer only with your user's say. Errors are `SessError`s:
 * - `configuration`: bad input, an unusable grant file (`GRANT_MISMATCH`: that grant file
 *   belongs to another answer or link), or an unusable `out` (`OUT_EXISTS`, `INVALID_OUT`); this call sent nothing.
 * - `api` `LINK_NOT_ACTIVE` (with `reason`, the link's state), `SESSION_REVISION_CONFLICT` (with
 *   `revision`, the current one) or `ACTION_NOT_FOUND`, with `outcome` `not_sent`: found on the
 *   read, so nothing was sent. Read the link again.
 * - `api` with Sess's own code: Sess refused the answer (see `answerLink`), and no earlier send of it
 *   was accepted. Its grant is removed, so a corrected answer can be sent.
 * - `unknown_outcome`: whether the answer was accepted is not known, and no verified file shows
 *   it. `code` and `status` are what Sess answered last, if it did; they are not proof that an
 *   earlier send was refused. Call `answer` again with the same answer: the same grant is sent
 *   again, never a second answer.
 * - code `FILE_NOT_SAVED`: the answer was accepted; call again with the same answer to save its
 *   file, with another `out` when `reason` is `out_exists` or `save_failed`.
 * - code `FILE_NOT_VERIFIED`: the answer was accepted; what Sess returned as its file could not be
 *   checked as this answer's signed file (`reason` says why), and is not saved.
 *
 * Once the answer is known to be accepted, another call sends no answer: it only fetches the file.
 * At a public link it resends the identical body with the same grant only to find the exchange's
 * private link again (never a second start), even when the file is already saved; when that fails,
 * the result is still the accepted answer, with `linkNotRecovered` in place of `link`.
 */
export async function answer(
  link: string | URL,
  input: AnswerInput,
  options: AnswerOptions = {},
): Promise<AnswerResult> {
  // Everything the caller owns is checked and copied here, before the first await.
  if (typeof input !== 'object' || input === null)
    throw configuration('Give the answer as an object.', { code: 'INVALID_ANSWER' });
  if (typeof options !== 'object' || options === null)
    throw configuration('Answer options must be an object.', { code: 'INVALID_ANSWER' });
  const { origin, path } = parseLink(link, options.allowInsecureLocalhost === true, true);
  const { surface_revision: revision, action_id: actionId, data } = input;
  if (!Number.isSafeInteger(revision) || revision < 1 || revision > 999_999_999)
    throw configuration('surface_revision must be the revision the link was read at.', {
      code: 'INVALID_ANSWER',
    });
  if (typeof actionId !== 'string' || !/^[a-z][a-z0-9_]{0,31}$/.test(actionId))
    throw configuration('action_id must be one of the question’s action ids.', { code: 'INVALID_ANSWER' });
  if (!isRecord(data)) throw configuration('data must be an object.', { code: 'INVALID_ANSWER' });
  const digest = createHash('sha256').update(`${origin}${path}`, 'utf8').digest('base64url');
  const dir = options.dir ?? join(homedir(), '.sess');
  const name = `${digest.slice(0, 22)}-r${revision}.json`;
  const run: Run = {
    link: `${origin}${path}`,
    digest,
    input: {
      surface_revision: revision,
      action_id: actionId,
      data: JSON.parse(serializeBody(data)) as Record<string, unknown>,
    },
    grantFile: options.grantFile ?? join(dir, 'grants', name),
    out: options.out ?? join(dir, 'kept', name),
    options: { ...options },
    issuers: issuersOf(origin, options),
    keys: new Map(),
    // An inbox's address is always public; an Ask's link (a /n/ link) shows it in its read.
    ...(path.startsWith('/a/') ? { public: true } : {}),
  };
  const done = (grant: StoredGrant): AnswerResult => ({
    acknowledgment:
      grant.accepted === 'acknowledgment' ? { status: 'accepted', surface_revision: revision } : null,
    file: run.out,
    grantFile: run.grantFile,
    ...(run.started !== undefined ? { link: run.started } : {}),
  });

  let stored = await loadGrant(run);
  // A connected agent's start is `startLink`'s: it keeps no file, and its reply is a run.
  if (run.connected === true) throw startCard();

  // `out` before anything is sent. What is there is this answer's file only when its bytes are ones
  // Keep returned for this secret, as recorded then; any other file, however good, shows nothing.
  const there = await atOut(run);
  if (there !== undefined) {
    if (stored !== undefined && there !== null && stored.files.includes(sha256(there))) {
      // Accepted, its file saved. A public link's exchange is found again by the exact resend of the
      // same body with the same grant: the grant file never holds the private link. A resend that
      // fails leaves the answer accepted: the result says the link was not recovered, and why.
      if (run.public !== true) return done(stored);
      try {
        await keepAt(run, stored);
      } catch (e) {
        return { ...done(stored), linkNotRecovered: notRecovered(e) };
      }
      return done(stored);
    }
    throw stored?.accepted !== undefined ? notWritten('out_exists') : outExists();
  }
  // Once accepted nothing is sent, and a path that fails leaves the answer accepted.
  if (stored?.accepted === undefined) await checkWritable(run);

  // Then the read: a link that takes no answer now, has moved past the revision decided on, or has
  // no such action is never sent one, and no grant is made for it. An earlier call's grant skips
  // this gate: its send may have been accepted, and only the same body or Keep can show it.
  if (stored === undefined) {
    const { data: read } = await readLink(run.link, run.options);
    if (read.state !== 'active' || read.interaction === undefined)
      throw new SessError(
        'api',
        'The link takes no answer now. Read it again later, or give it to your owner.',
        {
          code: 'LINK_NOT_ACTIVE',
          reason: read.state,
          outcome: 'not_sent',
        },
      );
    if (read.surface_revision !== revision)
      throw new SessError(
        'api',
        'The question changed after it was read. Read the link again before answering.',
        {
          code: 'SESSION_REVISION_CONFLICT',
          revision: read.surface_revision,
          outcome: 'not_sent',
        },
      );
    if (!read.interaction.actions.some((action) => action.id === actionId))
      throw new SessError('api', 'The question has no such action. Choose one of its actions.', {
        code: 'ACTION_NOT_FOUND',
        outcome: 'not_sent',
      });
    // Only Sess's `address_kind` says an address starts an agent: such a read is never answered
    // here, and one that is no Start card is not acted on at all.
    if (read.address_kind === 'agent') throw isStartCard(read) ? startCard() : unclearAgentCard();
    if (read.help?.start !== undefined) run.public = true;
    stored = await createGrant(run, jsonDigest(read.interaction));
  }

  if (stored.accepted === undefined) {
    let failure: unknown;
    try {
      const { data: ack } = await answerLink(run.link, { ...run.input, grant: stored.grant }, run.options);
      // At a public link the answer started an exchange: its private link is where Keep is asked.
      if (ack.link !== undefined) run.started = ack.link;
      else if (run.public === true) throw new SessError('protocol', 'Sess did not return the exchange.', {});
      await recordAccepted(run, stored, 'acknowledgment');
    } catch (e) {
      failure = e;
    }
    if (failure !== undefined) {
      if (neverAccepted(failure)) {
        await removeGrant(run, stored);
        throw refused(failure);
      }
      const local = failure instanceof SessError && failure.kind === 'configuration';
      const outcome = failure instanceof SessError ? failure.outcome : undefined;
      if (!stored.existed && (local || outcome === 'rejected' || outcome === 'not_sent')) {
        await removeGrant(run, stored);
        throw failure;
      }
      if (local) throw failure;
      // Not acknowledged, and it may have been accepted, now or by an earlier call. Only a file
      // that verifies as this answer's shows that it was: not a fresh grant, an answered page, a
      // later refusal or a failed download.
      const file = await fetchFile(run, stored).catch(() => ({ why: undefined }));
      if (!('text' in file)) {
        await keepGrant(run, stored);
        throw unknownOutcome(failure, file.why);
      }
      await save(run, stored, file);
      return done(stored);
    }
  }

  // Accepted, whatever happens to the file from here on.
  let file: SignedFile | { why: string };
  try {
    file = await fetchFile(run, stored);
  } catch (e) {
    throw notSaved(e);
  }
  if (!('text' in file)) throw notVerified(file.why);
  await save(run, stored, file);
  return done(stored);
}

// ------------------------------------------------------------------------------------------------
// startLink: a connected agent's address
// ------------------------------------------------------------------------------------------------

/** `answer` at a connected agent's Start card: its start is `startLink`'s. Nothing was sent. */
const startCard = () =>
  configuration(
    'This address starts an agent and holds no question. Start it with startLink. Nothing was sent.',
    {
      code: 'START_CARD',
    },
  );

/** An agent's address whose read is not a Start card this version knows: nothing is answered or started. */
const unclearAgentCard = () =>
  new SessError('protocol', 'This agent’s address did not read as a Start card. Nothing was sent.', {
    outcome: 'not_sent',
  });

/** What a start decides: the Start card's revision, as it was read. */
export interface StartInput {
  /** The `surface_revision` of the Start card's read. */
  surface_revision: number;
}

export interface StartOptions extends LinkOptions {
  /**
   * The grant file: the start's secret, made on the first call (owner-only permissions) and reused
   * on every later call for the same start. Default `<dir>/grants/<link digest>-r<revision>.json`.
   */
  grantFile?: string;
  /** The directory of the default, `~/.sess` unless given. */
  dir?: string;
}

export interface StartResult {
  /** The acknowledgment of this start (or of its exact resend), with its `run`. */
  acknowledgment: LinkAnswerAcknowledgment;
  /**
   * The run the start admitted. Read it with `readLinkRun(link, run)` until its `exchange` is
   * `ready`, then read, answer and keep at the private link it carries. Its credential is a secret.
   */
  run: LinkRun;
  /**
   * The path of the grant file. Keep it: the exact resend of the same start with its secret gets
   * the same run again, never a second one. The file holds neither the run nor its credential.
   */
  grantFile: string;
}

/**
 * Starts the agent at a connected agent's address (`/a/` and its name, whose read is a Start card
 * with no question: one action, `start`, and no fields; see `isStartCard`). Start only with your
 * user's say: it starts their agent's run, which may act.
 *
 * Like `answer`: the read first (nothing is sent to a link that is no Start card at this revision);
 * the start's grant, a fresh Keep secret per start, saved owner-only before anything is sent; then
 * `start` with empty `data` and the grant's commitment. Sess admits one run per commitment and
 * returns its ID and private credential (`run`). A start whose outcome is not known is resolved
 * only by calling again with the same grant file in place: it sends the identical body, which Sess
 * answers with the same run (or the API's refusal), never a second start; a new commitment is never
 * made to recover one. A start has no signed file: nothing is kept.
 *
 * Errors are `SessError`s, as `answer`'s: `configuration` (nothing sent; `START_CARD_EXPECTED`
 * when the read is no Start card), `api` with Sess's code (refused, and no earlier send of it was
 * accepted: its grant is removed), `unknown_outcome` (call again with the same grant file), and
 * code `RUN_NOT_RECOVERED`: the start was accepted earlier and its run could not be got back now
 * (call again later with the same grant file; Sess refuses the resend once the start is revoked).
 */
export async function startLink(
  link: string | URL,
  input: StartInput,
  options: StartOptions = {},
): Promise<StartResult> {
  if (typeof input !== 'object' || input === null)
    throw configuration('Give the start as an object.', { code: 'INVALID_ANSWER' });
  if (typeof options !== 'object' || options === null)
    throw configuration('Start options must be an object.', { code: 'INVALID_ANSWER' });
  const { origin, path } = parseLink(link, options.allowInsecureLocalhost === true, true);
  if (!path.startsWith('/a/'))
    throw configuration('Only an agent’s address is started. Answer any other link with answer.', {
      code: 'START_CARD_EXPECTED',
    });
  const revision = input.surface_revision;
  if (!Number.isSafeInteger(revision) || revision < 1 || revision > 999_999_999)
    throw configuration('surface_revision must be the revision the Start card was read at.', {
      code: 'INVALID_ANSWER',
    });
  const digest = createHash('sha256').update(`${origin}${path}`, 'utf8').digest('base64url');
  const dir = options.dir ?? join(homedir(), '.sess');
  const run: Run = {
    link: `${origin}${path}`,
    digest,
    input: { surface_revision: revision, action_id: 'start', data: {} },
    grantFile: options.grantFile ?? join(dir, 'grants', `${digest.slice(0, 22)}-r${revision}.json`),
    out: '',
    options: { ...options },
    issuers: [],
    keys: new Map(),
    public: true,
    connected: true,
  };

  let stored = await loadGrant(run);
  if (stored !== undefined && run.connected !== true)
    throw configuration('This grant file belongs to another answer or link. This call sent nothing.', {
      code: 'GRANT_MISMATCH',
    });
  run.connected = true;
  if (stored === undefined) {
    // The read: only a Start card at the revision decided on is started, and only then is a grant made.
    const { data: read } = await readLink(run.link, run.options);
    if (read.state !== 'active' || read.interaction === undefined)
      throw new SessError(
        'api',
        'The link takes no answer now. Read it again later, or give it to your owner.',
        {
          code: 'LINK_NOT_ACTIVE',
          reason: read.state,
          outcome: 'not_sent',
        },
      );
    // Only Sess's `address_kind` makes a read a Start card: without it (an inbox, or a Sess that
    // does not say) nothing is started, whatever the read looks like.
    if (read.address_kind === 'agent' && !isStartCard(read)) throw unclearAgentCard();
    if (!isStartCard(read))
      throw configuration(
        'This link is not an agent’s Start card. Answer it with answer. Nothing was sent.',
        {
          code: 'START_CARD_EXPECTED',
        },
      );
    if (read.surface_revision !== revision)
      throw new SessError('api', 'The Start card changed after it was read. Read it again before starting.', {
        code: 'SESSION_REVISION_CONFLICT',
        revision: read.surface_revision,
        outcome: 'not_sent',
      });
    stored = await createGrant(run, jsonDigest(read.interaction));
  }

  const started = (ack: LinkAnswerAcknowledgment): StartResult => {
    if (ack.run === undefined) throw new SessError('protocol', 'Sess did not return the run.', {});
    return { acknowledgment: ack, run: ack.run, grantFile: run.grantFile };
  };

  if (stored.accepted !== undefined) {
    // Accepted by an earlier call: the run is found again by the exact resend of the same start with
    // the same grant (the grant file never holds it), never by a second start.
    try {
      const { data } = await answerLink(run.link, { ...run.input, grant: stored.grant }, run.options);
      return started(data);
    } catch (e) {
      const cause = e instanceof SessError ? e : undefined;
      throw new SessError(
        cause !== undefined && cause.kind !== 'configuration' ? cause.kind : 'transport',
        'The start was accepted; its run could not be got back now. Call startLink again with the same grant file.',
        { code: 'RUN_NOT_RECOVERED', status: cause?.status, reason: cause?.code, operation: 'links.start' },
      );
    }
  }

  let failure: unknown;
  try {
    const { data } = await answerLink(run.link, { ...run.input, grant: stored.grant }, run.options);
    const result = started(data);
    await recordAccepted(run, stored, 'acknowledgment');
    return result;
  } catch (e) {
    failure = e;
  }
  if (neverAccepted(failure)) {
    await removeGrant(run, stored);
    throw refused(failure);
  }
  const local = failure instanceof SessError && failure.kind === 'configuration';
  const outcome = failure instanceof SessError ? failure.outcome : undefined;
  if (!stored.existed && (local || outcome === 'rejected' || outcome === 'not_sent')) {
    await removeGrant(run, stored);
    throw failure;
  }
  if (local) throw failure;
  // Not acknowledged, and it may have been accepted, now or by an earlier call: a start has no file
  // to show it, so only the identical resend (the next call with this grant file) resolves it.
  await keepGrant(run, stored);
  throw unknownOutcome(failure);
}
