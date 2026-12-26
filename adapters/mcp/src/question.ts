// The question an answer was given to (sess-mcp-tools/11): built from one stored Surface
// revision as Sess returns it (`GET /v1/sessions/{id}/surfaces/{revision}`, or the same revision the
// receipt check read), limited to what was shown that decides the answer's meaning: the title,
// the description, each field's label, the labels of the options the answer chose, and the buttons
// with the one pressed. Body text (heading, text), record rows, items rows and field help are left
// out. Nothing here is stored: the question is built for one result and returned.

/** The question in a result: the answer's own revision, never a later one. */
export interface Question {
  revision: number;
  title: string;
  description?: string;
  fields: { name: string; label: string; chosen?: string[] }[];
  actions: { id: string; label: string; pressed: boolean }[];
}

/**
 * Why a result's question (or a completed result's answer) is absent, one fixed value each:
 * - `not_available`: Sess did not return the exchange or its answer to this connection; it gives no
 *   reason (a purged exchange, one this connection cannot reach, and a completed Session that no
 *   longer lists the answer are answered alike, and named alike).
 * - `unreadable_now`: a read failed on this call (network, timeout, cancellation, a server error, or
 *   a revision read refused after the Session was read in the same call); a later call may return it.
 * - `not_representable`: what Sess holds cannot be shown in this form; a later call gives the same.
 * - `not_verified`: only on a completed result: Sess returned the answer, but it differs from the
 *   saved one, or its receipt did not pass the check again or could not be checked here.
 * - `restricted`, `deleted`: only on a completed result: Sess refused the read by name, because a
 *   receipt is restricted (409 EVIDENCE_RESTRICTED, while the restriction lasts) or was deleted (410
 *   EVIDENCE_DELETED, for good). Neither the answer nor the question is returned.
 * - `too_large`: the question is over QUESTION_MAX_BYTES; never truncated.
 */
export const UNAVAILABLE_REASONS = [
  'not_available',
  'unreadable_now',
  'not_representable',
  'not_verified',
  'restricted',
  'deleted',
  'too_large',
] as const;
export type QuestionUnavailable = (typeof UNAVAILABLE_REASONS)[number];

/** Why a completed result has no answer: the same values, less `too_large`, which never applies to one. */
export const RESPONSE_UNAVAILABLE_REASONS = [
  'not_available',
  'unreadable_now',
  'not_representable',
  'not_verified',
  'restricted',
  'deleted',
] as const;
export type ResponseUnavailable = (typeof RESPONSE_UNAVAILABLE_REASONS)[number];

/** The question part of an answered or completed result: the question, or null and why. */
export type QuestionPart =
  { question: Question } | { question: null; question_unavailable: QuestionUnavailable };

/** The most a returned question may be: its JSON (`JSON.stringify`), in UTF-8 bytes. */
export const QUESTION_MAX_BYTES = 32 * 1024;

/**
 * The bounds a stored revision may hold (Sess's STORED_SURFACE_TEXT_LIMITS and INTERACTIVE_LIMITS:
 * every earlier publish limit is kept, so a revision published before the limits tightened still
 * reads). A body over them is not what Sess stores: it is `not_representable`, never truncated.
 * Within them, the whole question is still bounded by QUESTION_MAX_BYTES.
 */
export const QUESTION_BOUNDS = Object.freeze({
  title: 200,
  description: 4000,
  fields: 50,
  fieldLabel: 200,
  options: 100,
  optionLabel: 200,
  actions: 5,
  actionLabel: 200,
});

/** A field name or action ID: Sess's own patterns are narrower; this only bounds what is returned. */
const NAME = /^[A-Za-z0-9_-]{1,64}$/;

function codePoints(value: string): number {
  let n = 0;
  for (const _ of value) n++;
  return n;
}

