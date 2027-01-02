import { AdapterError, fallbackLabelMessage, lengthMessage } from './errors.js';
import { RECENT_MESSAGES } from './recent-words.js';
import { READ_LINK_MESSAGES } from './answer-words.js';

/**
 * Adapter policy limits. They are at or below the runtime's published contract limits and are
 * checked before any state write or network dispatch. Nothing is truncated: an oversized or
 * malformed request is rejected with a specific error instead.
 */
export const LIMITS = Object.freeze({
  argumentBytes: 40 * 1024,
  interactionBytes: 32 * 1024,
  depth: 8,
  components: 64,
  fields: 24,
  actions: 5,
  recordEntries: 50,
  optionLabels: 100,
  enumValues: 100,
  maxWaitMs: 45_000,
  maxRevision: 999_999_999,
});

/**
 * Sess's length limits for what a person reads, in Unicode code points: the runtime checks the
 * same numbers and never truncates. A value over its limit is refused with its field (a JSON
 * pointer), the limit, its length and the fix.
 */
export const TEXT_LIMITS = Object.freeze({
  title: 60,
  description: 200,
  heading: 40,
  text: 4000,
  label: 40,
  optionLabel: 30,
  help: 120,
  actionLabel: 16,
  recordLabel: 200,
  recordKey: 24,
  recordValue: 200,
  /** Not shown as written (enum values, a schema's own title): the earlier runtime bounds. */
  enumValue: 200,
  schemaTitle: 200,
  schemaDescription: 1000,
  /** A rating's end label (`rating.low`, `rating.high`; sess_ask `low`, `high`). */
  ratingLabel: 24,
});

/** A rating: an integer from 1 to its maximum, 2–10; sess_ask's default is 5 (five stars). */
export const RATING = Object.freeze({ min: 2, max: 10, default: 5 });

export const HANDLE_PATTERN = /^sh_[A-Za-z0-9_-]{22}$/;
export const EVENT_ID_PATTERN = /^evt_[0-9A-HJKMNP-TV-Z]{26}$/;
const ACTION_ID = /^[a-z][a-z0-9_]{0,31}$/;
const FIELD_NAME = /^[a-z][a-z0-9_]{0,63}$/;
const UNSAFE_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
// Plain text: no C0/C1 controls other than tab and newline, no bidi overrides.
const CONTROL = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f‪-‮⁦-⁩]/;

export type JsonValue = string | number | boolean | null | JsonValue[] | { [key: string]: JsonValue };
export type JsonObject = { [key: string]: JsonValue };

function invalid(path: string, problem: string): never {
  throw new AdapterError('INVALID_ARGUMENTS', `${path || 'arguments'}: ${problem}`);
}
/**
 * `interaction.actions[0].label` → `/interaction/actions/0/label`. A record key or option value
 * ends the pointer as Sess's does (RFC 6901 escaped), so the error names that exact entry.
 */
function pointer(path: string, key?: string): string {
  const base = `/${path
    .replace(/\[(\d+)\]/g, '.$1')
    .split('.')
    .join('/')}`;
  return key === undefined ? base : `${base}/${key.replace(/~/g, '~0').replace(/\//g, '~1')}`;
}
function tooLong(path: string, limit: number, length: number, key?: string): never {
  // Sess's own sentences, naming the pointer, the limit and the length; never the value.
  const field = pointer(path, key);
  throw new AdapterError('INVALID_ARGUMENTS', lengthMessage(field, limit, length), false, {
    field,
    limit,
    length,
  });
}
const codePoints = (value: string) => [...value].length;
function label(key: string): string {
  return /^[A-Za-z0-9_]{1,40}$/.test(key) ? key : '?';
}

/**
 * Structural JSON guard: plain data objects/arrays only, finite numbers, no unsafe or accessor
 * keys, bounded depth. Returns a detached deep copy so later code never sees caller-owned objects.
 */
export function plainJson(value: unknown, path: string, depth = 0): JsonValue {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return value;
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) invalid(path, 'numbers must be finite');
    return value;
  }
  if (typeof value !== 'object') return invalid(path, 'only JSON values are accepted');
  if (depth >= LIMITS.depth) invalid(path, `nesting exceeds ${LIMITS.depth} levels`);
  if (Array.isArray(value)) {
    if (Object.getPrototypeOf(value) !== Array.prototype) invalid(path, 'unsupported array');
    const out: JsonValue[] = [];
    for (let i = 0; i < value.length; i++) {
      const descriptor = Object.getOwnPropertyDescriptor(value, i);
      if (!descriptor || !('value' in descriptor)) invalid(`${path}[${i}]`, 'sparse or accessor element');
      out.push(plainJson(descriptor.value, `${path}[${i}]`, depth + 1));
    }
    return out;
  }
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) invalid(path, 'only plain objects are accepted');
  if (Object.getOwnPropertySymbols(value).length) invalid(path, 'symbol keys are not accepted');
  const out: JsonObject = Object.create(null) as JsonObject;
  for (const key of Object.getOwnPropertyNames(value)) {
    if (UNSAFE_KEYS.has(key)) invalid(path, `unsafe key "${label(key)}"`);
    const descriptor = Object.getOwnPropertyDescriptor(value, key)!;
    if (!('value' in descriptor) || !descriptor.enumerable) invalid(path, 'accessor or hidden property');
    out[key] = plainJson(descriptor.value, `${path}.${label(key)}`, depth + 1);
  }
  return Object.assign({}, out) as JsonObject;
}

/**
 * A detached copy of answer data, as plainJson checks it (plain values, finite numbers, bounded
 * depth) but without refusing any key: a person's answer keys are the question's field names, and
 * Sess allows `constructor` and `prototype`. Every object of the copy has no prototype, and each
 * key is defined as an own data property, so `__proto__`, `constructor` or `prototype` stay
 * ordinary keys: no prototype is ever set or reached, and nothing is polluted.
 */
