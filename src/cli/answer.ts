// `sess answer <link>`: the CLI face of reading and answering a person's private Sess link (Sess
// Decision 0022 §4 A3, car d). Without answer options it reads the link and prints its JSON. With
// them it calls `answer` (../link-answer.ts): the grant is made and stored, owner-only, before
// anything is sent; the answer is sent; the signed file is fetched, verified and saved; only then
// does it say so. Running the same command again sends the same answer with the same grant (Sess
// returns the first acknowledgment, never a second answer) or, once the answer is known to be
// accepted, sends no answer and only fetches the file.
//
// The link is a bearer secret: it is never printed, never written to a file and never put in a
// message. Give it as the argument, or `-` to read it from standard input. No request carries a
// cookie or an Authorization header. The secret is never printed.
//
// The words printed here are signed off: changing one needs a new sign-off.
import { parseArgs } from 'node:util';
import { SessError } from '../errors.js';
import { isRecord } from '../receipts/json.js';
import { answer } from '../link-answer.js';
import { readLink, type LinkOptions } from '../links.js';

export interface AnswerIo {
  stdout: (text: string) => void;
  stderr: (text: string) => void;
  /** All of standard input, for a link given as `-`. */
  stdin?: () => Promise<string>;
  /** The fetch used for the link (tests); defaults to the global fetch. */
  fetch?: typeof globalThis.fetch;
  /** Development only (tests): allow an `http://` link on a loopback host. */
  allowInsecureLocalhost?: boolean;
  /** The directory of the default grant and file paths (tests); defaults to ~/.sess. */
  dir?: string;
}

/** Exit codes of `sess answer`. */
export const ANSWER_EXIT = Object.freeze({
  /** Read, or answered and the signed file saved. */
  ok: 0,
  /** Refused: nothing was answered. */
  refused: 1,
  usage: 2,
  /** Answered, but the signed file is not saved, or did not verify: run the same command again. */
  notSaved: 3,
  /** Not known whether the answer was accepted: run the same command again. */
  unknown: 4,
});

export const ANSWER_USAGE = `Usage: sess answer <link> [options]

Reads a Sess link someone gave you to answer, or answers it. Give the link as the argument, or -
to read it from standard input, which keeps it out of your shell's history. Answer only a link
that was given to you to answer, under your owner's instructions.

Read (no options): prints the link's state and question as JSON.

Answer:
  --revision <n>    the surface_revision you read
  --action <id>     the action to take, one of the question's actions
  --data <json>     the answer, a JSON object that matches response_schema
  --grant <file>    where the answer's secret is kept (default ~/.sess/grants/)
  --out <file>      where the signed file of the answer is saved (default ~/.sess/kept/)

If it does not finish, run the same command again with the same grant file in place: it sends the same saved request, never a second answer.

Exit status: 0 done, 1 refused, 2 usage or file error, 3 answered but the file is not saved,
4 not known whether the answer was accepted.
`;

/** The words printed for each outcome, signed off. */
export const ANSWER_WORDS = Object.freeze({
  saved: (out: string) => `Answered. The signed file is saved in ${out}.`,
  notSaved: 'Answered. The signed file is not saved yet. Run the same command again to save it.',
  notWritten:
    'Answered. The signed file could not be saved: a file is already at that path, or the path cannot be used. Run the same command again with another --out.',
  notVerified:
    'Answered. The file Sess returned could not be checked, so that copy is not saved. Run the same command again to try again.',
  unknown:
    'It is not known whether the answer was accepted. Run the same command again with the same grant file in place: it sends the same saved request, never a second answer.',
  notAnswered: 'Not answered.',
  notRead: 'The link could not be read.',
  notActive: 'The link takes no answer now.',
  revision: 'The question changed after you read it. Read the link again before answering.',
  action: 'The question has no such action. Choose one of its actions.',
  invalid: 'The answer does not fit the question. Check it against response_schema.',
  grantUsed:
    "This grant's answer was already accepted with other values. Run the same command with that answer to save its file.",
  closed: 'This question takes no more answers.',
  notHere: 'This link cannot be answered here. Give it to your owner.',
  refused: 'Sess refused it.',
});

class UsageError extends Error {}

/** C0 and C1 controls, bidi marks and overrides, and line separators: escaped before printing. */
const range = (a: number, b: number) =>
  `\\u${a.toString(16).padStart(4, '0')}-\\u${b.toString(16).padStart(4, '0')}`;
