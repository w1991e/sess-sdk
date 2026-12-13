// Sess Decision 0022 §4 A3 (car d): `answer`, the optional function that does a link's three
// requests in one call. It reads the link as JSON, makes the answer's grant and stores its secret
// in a file only its owner can read before anything is sent, posts the answer, fetches the signed
// file with native Keep and saves it, and returns only once the file is saved. Calling it again
// with the same answer sends the same body with the same grant: Sess returns the first send's
// acknowledgment, never a second answer. `readLink`, `answerLink` and `keepLink` stay usable on
// their own; the raw three requests stay the contract.
//
// The link is never stored: a grant file holds the SHA-256 of the link, to refuse a grant used on
// another link. Nothing here prints or logs the link or the secret.
import { createHash, randomBytes } from 'node:crypto';
import { mkdir, open, readFile, rename, rm } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { SessError } from './errors.js';
import { canonicalJson, isRecord } from './receipts/json.js';
import {
  answerLink,
  keepLink,
  linkGrant,
  newLinkGrant,
  readLink,
  type LinkAnswerAcknowledgment,
  type LinkGrant,
  type LinkOptions,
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
  /** Where the signed file is saved. Default `<dir>/kept/<link digest>-r<revision>.json`. */
  out?: string;
  /** The directory of the defaults, `~/.sess` unless given. */
  dir?: string;
}

export interface AnswerResult {
  /** The acknowledgment, or null when an earlier send was proven accepted by its signed file. */
  acknowledgment: LinkAnswerAcknowledgment | null;
  /** The path of the saved signed file (a kept file). */
  file: string;
  /** The path of the grant file. Keep it: its secret fetches the signed file again. */
  grantFile: string;
}

const GRANT_TYPE = 'sess.link-grant';
const MAX_GRANT_FILE_BYTES = 512 * 1024;

/** A refusal before anything is sent. Each code is written `code: '…'`, where the adapter finds it. */
const configuration = (message: string, detail: { code: string }) =>
  new SessError('configuration', message, { ...detail, outcome: 'not_sent' });

/** The SHA-256 of the link, base64url: binds a grant file to it without storing the link. */
const linkDigest = (link: string) => createHash('sha256').update(link, 'utf8').digest('base64url');

interface StoredGrant {
  grant: LinkGrant;
  /** True when the file existed before this call: an earlier call may have sent this answer. */
  existed: boolean;
}

const answerOf = (a: AnswerInput) => ({
  surface_revision: a.surface_revision,
  action_id: a.action_id,
  data: a.data,
});

/**
 * The stored grant of this answer, when the file exists: it must hold this same answer for this
 * same link. Undefined when there is no file yet.
 */
async function loadGrant(
  path: string,
  digest: string,
  answer: AnswerInput,
): Promise<StoredGrant | undefined> {
  const wanted = answerOf(answer);
  let text: string | undefined;
  try {
    const handle = await open(path, 'r');
    try {
      const info = await handle.stat();
      if (!info.isFile() || info.size > MAX_GRANT_FILE_BYTES)
        throw configuration('The grant file is not a Sess grant file.', { code: 'INVALID_GRANT_FILE' });
      text = await handle.readFile('utf8');
    } finally {
      await handle.close();
    }
  } catch (e) {
    if (e instanceof SessError) throw e;
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT')
      throw configuration('The grant file cannot be read.', { code: 'INVALID_GRANT_FILE' });
  }
  if (text === undefined) return undefined;
  {
    let stored: unknown;
    try {
      stored = JSON.parse(text);
    } catch {
      throw configuration('The grant file is not a Sess grant file.', { code: 'INVALID_GRANT_FILE' });
    }
    if (
      !isRecord(stored) ||
      stored.type !== GRANT_TYPE ||
      stored.version !== 1 ||
      typeof stored.secret !== 'string' ||
      typeof stored.link_sha256 !== 'string'
    )
      throw configuration('The grant file is not a Sess grant file.', { code: 'INVALID_GRANT_FILE' });
    let grant: LinkGrant;
    try {
      grant = linkGrant(stored.secret);
    } catch {
      throw configuration('The grant file is not a Sess grant file.', { code: 'INVALID_GRANT_FILE' });
    }
    let same = false;
    try {
      same = stored.link_sha256 === digest && canonicalJson(stored.answer) === canonicalJson(wanted);
    } catch {
      same = false;
    }
    if (!same)
      throw configuration(
        'This grant file holds a different answer or link. Use a new grant file for a new answer.',
        { code: 'GRANT_MISMATCH' },
      );
    return { grant, existed: true };
  }
}

/** A new grant for this answer, written with owner-only permissions and synced before any send. */
async function createGrant(path: string, digest: string, answer: AnswerInput): Promise<StoredGrant> {
  const grant = newLinkGrant();
  const file = {
    type: GRANT_TYPE,
    version: 1,
    link_sha256: digest,
    secret: grant.secret,
    answer: answerOf(answer),
  };
  try {
    await mkdir(dirname(path), { recursive: true, mode: 0o700 });
    const handle = await open(path, 'wx', 0o600);
    try {
      await handle.writeFile(`${JSON.stringify(file, null, 2)}\n`, 'utf8');
      await handle.sync();
    } finally {
      await handle.close();
    }
  } catch {
    throw configuration('The grant file cannot be written. Nothing was sent.', {
      code: 'INVALID_GRANT_FILE',
    });
  }
  return { grant, existed: false };
}