export function answerData(value: unknown, path = 'data', depth = 0): JsonValue {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return value;
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) invalid(path, 'numbers must be finite');
    return value;
  }
  if (typeof value !== 'object') return invalid(path, 'only JSON values are accepted');
  if (depth >= LIMITS.depth) invalid(path, `nesting exceeds ${LIMITS.depth} levels`);
  if (Array.isArray(value)) {
    if (Object.getPrototypeOf(value) !== Array.prototype) invalid(path, 'unsupported array');
    const out: JsonValue[] = [];
    for (let i = 0; i < value.length; i++) {
      const descriptor = Object.getOwnPropertyDescriptor(value, i);
      if (!descriptor || !('value' in descriptor)) invalid(`${path}[${i}]`, 'sparse or accessor element');
      out.push(answerData(descriptor.value, `${path}[${i}]`, depth + 1));
    }
    return out;
  }
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) invalid(path, 'only plain objects are accepted');
  if (Object.getOwnPropertySymbols(value).length) invalid(path, 'symbol keys are not accepted');
  const out = Object.create(null) as JsonObject;
  for (const key of Object.getOwnPropertyNames(value)) {
    const descriptor = Object.getOwnPropertyDescriptor(value, key)!;
    if (!('value' in descriptor) || !descriptor.enumerable) invalid(path, 'accessor or hidden property');
    Object.defineProperty(out, key, {
      value: answerData(descriptor.value, `${path}.${label(key)}`, depth + 1),
      enumerable: true,
      writable: true,
      configurable: true,
    });
  }
  return out;
}

function bytes(value: unknown): number {
  return Buffer.byteLength(JSON.stringify(value), 'utf8');
}

function object(value: JsonValue | undefined, path: string): JsonObject {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return invalid(path, 'must be an object');
  return value;
}
function closed(
  value: JsonObject,
  path: string,
  allowed: readonly string[],
  required: readonly string[],
): void {
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) invalid(path, `unknown property "${label(key)}"`);
  }
  for (const key of required) if (!(key in value)) invalid(path, `missing required property "${key}"`);
}
function text(
  value: JsonValue | undefined,
  path: string,
  max: number,
  min = 1,
  nonBlank = true,
  key?: string,
): string {
  if (typeof value !== 'string') return invalid(path, 'must be a string');
  // Counted in Unicode code points, as Sess counts them.
  const length = codePoints(value);
  if (length > max) tooLong(path, max, length, key);
  if (length < min) invalid(path, `length must be ${min}..${max}`);
  if (nonBlank && min > 0 && !/\S/.test(value)) invalid(path, 'must not be blank');
  if (CONTROL.test(value)) invalid(path, 'contains control or bidirectional override characters');
  return value;
}
function integer(value: JsonValue | undefined, path: string, min: number, max: number): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min || value > max)
    return invalid(path, `must be an integer from ${min} to ${max}`);
  return value;
}
function pattern(value: JsonValue | undefined, path: string, regex: RegExp): string {
  if (typeof value !== 'string' || !regex.test(value)) return invalid(path, 'has an invalid format');
  return value;
}

const SCHEMA_KEYS = [
  'type',
  'title',
  'description',
  'minLength',
  'maxLength',
  'enum',
  'minimum',
  'maximum',
  'exclusiveMinimum',
  'exclusiveMaximum',
  'items',
  'minItems',
  'maxItems',
  'uniqueItems',
] as const;

function fieldSchema(value: JsonValue | undefined, path: string): void {
  const schema = object(value, path);
  closed(schema, path, SCHEMA_KEYS, ['type']);
  if (!['string', 'number', 'integer', 'boolean', 'array'].includes(schema.type as string))
    invalid(`${path}.type`, 'must be string, number, integer, boolean or array');
  if (schema.title !== undefined) text(schema.title, `${path}.title`, TEXT_LIMITS.schemaTitle);
  if (schema.description !== undefined)
    text(schema.description, `${path}.description`, TEXT_LIMITS.schemaDescription, 0);
  if (schema.enum !== undefined) {
    if (!Array.isArray(schema.enum) || schema.enum.length < 1 || schema.enum.length > LIMITS.enumValues)
      invalid(`${path}.enum`, `must list 1..${LIMITS.enumValues} values`);
    schema.enum.forEach((item, i) => text(item, `${path}.enum[${i}]`, TEXT_LIMITS.enumValue));
  }
  for (const key of ['minLength', 'maxLength', 'minItems', 'maxItems'] as const) {
    if (schema[key] !== undefined) integer(schema[key], `${path}.${key}`, 0, 100_000);
  }
  for (const key of ['minimum', 'maximum', 'exclusiveMinimum', 'exclusiveMaximum'] as const) {
    if (schema[key] !== undefined && typeof schema[key] !== 'number')
      invalid(`${path}.${key}`, 'must be a number');
  }
  if (schema.uniqueItems !== undefined && schema.uniqueItems !== true)
    invalid(`${path}.uniqueItems`, 'must be true');
  if (schema.items !== undefined) {
    const items = object(schema.items, `${path}.items`);
    closed(items, `${path}.items`, ['type', 'enum'], ['type', 'enum']);
    if (items.type !== 'string') invalid(`${path}.items.type`, 'must be string');
    if (!Array.isArray(items.enum) || items.enum.length < 1 || items.enum.length > LIMITS.enumValues)
      invalid(`${path}.items.enum`, `must list 1..${LIMITS.enumValues} values`);
    items.enum.forEach((item, i) => text(item, `${path}.items.enum[${i}]`, TEXT_LIMITS.enumValue));
  }
}

