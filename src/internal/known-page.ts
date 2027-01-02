// What this SDK knows of a question it may answer: every member and value of a link's `interaction`,
// `response_schema` and `answering`. Nothing here refuses a read. Each check notes the parts it
// does not understand, and a read with one is shown and not answered (link-answering.ts).
// tests/unit/known-page.test.ts holds these to the contract, member by member and value by value.
import { isRecord } from '../receipts/json.js';

/** Parts of a read that stop an answer, such as `interaction.actions[0].intent`. */
export interface Unclear {
  /** A member or value this SDK does not know. */
  unknown: string[];
  /** Something required that is missing, or that disagrees with the rest of the read. */
  wrong: string[];
}
export type Check = (value: unknown, at: string, unclear: Unclear) => void;

const is =
  (...types: string[]): Check =>
  (value, at, { unknown }) => {
    if (!types.includes(value === null ? 'null' : typeof value)) unknown.push(at);
  };
const text = is('string');
const number = is('number');
const flag = is('boolean');
const scalar = is('string', 'number', 'boolean', 'null');
export const one =
  (...words: string[]): Check =>
  (value, at, { unknown }) => {
    if (!words.includes(value as string)) unknown.push(at);
  };
const list =
  (item: Check): Check =>
  (value, at, unclear) => {
    if (!Array.isArray(value)) unclear.unknown.push(at);
    else value.forEach((v, i) => item(v, `${at}[${i}]`, unclear));
  };
/** Members the sender named: their names are never repeated in a part's name. */
const named =
  (item: Check): Check =>
  (value, at, unclear) => {
    if (!isRecord(value)) unclear.unknown.push(at);
    else for (const v of Object.values(value)) item(v, `${at}.*`, unclear);
  };
/** Exactly these members. */
const closed =
  (required: Record<string, Check>, optional: Record<string, Check> = {}): Check =>
  (value, at, unclear) => {
    if (!isRecord(value)) return void unclear.unknown.push(at);
    for (const name of Object.keys(required))
      if (value[name] === undefined) unclear.wrong.push(`${at}.${name}`);
    for (const [name, v] of Object.entries(value)) {
      const check = Object.hasOwn(required, name)
        ? required[name]
        : Object.hasOwn(optional, name)
          ? optional[name]
          : undefined;
      if (check === undefined)
        unclear.unknown.push(`${at}.${/^[a-z$][a-zA-Z0-9_]{0,39}$/.test(name) ? name : '*'}`);
      else if (v !== undefined) check(v, `${at}.${name}`, unclear);
    }
  };
/** One of several shapes, told apart by its member `type`. */
const kinds =
  (shapes: Record<string, Check>): Check =>
  (value, at, unclear) => {
    if (!isRecord(value)) unclear.unknown.push(at);
    else if (value.type === undefined) unclear.wrong.push(`${at}.type`);
    else if (typeof value.type === 'string' && Object.hasOwn(shapes, value.type))
      shapes[value.type]!(value, at, unclear);
    else unclear.unknown.push(`${at}.type`);
  };

/** The JSON Schema an answer's `data` must match, in the keywords Sess writes one with. */
export const responseSchema: Check = (value, at, unclear) =>
  closed(
    { type: one('object', 'string', 'number', 'integer', 'boolean', 'array', 'null') },
    {
      $schema: one('https://json-schema.org/draft/2020-12/schema'),
      title: text,
      description: text,
      enum: list(scalar),
      const: scalar,
      minLength: number,
      maxLength: number,
      minimum: number,
      maximum: number,
      exclusiveMinimum: number,
      exclusiveMaximum: number,
      minItems: number,
      maxItems: number,
      uniqueItems: flag,
      items: (v, place, all) => (v === false ? undefined : responseSchema(v, place, all)),
      prefixItems: list(responseSchema),
      properties: named(responseSchema),
      required: list(text),
      additionalProperties: flag,
    },
  )(value, at, unclear);

const type = text;
const receipt = closed({ receipt_digest: text });
// Any `gap` is a respondent with no answer shown: one this SDK does not know says no more than that.
const gap = closed({ gap: text });
const entry: Check = (value, at, unclear) =>
  (isRecord(value) && value.gap !== undefined ? gap : receipt)(value, at, unclear);

/** The page: the sender's question. */
export const interaction = closed(
  {
    mode: one('interactive'),
    title: text,
    source: closed({
      kind: one('sess_surface'),
      components: list(
        kinds({
          heading: closed({ type, text }),
          text: closed({ type, text }),
          record: closed({ type, fields: named(scalar) }, { label: text }),
          field: closed(
            { type, name: text, label: text, schema: responseSchema },
            {
              description: text,
              required: flag,
              multiline: flag,
              option_labels: named(text),
              rating: closed({}, { low: text, high: text }),
              value: () => undefined,
            },
          ),
          items: closed(
            {
              type,
              currency: text,
              rows: list(
                closed(
                  { name: text, amount: is('number', 'null') },
                  {
                    detail: text,
                    quantity: closed({ value: number }, { unit: text, min: number, max: number }),
                    price: number,
                  },
                ),
              ),
            },
            {
              label: text,
              name: text,
              select: one('one', 'many'),
              required: flag,
              editable: list(one('quantity')),
              totals: list(
                closed(
                  {
                    label: text,
                    amount: number,
                    role: one(
                      ...['subtotal', 'tax', 'discount', 'shipping', 'fee', 'tip', 'paid', 'due'],
                      ...['adjustment', 'total', 'other'],
                    ),
                  },
                  { included: flag },
                ),
              ),
            },
          ),
          answers: closed(
            { type, source_kind: one('event', 'ask'), answers: list(entry) },
            { respondents: closed({ max: number, started: number, answered: number }) },
          ),
        }),
      ),
    }),
    actions: list(
      closed(
        { id: text, label: text },
        {
          intent: one('submit', 'continue', 'approve', 'reject', 'request_change'),
          destructive: flag,
        },
      ),
    ),
    response_policy: one('first'),
  },
  {
    description: text,
    locale: text,
    progress: closed({ step: number, total: number }),
    answers_shown_to: one('group', 'anyone_sender_asks'),
  },
);

/** What an answer is given under. Any `reason` means that none is accepted. */
export const answering = closed(
  { accepting: flag, shown_to: one('nobody', 'group', 'anyone_sender_asks') },
  { reason: text },
);