/** Saves a file whole or not at all: a temporary file beside it, synced, then renamed. */
async function saveFile(path: string, text: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const temp = `${path}.${randomBytes(6).toString('hex')}.partial`;
  try {
    const handle = await open(temp, 'wx', 0o600);
    try {
      await handle.writeFile(text, 'utf8');
      await handle.sync();
    } finally {
      await handle.close();
    }
    await rename(temp, path);
  } catch (e) {
    await rm(temp, { force: true }).catch(() => undefined);
    throw e;
  }
  // The bytes on disk are the bytes Sess sent.
  if ((await readFile(path, 'utf8')) !== text) throw new Error('saved file differs');
}

/** Fetches the signed file and saves it; resolves only once it is saved. */
async function keepAndSave(link: string, grant: LinkGrant, out: string, options: LinkOptions): Promise<void> {
  const kept = await keepLink(link, grant, options);
  await saveFile(out, kept.data.text);
}

function notSaved(cause: unknown): SessError {
  return new SessError(
    cause instanceof SessError && cause.kind !== 'configuration' ? cause.kind : 'transport',
    'The answer was accepted; its signed file is not saved yet. Call answer again with the same answer to save it.',
    {
      code: 'FILE_NOT_SAVED',
      ...(cause instanceof SessError && cause.status !== undefined ? { status: cause.status } : {}),
    },
  );
}

/**
 * Answers a Sess link and saves the signed file of the answer: reads the link, stores the grant,
 * sends the answer, fetches and saves the file, and returns only once it is saved. Answer only
 * with your user's say. Errors are `SessError`s:
 * - `configuration`: bad input or an unusable grant file (`GRANT_MISMATCH`: that grant file holds a
 *   different answer); nothing was sent.
 * - `api` `LINK_NOT_ACTIVE` (with `reason`, the link's state) or `SESSION_REVISION_CONFLICT` (with
 *   `revision`, the current one): found on the read, so nothing was sent. Read the link again.
 * - `api` with Sess's own code: Sess refused the answer (see `answerLink`).
 * - `unknown_outcome`: whether the answer was accepted is not known, and Keep could not show it.
 *   Call `answer` again with the same answer: the same grant is sent again, never a second answer.
 * - code `FILE_NOT_SAVED`: the answer was accepted; call again with the same answer to save it.
 */
export async function answer(
  link: string | URL,
  input: AnswerInput,
  options: AnswerOptions = {},
): Promise<AnswerResult> {
  if (typeof input !== 'object' || input === null)
    throw configuration('Give the answer as an object.', { code: 'INVALID_ANSWER' });
  if (typeof options !== 'object' || options === null)
    throw configuration('Answer options must be an object.', { code: 'INVALID_ANSWER' });
  const text = link instanceof URL ? link.href : link;
  if (typeof text !== 'string') throw configuration('Give the link as a string.', { code: 'INVALID_LINK' });
  const { surface_revision: revision, action_id: actionId, data } = input;
  if (!Number.isSafeInteger(revision) || revision < 1 || revision > 999_999_999)
    throw configuration('surface_revision must be the revision the link was read at.', {
      code: 'INVALID_ANSWER',
    });
  if (typeof actionId !== 'string' || !/^[a-z][a-z0-9_]{0,31}$/.test(actionId))
    throw configuration('action_id must be one of the question’s action ids.', { code: 'INVALID_ANSWER' });
  if (!isRecord(data)) throw configuration('data must be an object.', { code: 'INVALID_ANSWER' });
  const digest = linkDigest(text);
  const dir = options.dir ?? join(homedir(), '.sess');
  const name = `${digest.slice(0, 22)}-r${revision}.json`;
  const grantFile = options.grantFile ?? join(dir, 'grants', name);
  const out = options.out ?? join(dir, 'kept', name);
  const linkOptions: LinkOptions = { ...options };

  // The read first: a link that takes no answer now, or has moved past the revision decided on,
  // is never sent one, and no grant is made for it. An earlier call's grant skips this gate: its
  // send may have been accepted, and only the same body or Keep can show it.
  let stored = await loadGrant(grantFile, digest, input);
  if (stored === undefined) {
    const read = await readLink(text, linkOptions);
    if (read.data.state !== 'active')
      throw new SessError(
        'api',
        'The link takes no answer now. Read it again later, or give it to your owner.',
        {
          code: 'LINK_NOT_ACTIVE',
          reason: read.data.state,
          outcome: 'not_sent',
        },
      );
    if (read.data.surface_revision !== revision)
      throw new SessError(
        'api',
        'The question changed after it was read. Read the link again before answering.',
        {
          code: 'SESSION_REVISION_CONFLICT',
          revision: read.data.surface_revision,
          outcome: 'not_sent',
        },
      );
    stored = await createGrant(grantFile, digest, input);
  }

  let acknowledgment: LinkAnswerAcknowledgment;
  try {
    acknowledgment = (
      await answerLink(
        text,
        { surface_revision: revision, action_id: actionId, data, grant: stored.grant },
        linkOptions,
      )
    ).data;
  } catch (e) {
    if (e instanceof SessError && e.kind === 'configuration') throw e;
    // Not acknowledged. Only the signed file proves that an earlier or uncertain send was
    // accepted: a fresh grant, an answered page or a failed download proves nothing.
    const uncertain = !(e instanceof SessError) || e.outcome !== 'rejected';
    if (uncertain || stored.existed) {
      try {
        await keepAndSave(text, stored.grant, out, linkOptions);
        return { acknowledgment: null, file: out, grantFile };
      } catch {
        /* the original error stands */
      }
    }
    throw e;
  }
  try {
    await keepAndSave(text, stored.grant, out, linkOptions);
  } catch (e) {
    throw notSaved(e);
  }
  return { acknowledgment, file: out, grantFile };
}