function component(value: JsonValue, path: string, names: Set<string>): boolean {
  const c = object(value, path);
  switch (c.type) {
    case 'heading':
      closed(c, path, ['type', 'text'], ['type', 'text']);
      text(c.text, `${path}.text`, TEXT_LIMITS.heading);
      return false;
    case 'text':
      closed(c, path, ['type', 'text'], ['type', 'text']);
      text(c.text, `${path}.text`, TEXT_LIMITS.text, 1, false);
      return false;
    case 'record': {
      closed(c, path, ['type', 'label', 'fields'], ['type', 'fields']);
      if (c.label !== undefined) text(c.label, `${path}.label`, TEXT_LIMITS.recordLabel);
      const fields = object(c.fields, `${path}.fields`);
      const keys = Object.keys(fields);
      if (keys.length < 1 || keys.length > LIMITS.recordEntries)
        invalid(`${path}.fields`, `must have 1..${LIMITS.recordEntries} entries`);
      for (const key of keys) {
        // As Sess does, a too-long key or value is named by a pointer ending with that key.
        text(key, `${path}.fields`, TEXT_LIMITS.recordKey, 1, true, key);
        const entry = fields[key];
        if (entry !== null && typeof entry === 'object')
          invalid(`${path}.fields`, 'values must be primitive');
        if (typeof entry === 'string') text(entry, `${path}.fields`, TEXT_LIMITS.recordValue, 0, true, key);
      }
      return false;
    }
    case 'field': {
      closed(
        c,
        path,
        [
          'type',
          'name',
          'label',
          'description',
          'required',
          'multiline',
          'option_labels',
          'rating',
          'schema',
          'value',
        ],
        ['type', 'name', 'label', 'schema'],
      );
      const name = pattern(c.name, `${path}.name`, FIELD_NAME);
      // The name becomes a key of the submitted data object; reserved object keys are refused.
      if (UNSAFE_KEYS.has(name)) invalid(`${path}.name`, `"${name}" is a reserved name`);
      if (names.has(name)) invalid(`${path}.name`, 'duplicates another field name');
      names.add(name);
      text(c.label, `${path}.label`, TEXT_LIMITS.label);
      if (c.description !== undefined) text(c.description, `${path}.description`, TEXT_LIMITS.help, 0);
      for (const key of ['required', 'multiline'] as const) {
        if (c[key] !== undefined && typeof c[key] !== 'boolean')
          invalid(`${path}.${key}`, 'must be a boolean');
      }
      if (c.option_labels !== undefined) {
        const labels = object(c.option_labels, `${path}.option_labels`);
        const keys = Object.keys(labels);
        if (keys.length > LIMITS.optionLabels)
          invalid(`${path}.option_labels`, `must have at most ${LIMITS.optionLabels} entries`);
        for (const key of keys) {
          text(key, `${path}.option_labels`, TEXT_LIMITS.enumValue);
          text(labels[key], `${path}.option_labels`, TEXT_LIMITS.optionLabel, 1, true, key);
        }
      }
      fieldSchema(c.schema, `${path}.schema`);
      if (c.rating !== undefined) ratingField(c, path);
      effectiveOptionLabels(c, path);
      if (c.value !== undefined) {
        const v = c.value;
        if (Array.isArray(v)) v.forEach((item, i) => text(item, `${path}.value[${i}]`, 200));
        else if (v === null || typeof v === 'object')
          invalid(`${path}.value`, 'must be a primitive or string list');
        else if (typeof v === 'string') text(v, `${path}.value`, 100_000, 0);
      }
      return true;
    }
    default:
      return invalid(`${path}.type`, 'must be heading, text, record or field');
  }
}

/**
 * A rating (Sess's `rating` field): end labels `low` and `high`, each a shown text of at most 24,
 * and the schema exactly `{type: integer, minimum: 1, maximum: N}` with N from 2 to 10 (title and
 * description allowed), as Sess checks it.
 */
function ratingField(c: JsonObject, path: string): void {
  const rating = object(c.rating, `${path}.rating`);
  closed(rating, `${path}.rating`, ['low', 'high'], []);
  for (const end of ['low', 'high'] as const)
    if (rating[end] !== undefined) text(rating[end], `${path}.rating.${end}`, TEXT_LIMITS.ratingLabel);
  const schema = c.schema as JsonObject;
  const max = schema.maximum;
  if (
    Object.keys(schema).some((k) => !['type', 'minimum', 'maximum', 'title', 'description'].includes(k)) ||
    schema.type !== 'integer' ||
    schema.minimum !== 1 ||
    typeof max !== 'number' ||
    !Number.isInteger(max) ||
    max < RATING.min ||
    max > RATING.max
  )
    invalid(
      `${path}.schema`,
      `must be exactly {"type": "integer", "minimum": 1, "maximum": N} for a rating, with N from ${RATING.min} to ${RATING.max}`,
    );
  // The proposed value is one of the choices, as Sess checks it against the field schema.
  if (c.value !== undefined && !onScale(c.value, max))
    invalid(`${path}.value`, 'the proposed value is not valid against the field schema');
}

/** A rating's value: a whole number from 1 to the scale's maximum. */
const onScale = (value: JsonValue, max: number) =>
  typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= max;

/**
 * The words shown for each choice are its `option_labels` entry, otherwise the enum ID itself.
 * An ID without a label is therefore held to the option-label limit and named at its enum entry
 * (`/…/schema/enum/1` or `/…/schema/items/enum/1`); a long opaque ID with a short label stays legal
 * (IDs keep their own 200 bound). Explicit labels are checked above.
 */
function effectiveOptionLabels(c: JsonObject, path: string): void {
  const schema = c.schema as JsonObject;
  const items = schema.items as JsonObject | undefined;
  const [ids, at] = Array.isArray(schema.enum)
    ? [schema.enum, `${path}.schema.enum`]
    : Array.isArray(items?.enum)
      ? [items.enum, `${path}.schema.items.enum`]
      : [[], ''];
  const labels = (c.option_labels ?? {}) as JsonObject;
  ids.forEach((id, i) => {
    if (typeof id !== 'string' || Object.hasOwn(labels, id)) return;
    const length = codePoints(id);
    if (length > TEXT_LIMITS.optionLabel) {
      const field = pointer(`${at}[${i}]`);
      const limit = TEXT_LIMITS.optionLabel;
      throw new AdapterError('INVALID_ARGUMENTS', fallbackLabelMessage(field, limit, length), false, {
        field,
        limit,
        length,
      });
    }
  });
}

/** A closed check of the supported interactive Surface shape. The runtime still validates it. */
export function validateInteraction(value: JsonValue | undefined, path = 'interaction'): JsonObject {
  const interaction = object(value, path);
  if (bytes(interaction) > LIMITS.interactionBytes)
    invalid(path, `serialized size exceeds ${LIMITS.interactionBytes} bytes`);
  closed(
    interaction,
    path,
    ['mode', 'title', 'description', 'source', 'actions', 'response_policy'],
    ['mode', 'title', 'source', 'actions'],
  );
  if (interaction.mode !== 'interactive') invalid(`${path}.mode`, 'must be "interactive"');
  text(interaction.title, `${path}.title`, TEXT_LIMITS.title);
  if (interaction.description !== undefined)
    text(interaction.description, `${path}.description`, TEXT_LIMITS.description, 0);
  if (interaction.response_policy !== undefined && interaction.response_policy !== 'first')
    invalid(`${path}.response_policy`, 'must be "first"');
  const source = object(interaction.source, `${path}.source`);
  closed(source, `${path}.source`, ['kind', 'components'], ['kind', 'components']);
  if (source.kind !== 'sess_surface') invalid(`${path}.source.kind`, 'must be "sess_surface"');
  const components = source.components;
  if (!Array.isArray(components) || components.length < 1 || components.length > LIMITS.components)
    invalid(`${path}.source.components`, `must contain 1..${LIMITS.components} components`);
  const names = new Set<string>();
  let fields = 0;
  components.forEach((c, i) => {
    if (component(c, `${path}.source.components[${i}]`, names)) fields++;
  });
  if (fields > LIMITS.fields) invalid(`${path}.source.components`, `at most ${LIMITS.fields} fields`);
  const actions = interaction.actions;
  if (!Array.isArray(actions) || actions.length < 1 || actions.length > LIMITS.actions)
    invalid(`${path}.actions`, `must contain 1..${LIMITS.actions} actions`);
  const ids = new Set<string>();
  actions.forEach((a, i) => {
    const action = object(a, `${path}.actions[${i}]`);
    closed(action, `${path}.actions[${i}]`, ['id', 'label', 'intent'], ['id', 'label']);
    const id = pattern(action.id, `${path}.actions[${i}].id`, ACTION_ID);
    if (ids.has(id)) invalid(`${path}.actions[${i}].id`, 'duplicates another action');
    ids.add(id);
    text(action.label, `${path}.actions[${i}].label`, TEXT_LIMITS.actionLabel);
    if (
      action.intent !== undefined &&
      !['submit', 'continue', 'approve', 'reject', 'request_change'].includes(action.intent as string)
    )
      invalid(`${path}.actions[${i}].intent`, 'is not a supported intent');
  });
  return interaction;
}

