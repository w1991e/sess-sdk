// What sess_read_link lists of a read, held to Sess's own contract (the root's contract/openapi.json,
// version 3 of a link's JSON) in both directions: every known kind of card, of entry and of `answering`
// that the contract has is a result both the exact schema and the listed one take, through the SDK's own
// reader; and each of them with one member taken out, or another kind's put in, is refused by the listed
// schema exactly where the contract refuses it. Synthetic data only; nothing is sent.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Ajv, type ValidateFunction } from 'ajv';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { sdkLinkOperations, type LinkSdk } from '../src/answer-sdk.js';
import type { LinkOperations } from '../src/answer.js';
import type { AdapterConfig } from '../src/config.js';
import { READ_LINK_TOOL } from '../src/tools.js';
import { expectExactResult } from './exact-results.js';

type Json = Record<string, any>;
const root = join(fileURLToPath(new URL('.', import.meta.url)), '..', '..', '..');
const contract = JSON.parse(readFileSync(join(root, 'contract/openapi.json'), 'utf8')) as Json;
const ajv = new Ajv({ strict: false, validateFormats: false });
const active = (contract.components.schemas.LinkReadResponseV3.anyOf as Json[]).find(
  (state) => state.properties.state.const === 'active',
)!;
const byContract = ajv.compile(active);
const listed = ajv.compile(READ_LINK_TOOL.outputSchema);
const { version: _version, ...SCHEMA } = active.properties as Json;
const CARDS = SCHEMA.shown_answers.items.anyOf as Json[];
const words = (schema: Json): string[] =>
  ((schema.anyOf ?? [schema]) as Json[]).flatMap((s) => ('const' in s ? [s.const as string] : []));

const CODE = 'SyntheticLinkCode00001';
const AT = '2026-12-31T08:00:00.000Z';
let digests = 0;
/** One value by a schema of the contract, every member there; an array is given its items apart. */
function valueOf(schema: Json): any {
  if ('const' in schema) return schema.const;
  if (schema.anyOf) return valueOf(schema.anyOf[0]);
  if (schema.type === 'object')
    return Object.fromEntries(
      Object.entries((schema.properties ?? {}) as Json).map(([name, s]) => [name, valueOf(s)]),
    );
  if (schema.type === 'array') return [valueOf(schema.items)];
  if (schema.pattern?.includes('sha256')) return `sha256:${(++digests).toString(16).padStart(64, '0')}`;
  if (schema.format === 'date-time') return AT;
  return schema.type === 'string' ? 'text' : schema.type === 'boolean' ? true : (schema.minimum ?? 1);
}

/** Every entry the contract has for a card: each kind, and a gap in each of its words and a later one. */
const entriesOf = (card: Json): Json[] =>
  (card.properties.answers.items.anyOf as Json[]).flatMap((kind) =>
    kind.properties.gap
      ? [...words(kind.properties.gap), 'a_later_word'].map((gap) => ({ gap }))
      : [valueOf(kind)],
  );
/** Every card of the contract: each source, with every one of its entries alone, all together, and none. */
function cardsOf(): Json[] {
  return CARDS.flatMap((card) => {
    const source_kind = card.properties.source_kind.const as string;
    const one = card.properties.answers.maxItems === 1;
    const lists = [...entriesOf(card).map((entry) => [entry]), ...(one ? [] : [[], entriesOf(card)])];
    return lists.flatMap((answers) =>
      words(card.properties.status).map((status) => ({
        component: 0,
        filled_by: 'sess',
        source_kind,
        status,
        ...(card.properties.respondents
          ? {
              respondents: {
                max: answers.length + 1,
                started: answers.length,
                answered: answers.filter((a) => a.receipt_digest).length,
              },
            }
          : {}),
        answers,
      })),
    );
  });
}
/** Every statement of the contract on answering: each audience, each reason and a later one. */
const answerings = (SCHEMA.answering.anyOf as Json[]).flatMap((kind) =>
  words(kind.properties.shown_to).flatMap((shown_to) =>
    kind.properties.reason
      ? [...words(kind.properties.reason), 'a_later_word'].map((reason) => ({
          accepting: false,
          reason,
          shown_to,
        }))
      : [{ accepting: true, shown_to }],
  ),
);

/** A whole read of a page with this card on it, or none. */
function readOf(answering: Json, card?: Json): Json {
  const component = card && {
    type: 'answers',
    source_kind: card.source_kind,
    ...(card.respondents ? { respondents: card.respondents } : {}),
    answers: (card.answers as Json[]).map((a) =>
      a.gap ? { gap: a.gap } : { receipt_digest: a.receipt_digest },
    ),
  };
  return {
    version: 3,
    served_at: AT,
    state: 'active',
    surface_revision: 1,
    help: { what: 'w', answer: 'a', wait: 'x', keep: 'k', tools: 't', guide: 'g' },
    interaction: {
      mode: 'interactive',
      title: 'Synthetic',
      source: { kind: 'sess_surface', components: [component ?? { type: 'text', text: 'Synthetic.' }] },
      actions: [{ id: 'submit', label: 'Send', intent: 'submit' }],
      response_policy: 'first',
      ...(answering.shown_to === 'nobody' ? {} : { answers_shown_to: answering.shown_to }),
    },
    response_schema: { type: 'object', properties: {}, additionalProperties: false },
    answering,
    ...(card ? { shown_answers: [card] } : {}),
  };
}
/** Every read the contract has, of these statements and these cards: what it does not allow is left out. */
const cards = cardsOf();
const READS = answerings
  .flatMap((answering) => [readOf(answering), ...cards.map((card) => readOf(answering, card))])
  .filter((read) => byContract(read));