function text(value: unknown, max: number): string | undefined {
  return typeof value === 'string' && value.length > 0 && codePoints(value) <= max ? value : undefined;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** The option values a field schema offers (choice or multi_choice), or undefined for other fields. */
function choiceValues(schema: unknown): string[] | undefined {
  if (!isObject(schema)) return undefined;
  const list =
    schema.type === 'string'
      ? schema.enum
      : schema.type === 'array' && isObject(schema.items)
        ? schema.items.enum
        : undefined;
  if (list === undefined) return undefined;
  if (!Array.isArray(list) || list.length > QUESTION_BOUNDS.options) throw new Unreadable();
  if (!list.every((v) => typeof v === 'string')) throw new Unreadable();
  return list as string[];
}

class Unreadable extends Error {}

/** The size the cap measures: the question's JSON, in UTF-8 bytes. */
export function questionBytes(question: Question): number {
  return Buffer.byteLength(JSON.stringify(question), 'utf8');
}

/**
 * Builds the question from one stored revision's `interaction`, for the answer with this action ID
 * and data. `chosen` holds the display label of each option in the answer's value (its option
 * label, else the value as the page shows it), in the order the field offers them; an answer value
 * the field does not offer is never listed. Returns `not_representable` when the body is not an
 * interactive Surface within the stored bounds, and `too_large` when the question's JSON is over
 * `maxBytes` (QUESTION_MAX_BYTES; tests alone pass another). Nothing is guessed or truncated.
 */
export function buildQuestion(
  revision: number,
  interaction: unknown,
  answer: { actionId: string; data: Record<string, unknown> },
  maxBytes: number = QUESTION_MAX_BYTES,
): Question | 'not_representable' | 'too_large' {
  const question = shape(revision, interaction, answer);
  if (question === undefined) return 'not_representable';
  return questionBytes(question) > maxBytes ? 'too_large' : question;
}

function shape(
  revision: number,
  interaction: unknown,
  answer: { actionId: string; data: Record<string, unknown> },
): Question | undefined {
  try {
    if (!isObject(interaction)) return undefined;
    const title = text(interaction.title, QUESTION_BOUNDS.title);
    if (title === undefined) return undefined;
    let description: string | undefined;
    if (interaction.description !== undefined) {
      description = text(interaction.description, QUESTION_BOUNDS.description);
      if (description === undefined && interaction.description !== '') return undefined;
    }
    const source = interaction.source;
    const components = isObject(source) ? source.components : undefined;
    if (!Array.isArray(components)) return undefined;
    const fields: Question['fields'] = [];
    for (const component of components) {
      if (!isObject(component) || component.type !== 'field') continue;
      if (fields.length >= QUESTION_BOUNDS.fields) return undefined;
      const name = component.name;
      const label = text(component.label, QUESTION_BOUNDS.fieldLabel);
      if (typeof name !== 'string' || !NAME.test(name) || label === undefined) return undefined;
      const values = choiceValues(component.schema);
      if (values === undefined) {
        fields.push({ name, label });
        continue;
      }
      const labels = isObject(component.option_labels) ? component.option_labels : {};
      const given = Object.hasOwn(answer.data, name) ? answer.data[name] : undefined;
      const picked = new Set(
        typeof given === 'string'
          ? [given]
          : Array.isArray(given)
            ? given.filter((v): v is string => typeof v === 'string')
            : [],
      );
      const chosen: string[] = [];
      for (const value of values) {
        if (!picked.has(value)) continue;
        const shown = Object.hasOwn(labels, value) ? labels[value] : value;
        const display = text(shown, QUESTION_BOUNDS.optionLabel);
        if (display === undefined) return undefined;
        chosen.push(display);
      }
      fields.push({ name, label, chosen });
    }
    const actions = interaction.actions;
    if (!Array.isArray(actions) || actions.length === 0 || actions.length > QUESTION_BOUNDS.actions)
      return undefined;
    const buttons: Question['actions'] = [];
    for (const action of actions) {
      if (!isObject(action)) return undefined;
      const id = action.id;
      const label = text(action.label, QUESTION_BOUNDS.actionLabel);
      if (typeof id !== 'string' || !NAME.test(id) || label === undefined) return undefined;
      buttons.push({ id, label, pressed: id === answer.actionId });
    }
    return {
      revision,
      title,
      ...(description !== undefined ? { description } : {}),
      fields,
      actions: buttons,
    };
  } catch (error) {
    if (error instanceof Unreadable) return undefined;
    throw error;
  }
}