function args(raw: unknown, allowed: readonly string[], required: readonly string[]): JsonObject {
  if (raw === undefined) raw = {};
  const value = plainJson(raw, '');
  const top = object(value, 'arguments');
  if (bytes(top) > LIMITS.argumentBytes)
    invalid('arguments', `serialized size exceeds ${LIMITS.argumentBytes} bytes`);
  closed(top, 'arguments', allowed, required);
  return top;
}

export interface RequestArgs {
  interaction: JsonObject;
  /** Advanced: the link lifetime in seconds (from 30; the plan's ceiling is checked by Sess). */
  expiresIn?: number;
  /**
   * sess_ask with `respondents` (a Sess Ask): the create body's members besides
   * `interaction`, exactly as given (Sess applies the defaults), and the checked arguments, which
   * the SDK's `sess.ask` takes as they are. `surface` is round one exactly as each respondent's
   * Session stores it (Sess's "Your name" field added when `name` is true, response policy
   * `first`): every released answer must be bound to it.
   */
  ask?: { body: AskBody; input: JsonObject; surface: JsonObject };
}

/** The most characters a respondent's name may have in a new group. */
export const RESPONDENT_NAME_MAX = 40;
/** Sess's respondent name field (`respondents.name: true`), exactly as the runtime adds it. */
const NAME_FIELD: JsonObject = {
  type: 'field',
  name: 'name',
  label: 'Your name',
  required: true,
  schema: { type: 'string', minLength: 1, maxLength: RESPONDENT_NAME_MAX },
};
/** Round one as a respondent's Session stores it: the name field before the first field, when asked. */
function askSurface(interaction: JsonObject, named: boolean): JsonObject {
  const source = interaction.source as JsonObject;
  const components = [...(source.components as JsonObject[])];
  if (named) {
    const at = components.findIndex((c) => c.type === 'field');
    components.splice(at < 0 ? components.length : at, 0, structuredClone(NAME_FIELD));
  }
  return { ...interaction, source: { ...source, components }, response_policy: 'first' };
}
export interface AskBody {
  respondents: { max: number; name?: boolean };
  expires_in?: number;
  respondent_expires_in?: number;
}

/** The shortest link lifetime Sess accepts, in seconds. */
export const LINK_LIFETIME_FLOOR_SECONDS = 30;
/** The fewest respondents an Ask takes; the most is the plan's active-Session limit, checked by Sess. */
export const RESPONDENTS_FLOOR = 2;

function seconds(value: JsonValue | undefined, path: string): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < LINK_LIFETIME_FLOOR_SECONDS)
    invalid(path, `must be a whole number of seconds, at least ${LINK_LIFETIME_FLOOR_SECONDS}`);
  return value;
}
function linkLifetime(value: JsonValue | undefined): { expiresIn?: number } {
  const expiresIn = seconds(value, 'expires_in');
  return expiresIn === undefined ? {} : { expiresIn };
}
/** sess_ask's `respondents`: the floors here, every ceiling by Sess (the same checks as sess.ask). */
function respondents(value: JsonValue | undefined, fields: readonly JsonObject[]): AskBody {
  const r = object(value, 'respondents');
  closed(r, 'respondents', ['max', 'name', 'expires_in', 'respondent_expires_in'], ['max']);
  if (typeof r.max !== 'number' || !Number.isSafeInteger(r.max) || r.max < RESPONDENTS_FLOOR)
    invalid('respondents.max', `must be a whole number, at least ${RESPONDENTS_FLOOR}`);
  if (r.name !== undefined && typeof r.name !== 'boolean') invalid('respondents.name', 'must be a boolean');
  if (r.name === true && fields.some((f) => f.name === 'name'))
    invalid('respondents.name', 'adds a field named "name"; rename the field that has it');
  const expiresIn = seconds(r.expires_in, 'respondents.expires_in');
  const respondentExpiresIn = seconds(r.respondent_expires_in, 'respondents.respondent_expires_in');
  return {
    respondents: { max: r.max, ...(r.name !== undefined ? { name: r.name } : {}) },
    ...(expiresIn !== undefined ? { expires_in: expiresIn } : {}),
    ...(respondentExpiresIn !== undefined ? { respondent_expires_in: respondentExpiresIn } : {}),
  };
}
export interface ResponseArgs {
  handle: string;
  revision: number;
  waitMs?: number;
}
export interface PublishArgs {
  handle: string;
  expectedRevision: number;
  responseEventId: string;
  interaction: JsonObject;
}
export interface CompleteArgs {
  handle: string;
  expectedRevision: number;
  responseEventId: string;
  /** sess_complete only: the agent's one short result, checked against Sess's limits. */
  result?: JsonObject;
}

/**
 * Sess's limits for the agent's result on completion (the contract's
 * CompleteSessionRequest), in Unicode code points. Sess checks the same numbers and never
 * truncates; it refuses nothing else in the strings (spaces and line breaks are shown as sent).
 */
export const AGENT_RESULT_LIMITS = Object.freeze({
  title: 60,
  text: 280,
  rows: 8,
  rowLabel: 24,
  rowValue: 200,
});

/** One result string: a string with a character that is not white space, within its limit. */
function resultText(value: JsonValue | undefined, path: string, max: number): string {
  if (typeof value !== 'string') return invalid(path, 'must be a string');
  const length = codePoints(value);
  if (length > max) tooLong(path, max, length);
  if (!/\S/.test(value)) invalid(path, 'must not be blank');
  return value;
}

