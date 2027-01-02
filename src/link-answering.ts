// What a link's read says of answering it: whether an answer is accepted, who else may be shown it,
// and the accepted answers the page itself shows.
//
// The rule for what this SDK does not know: a member it does not know is ignored, unless it bears on
// whether or how to answer. Anything there that is unknown, missing or at odds with the rest of the
// read leaves the read to be shown and makes it one that is not answered: `accepting` is false and
// `unclear` names the parts. A respondent whose `gap` is not known shows no answer, and a `reason` that
// is not known means that none is accepted; neither is a fault.
import { array, date, integer, object, string } from './internal/decode.js';
import { answering, interaction, responseSchema, type Unclear } from './internal/known-page.js';
import { isRecord } from './receipts/json.js';

/** What an answer to the page is given under: read it with the question, before answering. */
export interface LinkAnswering {
  /**
   * True only when Sess accepts an answer to this page now and this SDK understands everything the
   * read says about answering it. While false, answer nothing: `reason` says why. It is
   * no promise: limits, authorization and time are checked when the answer is sent.
   */
  accepting: boolean;
  /**
   * Only while `accepting` is false. From Sess, until the sender publishes a new page:
   * `shown_group_moved_on`, the group link whose answers the page shows has changed since;
   * `shown_answer_unavailable`, an answer the page shows can no longer be read; or another word,
   * which means no more than that none is accepted. From this SDK: `sdk_out_of_date`, the read says
   * something this SDK does not know (update `@sess.si/sdk`, then read the link again);
   * `read_inconsistent`, something the read must say is missing or disagrees with the rest of it.
   */
  reason?:
    | 'shown_group_moved_on'
    | 'shown_answer_unavailable'
    | 'sdk_out_of_date'
    | 'read_inconsistent'
    | (string & {});
  /** The parts of the read that this SDK does not know, or that are missing or disagree. */
  unclear?: string[];
  /**
   * Who else Sess may show the answer to: `nobody`; `group`, the others asked on the same group
   * link; `anyone_sender_asks`, whoever the sender asks. Absent only when the read does not say it in
   * a way this SDK understands.
   */
  shown_to?: 'nobody' | 'group' | 'anyone_sender_asks';
}

/** One entry of a card, in the order of its component's own `answers`. */
export type LinkShownAnswer =
  | {
      /** `sha256:` and the digest of that answer's receipt, as the page's component names it. */
      receipt_digest: string;
      status: 'shown';
      accepted_at: string;
      /** What the page shows: the field's `name`, its label and the value, null where left empty. */
      rows: { name: string; label: string; value: string | null }[];
      /** The button pressed. */
      action: { id: string; label: string };
      /** The accepted typed values. */
      data: Record<string, unknown>;
    }
  /** It can no longer be read, and nothing more is said of it. */
  | { receipt_digest: string; status: 'unavailable' }
  /**
   * A respondent on the group link with no answer to show, as it was when the page was published.
   * `pending`: started and still open. `missing`: ended without an answer. `withheld`: it is not
   * shown on this page. `this_exchange`: this page's own exchange. Another word says only that no
   * answer is shown there.
   */
  | { gap: 'pending' | 'missing' | 'withheld' | 'this_exchange' | (string & {}) };

/** What one `answers` component of the page shows, filled by Sess from answers it accepted. */
export interface LinkShownAnswers {
  /** The component's index in `interaction.source.components`. */
  component: number;
  filled_by: 'sess';
  /** `event`: one answer, as accepted then. `ask`: the respondents of a group link. */
  source_kind: 'event' | 'ask';
  /**
   * `stands`: the page takes an answer on it. `moved_on`: the group link has changed since the page
   * was published. `unavailable`: an answer on it can no longer be read.
   */
  status: 'stands' | 'moved_on' | 'unavailable';
  /** Only with `ask`: how many may answer, and how many had started and had answered. */
  respondents?: { max: number; started: number; answered: number };
  answers: LinkShownAnswer[];
}

const DIGEST = /^sha256:[0-9a-f]{64}$/;
/** Sess's words for a refusal and for a respondent without an answer: a later one is taken as it is. */
const WORD = /^[a-z_]{1,40}$/;