/** The result with a read's three members, as the tool returns them. */
const resultOf = ({ served_at, answering, shown_answers }: Json) => ({
  link: {
    state: 'active',
    revision: 1,
    actions: [],
    note: 'n',
    served_at,
    answering,
    ...(shown_answers ? { shown_answers } : {}),
  },
});
const said = (validate: ValidateFunction, value: unknown) =>
  validate(value) ? null : ajv.errorsText(validate.errors);

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('a read by Sess’s contract, for every known kind there is', () => {
  it('has each of them: both sources, every status, every entry, both answers to `accepting`', () => {
    const seen = new Set(
      READS.flatMap(({ answering, shown_answers = [] }) => [
        `accepting ${answering.accepting}`,
        `reason ${answering.reason}`,
        `shown_to ${answering.shown_to}`,
        ...(shown_answers as Json[]).flatMap(({ source_kind, status, answers }) => [
          `${source_kind} ${status}`,
          ...(answers as Json[]).map((a) => `${source_kind} entry ${a.status ?? `gap ${a.gap}`}`),
        ]),
      ]),
    );
    const gaps = ['pending', 'missing', 'withheld', 'this_exchange', 'a_later_word'];
    expect([...seen].sort()).toEqual(
      [
        ...['true', 'false'].map((v) => `accepting ${v}`),
        ...['undefined', 'shown_group_moved_on', 'shown_answer_unavailable', 'a_later_word'].map(
          (v) => `reason ${v}`,
        ),
        ...['nobody', 'group', 'anyone_sender_asks'].map((v) => `shown_to ${v}`),
        ...['event stands', 'event unavailable', 'ask stands', 'ask moved_on', 'ask unavailable'],
        ...['shown', 'unavailable'].flatMap((v) => [`event entry ${v}`, `ask entry ${v}`]),
        ...gaps.map((v) => `ask entry gap ${v}`),
      ].sort(),
    );
  });

  it('is read by the SDK as it is, and is a result of the exact schema and of the listed one', async () => {
    const sdk = (await import(/* @vite-ignore */ join(root, 'src/index.ts'))) as LinkSdk;
    const config = { allowInsecureLocalhost: false } as AdapterConfig;
    const links = sdkLinkOperations(config, sdk) as LinkOperations;
    for (const read of READS) {
      vi.stubGlobal('fetch', async () => Response.json(read));
      const view = await links.read(`https://sess.test/n/${CODE}`);
      expect(view.answering).toEqual(read.answering);
      expect(view.shownAnswers).toEqual(read.shown_answers);
      const result = resultOf({
        served_at: view.servedAt,
        answering: view.answering,
        shown_answers: view.shownAnswers,
      });
      expectExactResult('sess_read_link', result);
      expect(said(listed, result), JSON.stringify(result)).toBeNull();
    }
  });

  it('with a member less, or one of another kind, is refused by the list wherever the contract refuses it', () => {
    /** Every member any entry, card or statement has, with a value of the right type. */
    const entry = { ...valueOf(CARDS[0]!.properties.answers.items.anyOf[0]), gap: 'pending' } as Json;
    const respondents = { max: 9, started: 1, answered: 1 };
    const changes = (whole: Json, members: Json): Json[] => [
      ...Object.keys(whole).map((k) =>
        Object.fromEntries(Object.entries(whole).filter(([name]) => name !== k)),
      ),
      ...Object.entries(members)
        .filter(([k]) => !(k in whole))
        .map(([k, value]) => ({ ...whole, [k]: value })),
    ];
    let refused = 0;
    const check = (read: Json) => {
      // That a refusal's reason is one a card shown bears out is not the list's to hold: the SDK leaves
      // out a card it does not understand and keeps Sess's reason. So the reason is one that says none.
      const { reason } = read.answering;
      const allowed = byContract({
        ...read,
        answering: { ...read.answering, ...(reason ? { reason: 'a_later_word' } : {}) },
      });
      if (!allowed) refused++;
      expect(said(listed, resultOf(read)) === null, JSON.stringify(resultOf(read))).toBe(allowed);
    };
    for (const read of READS) {
      const { answering, shown_answers } = read;
      const [card] = (shown_answers ?? []) as Json[];
      // A page not accepting whose audience is not known here is a result, by the SDK's own word for it.
      for (const changed of changes(answering, { reason: 'later' }))
        if (changed.shown_to || changed.accepting) check({ ...read, answering: changed });
      if (!card) continue;
      for (const changed of [
        ...changes(card, { respondents }),
        ...['stands', 'moved_on', 'unavailable'].map((status) => ({ ...card, status })),
        ...(card.answers as Json[]).flatMap((a, i) =>
          changes(a, entry).map((other) => ({
            ...card,
            answers: (card.answers as Json[]).with(i, other),
          })),
        ),
      ])
        check({ ...read, shown_answers: [changed] });
    }
    expect(refused).toBeGreaterThan(1000);
  });
});