/** The result as Sess's contract takes it: a title, and optionally a text, rows or both. */
function agentResult(value: JsonValue | undefined): JsonObject {
  const r = object(value, 'result');
  closed(r, 'result', ['title', 'text', 'rows'], ['title']);
  const L = AGENT_RESULT_LIMITS;
  const out: JsonObject = { title: resultText(r.title, 'result.title', L.title) };
  if (r.text !== undefined) out.text = resultText(r.text, 'result.text', L.text);
  if (r.rows !== undefined) {
    if (!Array.isArray(r.rows)) invalid('result.rows', 'must be an array');
    const rows = r.rows as JsonValue[];
    if (rows.length > L.rows) tooLong('result.rows', L.rows, rows.length);
    if (rows.length === 0) invalid('result.rows', 'must have at least 1 row; leave rows out instead');
    out.rows = rows.map((item, i) => {
      const row = object(item, `result.rows[${i}]`);
      closed(row, `result.rows[${i}]`, ['label', 'value'], ['label', 'value']);
      return {
        label: resultText(row.label, `result.rows[${i}].label`, L.rowLabel),
        value: resultText(row.value, `result.rows[${i}].value`, L.rowValue),
      };
    });
  }
  return out;
}

/**
 * A result card Sess returned, checked against the same limits and closed shape as one this server
 * sends: a plain copy of its members alone, or undefined when it is not one.
 */
export function returnedAgentResult(value: unknown): JsonObject | undefined {
  try {
    return agentResult(value as JsonValue);
  } catch {
    return undefined;
  }
}

export function parseRequestArgs(raw: unknown): RequestArgs {
  const a = args(raw, ['interaction', 'expires_in'], ['interaction']);
  return { interaction: validateInteraction(a.interaction), ...linkLifetime(a.expires_in) };
}
export function parseResponseArgs(raw: unknown): ResponseArgs {
  const a = args(raw, ['handle', 'revision', 'wait_ms'], ['handle', 'revision']);
  return {
    handle: pattern(a.handle, 'handle', HANDLE_PATTERN),
    revision: integer(a.revision, 'revision', 1, LIMITS.maxRevision),
    ...(a.wait_ms !== undefined ? { waitMs: integer(a.wait_ms, 'wait_ms', 0, LIMITS.maxWaitMs) } : {}),
  };
}

/** An inbox's ID (`tgt_…`) or its name: Sess judges the name; one path segment, nothing else. */
export const INBOX_SELECTOR_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;
/** One name to check: printable, without a space or a comma (Sess separates names with commas). */
export const CHECKED_NAME_PATTERN = /^[\x21-\x2b\x2d-\x7e]{1,64}$/;
/** The inbox's limits on the connector (the API's own bounds). */
export const INBOX_LIMITS = Object.freeze({ checkNames: 5, eventIds: 100, name: 64 });

/** sess_response's inbox selector: one inbox's answers, the workspace's inboxes, or a name check. */
export type InboxQueryArgs =
  | { kind: 'inbox'; inbox: string; view: 'unread' | 'all'; cursor?: string }
  | { kind: 'list'; cursor?: string }
  | { kind: 'names'; names: string[] };

const CURSOR_PATTERN = /^[\x21-\x7e]{1,200}$/;

/**
 * A position in a store's recent-work order: a record's creation time, ISO 8601 in UTC with up to
 * microseconds (a hosted row's own precision), and its handle. It carries no authority: a store
 * applies its own binding to every page, so a position only places the page within the caller's
 * own records.
 */
export interface RecentPosition {
  createdAt: string;
  handle: string;
}
/** ISO 8601 UTC with up to microseconds, as a recent-work listing gives creation times. */
export const RECENT_TIME = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:\.(\d{1,6}))?Z$/;

/**
 * The sort key of a recent-work time: the time with its fraction padded to microseconds, so that
 * text order is time order; undefined when it is not such a time (or not a real instant).
 */
export function recentTimeKey(value: unknown): string | undefined {
  if (typeof value !== 'string' || value.length > 40) return undefined;
  const m = RECENT_TIME.exec(value);
  if (!m) return undefined;
  const ms = Date.parse(value);
  if (!Number.isFinite(ms) || new Date(ms).toISOString().slice(0, 19) !== m[1]) return undefined;
  return `${m[1]}.${(m[2] ?? '').padEnd(6, '0')}`;
}

/** True when `value` is a well-formed recent-work position. */
export function isRecentPosition(value: unknown): value is RecentPosition {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const p = value as Record<string, unknown>;
  return (
    Object.keys(p).length === 2 &&
    recentTimeKey(p.createdAt) !== undefined &&
    typeof p.handle === 'string' &&
    HANDLE_PATTERN.test(p.handle)
  );
}

const RECENT_CURSOR_PREFIX = 'r1.';
/** The opaque cursor a recent-work page returns: a version, then the position, base64url. */
export function encodeRecentCursor(position: RecentPosition): string {
  const body = JSON.stringify({ t: position.createdAt, h: position.handle });
  return `${RECENT_CURSOR_PREFIX}${Buffer.from(body, 'utf8').toString('base64url')}`;
}
/** The position in a cursor from encodeRecentCursor, or undefined for anything else. */
export function decodeRecentCursor(cursor: string): RecentPosition | undefined {
  if (!cursor.startsWith(RECENT_CURSOR_PREFIX)) return undefined;
  const body = cursor.slice(RECENT_CURSOR_PREFIX.length);
  if (!/^[A-Za-z0-9_-]+$/.test(body)) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
  } catch {
    return undefined;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return undefined;
  const { t, h, ...rest } = parsed as Record<string, unknown>;
  if (Object.keys(rest).length > 0) return undefined;
  const position = { createdAt: t, handle: h };
  if (!isRecentPosition(position)) return undefined;
  // One spelling per position: a re-encoded cursor is the same text.
  return encodeRecentCursor(position) === cursor ? position : undefined;
}

/** sess_response's `recent` selector: the first page, or the page after a returned cursor. */
export interface RecentQueryArgs {
  kind: 'recent';
  before?: RecentPosition;
}

/** sess_response's `status`: progress of the exchange or group behind a handle, without its answers. */
export interface StatusQueryArgs {
  kind: 'status';
  handle: string;
}
/** sess_response's `status` with `inbox`: whether an answer waits there, without reading one. */
export interface InboxStatusArgs {
  kind: 'inbox_status';
  inbox: string;
}

/** sess_response's `session_id`: one respondent of the group behind a handle, at one revision. */
export interface RespondentQueryArgs {
  kind: 'respondent';
  handle: string;
  sessionId: string;
  revision: number;
}
/** A respondent's session_id, as a group's results give it. */
export const RESPONDENT_ID_PATTERN = /^ses_[0-9A-HJKMNP-TV-Z]{26}$/;