/** What an active read says of answering, and of the answers its page shows. */
export function decodeLinkAnswering(
  read: Record<string, unknown>,
  /** What the caller did not understand already. */
  unclear: Unclear,
): { answering: LinkAnswering; shown_answers?: LinkShownAnswers[] } {
  const { unknown, wrong } = unclear;
  for (const [name, check] of [
    ['interaction', interaction],
    ['response_schema', responseSchema],
    ['answering', answering],
  ] as const)
    if (read[name] === undefined) wrong.push(name);
    else check(read[name], name, unclear);
  const page = isRecord(read.interaction) ? read.interaction : {};
  const said = isRecord(read.answering) ? read.answering : {};
  const shown = decodeCards(read.shown_answers, page, unclear);
  // Whether one is accepted, the reason, the page's cards and its audience are one statement.
  if (typeof said.accepting === 'boolean' && said.accepting !== (said.reason === undefined))
    wrong.push('answering.reason');
  if (said.accepting === true)
    for (const [i, card] of shown.entries())
      if (card.status !== 'stands') wrong.push(`shown_answers[${i}].status`);
  if (said.shown_to !== undefined && said.shown_to !== (page.answers_shown_to ?? 'nobody'))
    wrong.push('answering.shown_to');
  const refused = said.accepting === false && typeof said.reason === 'string' && WORD.test(said.reason);
  const places = [...new Set([...unknown, ...wrong])];
  return {
    answering: {
      accepting: said.accepting === true && places.length === 0,
      // Sess's own refusal stands whatever else is unclear: no update of this SDK changes it.
      ...(refused
        ? { reason: said.reason as string }
        : places.length > 0
          ? { reason: unknown.length > 0 ? 'sdk_out_of_date' : 'read_inconsistent' }
          : {}),
      ...(places.length > 0 ? { unclear: places } : {}),
      ...(places.includes('answering.shown_to') || said.shown_to === undefined
        ? {}
        : { shown_to: said.shown_to as 'nobody' }),
    },
    ...(shown.length > 0 ? { shown_answers: shown } : {}),
  };
}

/**
 * What the page's cards show: one for each `answers` component, in page order, with that component's
 * own receipts and gaps. A card that is not understood, or is not its component's, is not given.
 */
function decodeCards(value: unknown, page: Record<string, unknown>, unclear: Unclear): LinkShownAnswers[] {
  const source = isRecord(page.source) ? page.source : {};
  const components = Array.isArray(source.components) ? (source.components as unknown[]) : [];
  const cards = components.flatMap((c, i) => (isRecord(c) && c.type === 'answers' ? [i] : []));
  const given = Array.isArray(value) ? (value as unknown[]) : [];
  // Said of a component whose type is not known here: noted already, and nothing to check it by.
  if (given.length !== cards.length || given.some((c, i) => !isRecord(c) || c.component !== cards[i])) {
    unclear.wrong.push('shown_answers');
    return [];
  }
  // One answer twice would read as two that agree.
  const receipts = cards.flatMap((i) => receiptsOf(components[i] as Record<string, unknown>));
  const twice = new Set(receipts.filter((r, i) => receipts.indexOf(r) !== i));
  return given.flatMap((item, i) => {
    const at = `shown_answers[${i}]`;
    const v = item as Record<string, unknown>;
    const card = components[cards[i]!] as Record<string, unknown>;
    const before = unclear.unknown.length;
    for (const [name, words] of Object.entries(CARD_WORDS)) {
      const word = v[name];
      if (word !== undefined && !words.includes(word as string)) unclear.unknown.push(`${at}.${name}`);
    }
    if (unclear.unknown.length > before) return [];
    try {
      if (receiptsOf(card).some((r) => twice.has(r))) throw new TypeError(at);
      return [decodeCard(v, card, at, unclear.unknown)];
    } catch {
      // `decodeCard` says only that the card does not hold.
      if (unclear.unknown.length === before) unclear.wrong.push(at);
      return [];
    }
  });
}
const receiptsOf = (card: Record<string, unknown>): unknown[] =>
  (Array.isArray(card.answers) ? card.answers : []).flatMap((a: unknown) =>
    isRecord(a) && a.receipt_digest !== undefined ? [a.receipt_digest] : [],
  );
