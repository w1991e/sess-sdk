// What this SDK understands of a question is what the contract says one may hold: every member, every
// value and every kind there is understood, and one more of any of them is not.
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  answering,
  interaction,
  responseSchema,
  type Check,
  type Unclear,
} from '../../src/internal/known-page.js';

interface Schema {
  type?: string;
  const?: unknown;
  enum?: unknown[];
  anyOf?: Schema[];
  oneOf?: Schema[];
  properties?: Record<string, Schema>;
  required?: string[];
  additionalProperties?: boolean | Schema;
  items?: Schema;
  pattern?: string;
}
const contract = JSON.parse(readFileSync('contract/openapi.json', 'utf8'));
const v3 = contract.components.schemas.LinkReadResponseV3;
const active: Schema = (v3.anyOf ?? v3.oneOf).find((s: Schema) => s.properties!.state!.const === 'active');

const unclear = (check: Check, value: unknown): Unclear => {
  const found: Unclear = { unknown: [], wrong: [] };
  check(value, 'it', found);
  return found;
};
const CLEAR = { unknown: [], wrong: [] };

/** Values that between them use everything the schema names: each member, each word, each shape. */
function samples(schema: Schema): unknown[] {
  const shapes = schema.anyOf ?? schema.oneOf;
  if (shapes) return shapes.flatMap(samples);
  if ('const' in schema) return [schema.const];
  if (schema.enum) return schema.enum;
  if (schema.type === 'array') return [samples(schema.items!)];
  if (schema.type === 'object') {
    const members = Object.entries(schema.properties ?? {}).map(([k, s]) => [k, samples(s)] as const);
    if (typeof schema.additionalProperties === 'object')
      return [Object.fromEntries(samples(schema.additionalProperties).map((v, i) => [`k${i}`, v]))];
    // A JSON Schema, open in the contract.
    if (schema.additionalProperties === true) return [{ type: 'string' }];
    const most = Math.max(1, ...members.map(([, all]) => all.length));
    return Array.from({ length: most }, (_, i) =>
      Object.fromEntries(members.map(([k, all]) => [k, all[i % all.length]])),
    );
  }
  if (schema.type === 'boolean') return [true, false];
  if (schema.type === 'integer' || schema.type === 'number') return [1];
  if (schema.type === 'null') return [null];
  return [schema.pattern?.includes('sha256') ? `sha256:${'0'.repeat(64)}` : 'text'];
}
/** Each object in a value, with a way to give the whole value with that object changed. */
function* objects(value: unknown): Generator<Record<string, unknown>> {
  if (Array.isArray(value)) for (const v of value) yield* objects(v);
  else if (value !== null && typeof value === 'object') {
    yield value as Record<string, unknown>;
    for (const v of Object.values(value)) yield* objects(v);
  }
}

describe.each<[string, Check, Schema]>([
  ['interaction', interaction, active.properties!.interaction!],
  ['answering', answering, active.properties!.answering!],
])('%s', (_name, check, schema) => {
  const all = samples(schema);

  it('is understood in everything the contract names', () => {
    for (const value of all) expect(unclear(check, value)).toEqual(CLEAR);
  });

  it('is not understood with one more member anywhere, except where the sender names the members', () => {
    let tried = 0;
    for (const value of all)
      for (const part of objects(value)) {
        if ('k0' in part) continue;
        part.later = 1;
        expect(unclear(check, value).unknown.some((place) => place.endsWith('.later'))).toBe(true);
        delete part.later;
        tried++;
      }
    expect(tried).toBeGreaterThan(all.length - 1);
  });

  it('is not understood with another word where the contract lists them, or another type of value', () => {
    const lists = (s: Schema): unknown[] =>
      s.properties
        ? Object.entries(s.properties).flatMap(([k, m]) =>
            (m.anyOf ?? [m]).every((x) => 'const' in x) ? [k] : [],
          )
        : [];
    for (const name of lists(schema)) {
      const value = { ...(all[0] as Record<string, unknown>), [name as string]: 'later' };
      expect(unclear(check, value).unknown).toContain(`it.${name as string}`);
    }
    for (const name of Object.keys(schema.properties ?? {})) {
      const value = { ...(all[0] as Record<string, unknown>), [name]: Symbol('x') };
      expect(unclear(check, value).unknown.length).toBeGreaterThan(0);
    }
  });

  it('is missing something without a member the contract requires', () => {
    for (const s of schema.anyOf ?? [schema])
      for (const name of s.required!.filter((n) => n !== 'reason')) {
        const { [name]: _gone, ...rest } = samples(s)[0] as Record<string, unknown>;
        expect(unclear(check, rest).wrong).toEqual([`it.${name}`]);
      }
  });
});

describe('a response schema', () => {
  // Each keyword Sess writes one with: the root, each kind of field, and a list of items.
  const written = {
    $schema: 'https://json-schema.org/draft/2020-12/schema',
    type: 'object',
    properties: {
      text: { type: 'string', title: 't', description: 'd', minLength: 1, maxLength: 9 },
      choice: { type: 'string', enum: ['a', 'b'] },
      amount: { type: 'number', minimum: 0, exclusiveMaximum: 9.5 },
      count: { type: 'integer', exclusiveMinimum: 0, maximum: 9 },
      agree: { type: 'boolean', const: true },
      days: {
        type: 'array',
        items: { type: 'string', enum: ['m'] },
        minItems: 1,
        maxItems: 1,
        uniqueItems: true,
      },
      parts: {
        type: 'object',
        properties: {
          selected: {
            type: 'array',
            items: { type: 'integer', enum: [0, 1] },
            uniqueItems: true,
            maxItems: 2,
          },
          quantities: {
            type: 'array',
            prefixItems: [{ type: 'null' }, { type: 'integer', minimum: 0, maximum: 4 }],
            items: false,
            minItems: 2,
            maxItems: 2,
          },
        },
        required: ['selected', 'quantities'],
        additionalProperties: false,
      },
    },
    required: ['text', 'agree'],
    additionalProperties: false,
  };

  it('is understood in every keyword Sess writes', () => {
    expect(unclear(responseSchema, written)).toEqual(CLEAR);
  });

  it.each<[string, object, string]>([
    ['a keyword', { ...written, if: {} }, 'it.if'],
    ['a type', { type: 'date' }, 'it.type'],
    ['several types', { type: ['string', 'null'] }, 'it.type'],
    ['another dialect', { ...written, $schema: 'https://example.com/schema' }, 'it.$schema'],
    [
      'a keyword of a field',
      { type: 'object', properties: { secret: { type: 'string', format: 'uri' } } },
      'it.properties.*.format',
    ],
    ['a value of a keyword', { type: 'string', maxLength: 'long' }, 'it.maxLength'],
    ['a condition on items', { type: 'array', items: { type: 'string', pattern: 'x' } }, 'it.items.pattern'],
  ])('is not with %s, and no name the sender gave is repeated', (_what, schema, place) => {
    expect(unclear(responseSchema, schema)).toEqual({ unknown: [place], wrong: [] });
  });

  it('is missing something without its type', () => {
    expect(unclear(responseSchema, {})).toEqual({ unknown: [], wrong: ['it.type'] });
  });
});