/**
 * sess_response's arguments: a handle and revision (as before), or exactly one selector: `inbox`
 * (with `view` and `cursor`), `list_inboxes` (with `cursor`), `check_names` or `recent` (with
 * `cursor`). Never both. `status` goes with a handle alone, `session_id` with a handle and revision.
 */
export function parseResponseQuery(
  raw: unknown,
): ResponseArgs | InboxQueryArgs | RecentQueryArgs | StatusQueryArgs | InboxStatusArgs | RespondentQueryArgs {
  const a = args(
    raw,
    [
      'handle',
      'revision',
      'wait_ms',
      'inbox',
      'list_inboxes',
      'view',
      'cursor',
      'check_names',
      'recent',
      'status',
      'session_id',
    ],
    [],
  );
  if (a.status !== undefined) {
    if (a.status !== true) invalid('status', 'must be true');
    const of = a.handle === undefined && a.inbox !== undefined ? 'inbox' : 'handle';
    for (const key of Object.keys(a))
      if (key !== 'status' && key !== of) invalid('arguments', `leave out ${key} with status`);
    if (of === 'inbox')
      return { kind: 'inbox_status', inbox: pattern(a.inbox, 'inbox', INBOX_SELECTOR_PATTERN) };
    return { kind: 'status', handle: pattern(a.handle, 'handle', HANDLE_PATTERN) };
  }
  if (a.session_id !== undefined) {
    for (const key of Object.keys(a))
      if (!['session_id', 'handle', 'revision'].includes(key))
        invalid('arguments', `leave out ${key} with session_id`);
    return {
      kind: 'respondent',
      handle: pattern(a.handle, 'handle', HANDLE_PATTERN),
      sessionId: pattern(a.session_id, 'session_id', RESPONDENT_ID_PATTERN),
      revision: integer(a.revision, 'revision', 1, LIMITS.maxRevision),
    };
  }
  const selectors = ['inbox', 'list_inboxes', 'check_names', 'recent'].filter((k) => a[k] !== undefined);
  if (selectors.length === 0) {
    if (a.view !== undefined || a.cursor !== undefined)
      invalid('arguments', 'view and cursor go with inbox, list_inboxes or recent');
    return parseResponseArgs(a);
  }
  if (selectors.length > 1) invalid('arguments', `pass one of ${selectors.join(', ')}, not both`);
  for (const key of ['handle', 'revision', 'wait_ms'])
    if (a[key] !== undefined) invalid('arguments', `leave out ${key} with ${selectors[0]}`);
  const cursor = a.cursor === undefined ? {} : { cursor: pattern(a.cursor, 'cursor', CURSOR_PATTERN) };
  if (a.inbox !== undefined) {
    const view = a.view === undefined ? 'unread' : a.view;
    if (view !== 'unread' && view !== 'all') invalid('view', 'must be unread or all');
    return {
      kind: 'inbox',
      inbox: pattern(a.inbox, 'inbox', INBOX_SELECTOR_PATTERN),
      view: view as 'unread' | 'all',
      ...cursor,
    };
  }
  if (a.view !== undefined) invalid('view', 'goes with inbox');
  if (a.recent !== undefined) {
    if (a.recent !== true) invalid('recent', 'must be true');
    if (a.cursor === undefined) return { kind: 'recent' };
    const before = decodeRecentCursor(cursor.cursor!);
    if (!before) throw new AdapterError('INVALID_ARGUMENTS', RECENT_MESSAGES.badCursor);
    return { kind: 'recent', before };
  }
  if (a.list_inboxes !== undefined) {
    if (a.list_inboxes !== true) invalid('list_inboxes', 'must be true');
    return { kind: 'list', ...cursor };
  }
  if (a.cursor !== undefined) invalid('cursor', 'goes with inbox, list_inboxes or recent');
  const names = a.check_names;
  if (!Array.isArray(names) || names.length < 1 || names.length > INBOX_LIMITS.checkNames)
    invalid('check_names', `must hold 1 to ${INBOX_LIMITS.checkNames} names`);
  return {
    kind: 'names',
    names: names.map((n, i) => pattern(n, `check_names[${i}]`, CHECKED_NAME_PATTERN)),
  };
}

/** sess_inbox: one action on one inbox, named by its ID or its name. */
export type InboxArgs =
  | {
      action: 'create';
      name: string;
      /** The question in sess_ask's shape, checked as sess_ask checks it; the SDK takes it as is. */
      input: JsonObject;
      /** The interaction it compiles to: the inbox's one immutable question. */
      interaction: JsonObject;
      shared?: boolean;
    }
  | { action: 'share' | 'pause' | 'retire'; name: string }
  | { action: 'mark_read'; name: string; eventIds: string[] };

export const INBOX_ACTIONS = ['create', 'share', 'pause', 'retire', 'mark_read'] as const;
const QUESTION_KEYS = ['question', 'details', 'fields', 'submit_label'];

/** sess_inbox's arguments: each action takes only its own fields; create's question as sess_ask's. */
export function parseInboxArgs(raw: unknown): InboxArgs {
  const a = args(raw, ['action', 'name', 'shared', 'event_ids', ...QUESTION_KEYS], ['action', 'name']);
  const action = a.action;
  if (typeof action !== 'string' || !(INBOX_ACTIONS as readonly string[]).includes(action))
    invalid('action', `must be one of ${INBOX_ACTIONS.join(', ')}`);
  const name = pattern(a.name, 'name', INBOX_SELECTOR_PATTERN);
  const only = (allowed: readonly string[]) => {
    for (const key of Object.keys(a))
      if (key !== 'action' && key !== 'name' && !allowed.includes(key))
        invalid(key, `does not go with ${String(action)}`);
  };
  if (action === 'create') {
    only([...QUESTION_KEYS, 'shared']);
    if (a.shared !== undefined && typeof a.shared !== 'boolean') invalid('shared', 'must be a boolean');
    for (const key of ['question', 'fields'])
      if (a[key] === undefined) invalid('arguments', `missing required property "${key}" for create`);
    const question: JsonObject = {};
    for (const key of QUESTION_KEYS) if (a[key] !== undefined) question[key] = a[key];
    // Exactly sess_ask's checks and limits; its empty options are dropped on `question` itself.
    const checked = parseAskArgs(question);
    return {
      action: 'create',
      name,
      input: question,
      interaction: checked.interaction,
      ...(a.shared !== undefined ? { shared: a.shared as boolean } : {}),
    };
  }
  if (action === 'mark_read') {
    only(['event_ids']);
    const ids = a.event_ids;
    if (!Array.isArray(ids) || ids.length < 1 || ids.length > INBOX_LIMITS.eventIds)
      invalid('event_ids', `must hold 1 to ${INBOX_LIMITS.eventIds} event IDs`);
    const eventIds = ids.map((id, i) => pattern(id, `event_ids[${i}]`, EVENT_ID_PATTERN));
    if (new Set(eventIds).size !== eventIds.length) invalid('event_ids', 'names one event ID twice');
    return { action: 'mark_read', name, eventIds };
  }
  only([]);
  return { action: action as 'share' | 'pause' | 'retire', name };
}