const CARD_WORDS: Readonly<Record<string, readonly string[]>> = {
  filled_by: ['sess'],
  source_kind: ['event', 'ask'],
  status: ['stands', 'moved_on', 'unavailable'],
};

type Respondents = NonNullable<LinkShownAnswers['respondents']>;
function decodeRespondents(value: unknown): Respondents {
  const r = object(value);
  return { max: integer(r.max), started: integer(r.started, 0), answered: integer(r.answered, 0) };
}
const canonicalRespondents = (r: Respondents) => [r.max, r.started, r.answered].join();

function decodeCard(
  v: Record<string, unknown>,
  card: Record<string, unknown>,
  at: string,
  unknown: string[],
): LinkShownAnswers {
  const group = v.source_kind === 'ask';
  const named = array(card.answers);
  const entries = array(v.answers);
  for (const name of Object.keys(CARD_WORDS)) string(v[name]);
  const respondents = group ? decodeRespondents(v.respondents) : undefined;
  const answers = entries.map((entry, i) =>
    decodeEntry(object(entry), object(named[i]), `${at}.answers[${i}]`, unknown),
  );
  const lost = answers.some((a) => 'status' in a && a.status === 'unavailable');
  if (
    v.source_kind !== card.source_kind ||
    entries.length !== named.length ||
    // The totals are the page's own, with one entry for each respondent that had started. How many
    // answered is not how many are shown: an answer can be withheld from the page.
    (respondents !== undefined &&
      (canonicalRespondents(respondents) !== canonicalRespondents(decodeRespondents(card.respondents)) ||
        respondents.started !== entries.length ||
        respondents.answered > respondents.started ||
        respondents.started > respondents.max ||
        receiptsOf(card).length > respondents.answered)) ||
    (!group &&
      (v.respondents !== undefined ||
        card.respondents !== undefined ||
        entries.length !== 1 ||
        'gap' in answers[0]!)) ||
    (lost && v.status !== 'unavailable') ||
    // One answer stands or is lost. A group link can itself be gone, whatever its answers.
    (!group && !lost && v.status !== 'stands')
  )
    throw new TypeError(at);
  return {
    component: v.component as number,
    filled_by: 'sess',
    source_kind: v.source_kind as 'event' | 'ask',
    status: v.status as 'stands',
    ...(respondents === undefined ? {} : { respondents }),
    answers,
  };
}

/** One entry of a card, held to the receipt or the gap its component names there. */
function decodeEntry(
  v: Record<string, unknown>,
  named: Record<string, unknown>,
  at: string,
  unknown: string[],
): LinkShownAnswer {
  if (v.gap !== named.gap || v.receipt_digest !== named.receipt_digest) throw new TypeError(at);
  // An entry is of one kind: a gap, or one that is lost, never has values too.
  const has = (...names: string[]) => names.some((name) => v[name] !== undefined);
  const values = has('accepted_at', 'rows', 'action', 'data');
  if (v.gap !== undefined) {
    if (values || has('status')) throw new TypeError(at);
    return { gap: string(v.gap, WORD) };
  }
  const receipt_digest = string(v.receipt_digest, DIGEST);
  if (v.status === 'unavailable') {
    if (values) throw new TypeError(at);
    return { receipt_digest, status: 'unavailable' };
  }
  if (v.status !== 'shown') {
    if (typeof v.status === 'string') unknown.push(`${at}.status`);
    throw new TypeError(at);
  }
  date(v.accepted_at);
  const text = (value: unknown): string => {
    if (typeof value !== 'string') throw new TypeError(at);
    return value;
  };
  const action = object(v.action);
  return {
    receipt_digest,
    status: 'shown',
    accepted_at: v.accepted_at as string,
    rows: array(v.rows).map((item) => {
      const { name, label, value } = object(item);
      return { name: text(name), label: text(label), value: value === null ? null : text(value) };
    }),
    action: { id: text(action.id), label: text(action.label) },
    data: object(v.data),
  };
}