const BEYOND_C0 = [
  range(0x7f, 0x9f),
  range(0x200e, 0x200f),
  range(0x2028, 0x2029),
  range(0x202a, 0x202e),
  range(0x2066, 0x2069),
];
const TERMINAL_UNSAFE = new RegExp(`[${[range(0x00, 0x1f), ...BEYOND_C0].join('')}]`, 'g');
const JSON_UNSAFE = new RegExp(`[${BEYOND_C0.join('')}]`, 'g');
const escapeChar = (c: string) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`;
const safe = (text: string) => text.replace(TERMINAL_UNSAFE, escapeChar);
const safeJson = (value: unknown) => `${JSON.stringify(value, null, 2).replace(JSON_UNSAFE, escapeChar)}\n`;

interface AnswerFlags {
  revision: number;
  action: string;
  data: Record<string, unknown>;
  grant?: string;
  out?: string;
}
type Parsed =
  { kind: 'help' } | { kind: 'read'; link: string } | ({ kind: 'answer'; link: string } & AnswerFlags);

const REQUIRED = ['revision', 'action', 'data'] as const;
const OPTIONS = [...REQUIRED, 'grant', 'out'] as const;

function parse(argv: readonly string[]): Parsed {
  let parsed: ReturnType<typeof parseArgs>;
  try {
    parsed = parseArgs({
      args: [...argv],
      allowPositionals: true,
      strict: true,
      tokens: true,
      options: {
        ...Object.fromEntries(OPTIONS.map((name) => [name, { type: 'string' as const }])),
        help: { type: 'boolean', short: 'h' },
      },
    });
  } catch {
    throw new UsageError('unknown option or missing option value');
  }
  const values = parsed.values as Record<string, string | boolean | undefined>;
  if (values.help) return { kind: 'help' };
  const seen = new Set<string>();
  for (const token of parsed.tokens ?? []) {
    if (token.kind !== 'option') continue;
    if (seen.has(token.name)) throw new UsageError(`--${token.name} is given more than once`);
    seen.add(token.name);
  }
  const [link, ...rest] = parsed.positionals;
  if (link === undefined || rest.length > 0)
    throw new UsageError('give exactly one link, or - to read it from standard input');
  if (OPTIONS.every((name) => values[name] === undefined)) return { kind: 'read', link };
  const missing = REQUIRED.filter((name) => values[name] === undefined);
  if (missing.length > 0) throw new UsageError(`to answer, also give --${missing.join(', --')}`);
  const str = (name: (typeof OPTIONS)[number]) => {
    const v = values[name];
    if (v === undefined) return undefined;
    if (typeof v !== 'string' || v.length === 0) throw new UsageError(`--${name} needs a value`);
    return v;
  };
  const revisionText = str('revision') as string;
  if (!/^[1-9]\d{0,8}$/.test(revisionText))
    throw new UsageError('--revision must be a whole number, 1 or more');
  const action = str('action') as string;
  if (!/^[a-z][a-z0-9_]{0,31}$/.test(action))
    throw new UsageError('--action must be an action id, such as submit');
  let data: unknown;
  try {
    data = JSON.parse(str('data') as string);
  } catch {
    throw new UsageError('--data must be JSON');
  }
  if (!isRecord(data)) throw new UsageError('--data must be a JSON object');
  const grant = str('grant');
  const out = str('out');
  return {
    kind: 'answer',
    link,
    revision: Number(revisionText),
    action,
    data,
    ...(grant !== undefined ? { grant } : {}),
    ...(out !== undefined ? { out } : {}),
  };
}

/** The sentence for a refusal, by its code. */
function refusalWords(e: SessError): string {
  switch (e.code) {
    case 'SESSION_REVISION_CONFLICT':
      return ANSWER_WORDS.revision;
    case 'LINK_NOT_ACTIVE':
      return ANSWER_WORDS.notActive;
    case 'ACTION_NOT_FOUND':
      return ANSWER_WORDS.action;
    case 'INVALID_SCHEMA':
    case 'VALIDATION_FAILED':
      return ANSWER_WORDS.invalid;
    case 'IDEMPOTENCY_CONFLICT':
      return ANSWER_WORDS.grantUsed;
    case 'SESSION_COMPLETED':
    case 'RESPONSE_LIMIT_REACHED':
      return ANSWER_WORDS.closed;
    case 'NOT_FOUND':
    case 'LINK_PAGE_ONLY':
      return ANSWER_WORDS.notHere;
    default:
      return ANSWER_WORDS.refused;
  }
}

/**
 * The grant file belongs to another answer. The default file is named after the link and the
 * revision, so without --grant it can only be another answer to this same question.
 */
const mismatchWords = (given: string | false | undefined) =>
  given
    ? 'This grant file belongs to another answer or link. To finish that one, run its command again. For this one, leave out --grant.'
    : 'Another answer to this question may already have been sent from here. To finish it, run its command again.';

/** Sess's code, status and field, and the link's state: never the link, the secret or a body. */
function details(e: SessError): string {
  const lines: string[] = [];
  if (e.code !== undefined) lines.push(`  ${'Code'.padEnd(11)} ${safe(e.code)}`);
  if (e.status !== undefined) lines.push(`  ${'Status'.padEnd(11)} ${e.status}`);
  if (e.field !== undefined) lines.push(`  ${'Field'.padEnd(11)} ${safe(e.field)}`);
  if (e.code === 'LINK_NOT_ACTIVE' && e.reason !== undefined)
    lines.push(`  ${'State'.padEnd(11)} ${safe(e.reason)}`);
  if ((e.code === 'FILE_NOT_VERIFIED' || e.kind === 'unknown_outcome') && e.reason !== undefined)
    lines.push(`  ${'Reason'.padEnd(11)} ${safe(e.reason)}`);
  if (e.code === 'SESSION_REVISION_CONFLICT' && e.revision !== undefined)
    lines.push(`  ${'Revision'.padEnd(11)} ${e.revision}`);
  return lines.length ? `${lines.join('\n')}\n` : '';
}

function usage(io: AnswerIo, message: string): number {
  io.stderr(`sess answer: ${message}\nRun sess answer --help.\n`);
  return ANSWER_EXIT.usage;
}

export async function runAnswer(argv: readonly string[], io: AnswerIo): Promise<number> {
  let parsed: Parsed;
  let link: string;
  try {
    parsed = parse(argv);
    if (parsed.kind === 'help') {
      io.stdout(ANSWER_USAGE);
      return ANSWER_EXIT.ok;
    }
    if (parsed.link !== '-') link = parsed.link;
    else if (!io.stdin) throw new UsageError('no standard input to read the link from');
    else link = (await io.stdin()).replace(/\r?\n$/, '');
  } catch (e) {
    if (e instanceof UsageError) return usage(io, e.message);
    throw e;
  }
  const options: LinkOptions = {
    ...(io.fetch ? { fetch: io.fetch } : {}),
    ...(io.allowInsecureLocalhost ? { allowInsecureLocalhost: true } : {}),
  };
  try {
    if (parsed.kind === 'read') {
      const read = await readLink(link, options);
      io.stdout(safeJson(read.data));
      return ANSWER_EXIT.ok;
    }
    const result = await answer(
      link,
      { surface_revision: parsed.revision, action_id: parsed.action, data: parsed.data },
      {
        ...options,
        ...(io.dir !== undefined ? { dir: io.dir } : {}),
        ...(parsed.grant !== undefined ? { grantFile: parsed.grant } : {}),
        ...(parsed.out !== undefined ? { out: parsed.out } : {}),
      },
    );
    io.stdout(`${ANSWER_WORDS.saved(safe(result.file))}\n`);
    return ANSWER_EXIT.ok;
  } catch (e) {
    if (!(e instanceof SessError)) {
      io.stdout(`${parsed.kind === 'read' ? ANSWER_WORDS.notRead : ANSWER_WORDS.unknown}\n`);
      return parsed.kind === 'read' ? ANSWER_EXIT.refused : ANSWER_EXIT.unknown;
    }
    // The SDK's own messages carry neither the link nor the secret.
    if (e.kind === 'configuration')
      return usage(
        io,
        e.code === 'GRANT_MISMATCH'
          ? mismatchWords(parsed.kind === 'answer' && parsed.grant)
          : safe(e.message),
      );
    // A read (alone, or the one before an answer) sends nothing.
    if (parsed.kind === 'read' || e.operation === 'links.read') {
      io.stdout(`${e.kind === 'api' ? refusalWords(e) : ANSWER_WORDS.notRead}\n${details(e)}`);
      return ANSWER_EXIT.refused;
    }
    if (e.code === 'FILE_NOT_SAVED') {
      const local = e.reason === 'out_exists' || e.reason === 'save_failed';
      io.stdout(`${local ? ANSWER_WORDS.notWritten : ANSWER_WORDS.notSaved}\n`);
      return ANSWER_EXIT.notSaved;
    }
    if (e.code === 'FILE_NOT_VERIFIED') {
      io.stdout(`${ANSWER_WORDS.notVerified}\n${details(e)}`);
      return ANSWER_EXIT.notSaved;
    }
    if (e.kind === 'api' && (e.outcome === 'rejected' || e.outcome === 'not_sent')) {
      io.stdout(`${ANSWER_WORDS.notAnswered} ${refusalWords(e)}\n${details(e)}`);
      return ANSWER_EXIT.refused;
    }
    io.stdout(`${ANSWER_WORDS.unknown}\n${details(e)}`);
    return ANSWER_EXIT.unknown;
  }
}