export function parsePublishArgs(raw: unknown): PublishArgs {
  const a = args(
    raw,
    ['handle', 'expected_revision', 'response_event_id', 'interaction'],
    ['handle', 'expected_revision', 'response_event_id', 'interaction'],
  );
  return {
    handle: pattern(a.handle, 'handle', HANDLE_PATTERN),
    expectedRevision: integer(a.expected_revision, 'expected_revision', 1, LIMITS.maxRevision),
    responseEventId: pattern(a.response_event_id, 'response_event_id', EVENT_ID_PATTERN),
    interaction: validateInteraction(a.interaction),
  };
}
/**
 * sess_complete with `close_group`: the whole group of an Ask (sess_ask with respondents) closed
 * early, by its handle only. The handle is resolved to its Ask through this connection's own store;
 * a raw Ask ID is never taken.
 */
export interface CloseGroupArgs {
  kind: 'close_group';
  handle: string;
}

/** The private exchange's arguments, which close_group never goes with. */
const PRIVATE_COMPLETE_KEYS = ['expected_revision', 'response_event_id', 'result'] as const;

/**
 * sess_complete: the private exchange's completion, exactly as before, or with `close_group: true`
 * the explicit early close of a group Ask by its handle. The two are never mixed.
 */
export function parseCompleteToolArgs(raw: unknown): CompleteArgs | CloseGroupArgs {
  if (raw !== null && typeof raw === 'object' && !Array.isArray(raw) && Object.hasOwn(raw, 'close_group')) {
    const given = raw as Record<string, unknown>;
    for (const key of PRIVATE_COMPLETE_KEYS)
      if (given[key] !== undefined)
        invalid(
          key,
          'does not go with close_group: closing a group takes only its handle. To finish one person’s exchange, leave out close_group',
        );
    const a = args(raw, ['handle', 'close_group'], ['handle', 'close_group']);
    if (a.close_group !== true) invalid('close_group', 'must be true');
    return { kind: 'close_group', handle: pattern(a.handle, 'handle', HANDLE_PATTERN) };
  }
  return parseCompleteArgs(raw);
}

/** The private exchange's completion, unchanged: its three arguments required, the optional result. */
export function parseCompleteArgs(raw: unknown): CompleteArgs {
  const a = args(
    raw,
    ['handle', 'expected_revision', 'response_event_id', 'result'],
    ['handle', 'expected_revision', 'response_event_id'],
  );
  return {
    handle: pattern(a.handle, 'handle', HANDLE_PATTERN),
    expectedRevision: integer(a.expected_revision, 'expected_revision', 1, LIMITS.maxRevision),
    responseEventId: pattern(a.response_event_id, 'response_event_id', EVENT_ID_PATTERN),
    ...(a.result !== undefined ? { result: agentResult(a.result) } : {}),
  };
}

/** sess_ask: a question plus a small field list, expanded into an ordinary interaction. */
export const ASK_LIMITS = Object.freeze({ fields: 12, options: LIMITS.enumValues });
const ASK_TYPES = ['text', 'number', 'integer', 'boolean', 'choice', 'multi_choice', 'rating'] as const;

/**
 * MCP adapter only: a client that renders the schema as a form may send
 * `options: []` on a field that is not choice or multi_choice. That empty list is dropped before
 * validation, so it reaches neither the checks nor what is sent. Nothing else is loosened: a
 * non-empty list there is still refused, and choice fields keep their own rules. The API stays strict.
 */
function withoutEmptyOptions(field: JsonValue): JsonValue {
  if (!field || typeof field !== 'object' || Array.isArray(field)) return field;
  if (field.type === 'choice' || field.type === 'multi_choice') return field;
  if (!Array.isArray(field.options) || field.options.length !== 0) return field;
  const rest: JsonObject = { ...field };
  delete rest.options;
  return rest;
}

function askField(value: JsonValue | undefined, path: string): JsonObject {
  const f = object(value, path);
  closed(
    f,
    path,
    [
      'name',
      'label',
      'type',
      'required',
      'options',
      'default',
      'multiline',
      'minimum',
      'maximum',
      'max',
      'low',
      'high',
    ],
    ['name', 'label', 'type'],
  );
  const type = f.type as (typeof ASK_TYPES)[number];
  if (!ASK_TYPES.includes(type)) invalid(`${path}.type`, `must be one of ${ASK_TYPES.join(', ')}`);
  const choice = type === 'choice' || type === 'multi_choice';
  if (choice !== (f.options !== undefined))
    invalid(
      `${path}.options`,
      choice ? 'is required for choice fields' : 'is only allowed for choice fields',
    );
  if (f.multiline !== undefined && type !== 'text') invalid(`${path}.multiline`, 'is only allowed for text');
  if ((f.minimum !== undefined || f.maximum !== undefined) && type !== 'number' && type !== 'integer')
    invalid(path, 'minimum/maximum are only allowed for number and integer');
  if ((f.max !== undefined || f.low !== undefined || f.high !== undefined) && type !== 'rating')
    invalid(path, 'max/low/high are only allowed for rating');
  // Checked here so a length error names the sess_ask argument (/fields/0/label), not the
  // compiled interaction.
  text(f.label, `${path}.label`, TEXT_LIMITS.label);
  let schema: JsonObject;
  let rating: JsonObject | undefined;
  switch (type) {
    case 'rating': {
      const max = f.max === undefined ? RATING.default : f.max;
      if (typeof max !== 'number' || !Number.isInteger(max) || max < RATING.min || max > RATING.max)
        invalid(`${path}.max`, `must be a whole number from ${RATING.min} to ${RATING.max}`);
      schema = { type: 'integer', minimum: 1, maximum: max };
      // Checked here so a default off the scale names the sess_ask argument (/fields/0/default).
      if (f.default !== undefined && !onScale(f.default, max))
        invalid(`${path}.default`, `must be a whole number from 1 to ${max}`);
      // Named at the sess_ask argument (/fields/0/low), the end labels only when given.
      rating = {};
      for (const end of ['low', 'high'] as const)
        if (f[end] !== undefined) rating[end] = text(f[end], `${path}.${end}`, TEXT_LIMITS.ratingLabel);
      break;
    }
    case 'text':
      schema = { type: 'string' };
      break;
    case 'number':
    case 'integer':
      schema = {
        type,
        ...(f.minimum !== undefined ? { minimum: f.minimum } : {}),
        ...(f.maximum !== undefined ? { maximum: f.maximum } : {}),
      };
      break;
    case 'boolean':
      schema = { type: 'boolean' };
      break;
    case 'choice':
    case 'multi_choice': {
      const options = f.options;
      if (!Array.isArray(options) || options.length < 1 || options.length > ASK_LIMITS.options)
        invalid(`${path}.options`, `must list 1..${ASK_LIMITS.options} options`);
      // Each option is shown as written, so it is held to the option-label limit.
      options.forEach((option, i) => text(option, `${path}.options[${i}]`, TEXT_LIMITS.optionLabel));
      if (new Set(options).size !== options.length) invalid(`${path}.options`, 'must be unique');
      schema =
        type === 'choice'
          ? { type: 'string', enum: options }
          : { type: 'array', items: { type: 'string', enum: options }, uniqueItems: true };
      break;
    }
  }
  return {
    type: 'field',
    name: f.name as JsonValue,
    label: f.label as JsonValue,
    required: f.required === undefined ? type !== 'boolean' : f.required,
    schema,
    ...(f.multiline !== undefined ? { multiline: f.multiline } : {}),
    ...(rating !== undefined ? { rating } : {}),
    ...(f.default !== undefined ? { value: f.default } : {}),
  };
}

/**
 * Builds the interaction for sess_ask and validates it with exactly the same rules and limits as
 * sess_request. The result goes through the ordinary request operation.
 */
export function parseAskArgs(raw: unknown): RequestArgs {
  const a = args(
    raw,
    ['question', 'details', 'fields', 'submit_label', 'expires_in', 'respondents'],
    ['question', 'fields'],
  );
  if (a.respondents !== undefined && a.expires_in !== undefined)
    invalid('expires_in', 'is for one person’s link; with respondents, use respondents.expires_in');
  const title = text(a.question, 'question', TEXT_LIMITS.title);
  const submit =
    a.submit_label === undefined ? 'Send' : text(a.submit_label, 'submit_label', TEXT_LIMITS.actionLabel);
  // Dropped on the arguments themselves, so an Ask's create input carries no empty list either.
  if (Array.isArray(a.fields)) a.fields = a.fields.map(withoutEmptyOptions);
  const fields = a.fields;
  if (!Array.isArray(fields) || fields.length < 1 || fields.length > ASK_LIMITS.fields)
    invalid('fields', `must contain 1..${ASK_LIMITS.fields} fields`);
  const components: JsonValue[] = [];
  if (a.details !== undefined)
    components.push({ type: 'text', text: text(a.details, 'details', TEXT_LIMITS.text) });
  const expanded = fields.map((f, i) => askField(f, `fields[${i}]`));
  components.push(...expanded);
  const interaction: JsonObject = {
    mode: 'interactive',
    title,
    source: { kind: 'sess_surface', components },
    actions: [{ id: 'submit', label: submit, intent: 'submit' }],
  };
  const checked = validateInteraction(interaction);
  if (a.respondents !== undefined) {
    const body = respondents(a.respondents, expanded);
    return {
      interaction: checked,
      ask: { body, input: a, surface: askSurface(checked, body.respondents.name === true) },
    };
  }
  return { interaction: checked, ...linkLifetime(a.expires_in) };
}

/**
 * sess_answer's arguments: `link` alone reads; `link`, `revision`, `action` and `data` together
 * answer. Any other mix is refused before anything is sent. The link's own check (a private Sess
 * link on the Sess host) is the tool's; here it is only a bounded string.
 */
export type AnswerArgs =
  | { kind: 'read'; link: string; submissionId?: string }
  | {
      kind: 'answer';
      link: string;
      revision: number;
      action: string;
      data: JsonObject;
      submissionId?: string;
    };

/** sess_answer's optional `submission_id`: the same form as the answer store's SUBMISSION_ID. */
export const SUBMISSION_ID_PATTERN = '^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$';

export function parseAnswerArgs(raw: unknown): Extract<AnswerArgs, { kind: 'answer' }> {
  const a = args(raw, ['link', 'revision', 'action', 'data', 'submission_id'], ['link']);
  if (typeof a.link !== 'string' || a.link.length < 1 || a.link.length > 2048)
    invalid('link', 'must be the Sess link you were given');
  // Optional and opaque; absent, the call is exactly as before. Never echoed in an error.
  const named =
    a.submission_id === undefined
      ? {}
      : { submissionId: pattern(a.submission_id, 'submission_id', new RegExp(SUBMISSION_ID_PATTERN)) };
  const answering = ['revision', 'action', 'data'].filter((k) => a[k] !== undefined);
  // A read is sess_read_link's: refused here, naming it, before anything is sent.
  if (answering.length === 0) throw new AdapterError('INVALID_ARGUMENTS', READ_LINK_MESSAGES.readsElsewhere);
  if (answering.length !== 3) invalid('arguments', 'give link, revision, action and data together to answer');
  return {
    kind: 'answer',
    link: a.link,
    revision: integer(a.revision, 'revision', 1, LIMITS.maxRevision),
    action: pattern(a.action, 'action', /^[a-z][a-z0-9_]{0,31}$/),
    data: object(a.data, 'data'),
    ...named,
  };
}

/**
 * sess_read_link's arguments: the link, and an inbox submission's `submission_id`. An answer's
 * argument is refused first, naming sess_answer, before anything else of the call is read.
 */
export function parseReadLinkArgs(raw: unknown): Extract<AnswerArgs, { kind: 'read' }> {
  const value = plainJson(raw ?? {}, '');
  if (
    value !== null &&
    typeof value === 'object' &&
    !Array.isArray(value) &&
    ['revision', 'action', 'data'].some((key) => key in value)
  )
    throw new AdapterError('INVALID_ARGUMENTS', READ_LINK_MESSAGES.writesElsewhere);
  const a = args(raw, ['link', 'submission_id'], ['link']);
  if (typeof a.link !== 'string' || a.link.length < 1 || a.link.length > 2048)
    invalid('link', 'must be the Sess link you were given');
  return {
    kind: 'read',
    link: a.link,
    ...(a.submission_id === undefined
      ? {}
      : { submissionId: pattern(a.submission_id, 'submission_id', new RegExp(SUBMISSION_ID_PATTERN)) }),
  };
}
