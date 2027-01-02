// What Sess returns to the owner of a page that shows accepted answers: the bodies of the contract's
// own schemas, every one held to contract/openapi.json by `conforms` before a test may use it. The
// page read back is not the page sent: Sess fills the card, and keeps no ID of what it shows.
import { readFileSync } from 'node:fs';
import { validate } from './json-schema.js';

type Json = Record<string, unknown>;
const { schemas } = (
  JSON.parse(readFileSync(new URL('../../contract/openapi.json', import.meta.url), 'utf8')) as {
    components: { schemas: Record<string, Json> };
  }
).components;

/** The body, unless the contract's schema of that name refuses it. */
export function conforms<T>(schema: string, body: T): T {
  if (schemas[schema] === undefined) throw new Error(`the contract has no schema ${schema}`);
  const failed = validate(schemas[schema], body);
  if (failed !== null) throw new Error(`${schema} refuses this body at ${failed}`);
  return body;
}

const id = (prefix: string, n: number) => `${prefix}_${String(n).padStart(26, '0')}`;
export const CARD_SESSION = id('ses', 1);
export const CARD_EVENT = id('evt', 1);
const digest = (c: string) => `sha256:${c.repeat(64)}`;

/** The card as an owner sends it, and as Sess returns it: one answer, and a group link's respondents. */
export const CARDS: readonly { name: string; sent: Json; filled: Json }[] = [
  {
    name: 'one accepted answer',
    sent: { type: 'answers', of: { event_id: id('evt', 7) } },
    filled: { type: 'answers', source_kind: 'event', answers: [{ receipt_digest: digest('a') }] },
  },
  {
    name: 'a group link',
    sent: { type: 'answers', of: { ask_id: id('ask', 7) } },
    filled: {
      type: 'answers',
      source_kind: 'ask',
      respondents: { max: 6, started: 5, answered: 2 },
      answers: [
        { receipt_digest: digest('b') },
        { gap: 'pending' },
        { gap: 'missing' },
        { gap: 'withheld' },
        { gap: 'this_exchange' },
      ],
    },
  },
];

/** A page with the card, as an owner sends it (`sent`) or as Sess stores it (`filled`). */
export function cardPage(card: Json, more: Json = {}): Json {
  return {
    mode: 'interactive',
    title: 'Does this plan still work for you?',
    source: {
      kind: 'sess_surface',
      components: [
        { type: 'text', text: 'What was accepted before.' },
        card,
        { type: 'field', name: 'ok', label: 'Your view', required: true, schema: { type: 'string' } },
      ],
    },
    actions: [{ id: 'send', label: 'Send it' }],
    answers_shown_to: 'anyone_sender_asks',
    ...more,
  };
}
export const storedPage = (filled: Json): Json => cardPage(filled, { response_policy: 'first' });
export const RESPONSE_SCHEMA: Json = {
  type: 'object',
  properties: { ok: { type: 'string' } },
  required: ['ok'],
  additionalProperties: false,
};
/** One accepted answer to that page. */
export const accepted = (revision: number): Json => ({
  event_id: CARD_EVENT,
  sequence: revision,
  revision,
  action_id: 'send',
  data: { ok: 'Yes' },
  actor: { assurance: 'link_holder' },
  accepted_at: '2026-12-30T08:01:00.000Z',
  receipt: null,
});
/** What a Session's read, publish and completion say of its link. */
export const TIMING: Json = {
  action_expires_at: '2027-01-30T08:00:00.000Z',
  action_expires_horizon: null,
  extensions_used: 0,
  link_state: 'live',
  extensions: [],
};

export const created = (): Json =>
  conforms('CreateSessionResponse', {
    id: CARD_SESSION,
    revision: 1,
    human_url: 'https://app.example/s/private-test-capability',
    action_expires_at: TIMING.action_expires_at,
  });
export const ownerSession = (filled: Json, over: Json = {}): Json =>
  conforms('InteractiveSessionResponse', {
    id: CARD_SESSION,
    status: 'active',
    revision: 1,
    ...TIMING,
    interaction: storedPage(filled),
    response_schema: RESPONSE_SCHEMA,
    responses: [],
    ...over,
  });
export const ownerSurface = (filled: Json, revision = 1): Json =>
  conforms('InteractiveSurfaceResponse', {
    id: CARD_SESSION,
    revision,
    interaction: storedPage(filled),
    response_schema: RESPONSE_SCHEMA,
  });
/** The Event log: it names revisions and answers, never a page, so a card adds nothing to it. */
export const ownerEvents = (): Json => {
  const event = (sequence: number, type: string, assurance: string, more: Json = {}) => ({
    event_id: id('evt', sequence),
    sequence,
    type,
    revision: sequence === 1 ? 1 : 2,
    actor: { assurance },
    created_at: `2026-12-30T08:0${sequence}:00.000Z`,
    ...more,
  });
  return conforms('SessionEventsResponse', {
    id: CARD_SESSION,
    events: [
      event(1, 'response.accepted', 'link_holder', { action_id: 'send', data: { ok: 'Yes' }, receipt: null }),
      event(2, 'revision.published', 'owner'),
      event(3, 'session.completed', 'owner'),
    ],
  });
};

/** Every refusal the contract gives a page for what it shows: its status, code and `reason`. */
export const REFUSED: readonly [status: number, code: string, reason: string][] = [
  [422, 'VALIDATION_FAILED', 'answer_not_found'],
  [409, 'ACTION_NOT_ALLOWED', 'answer_not_shareable'],
  [409, 'ACTION_NOT_ALLOWED', 'answer_not_available'],
  [409, 'ACTION_NOT_ALLOWED', 'answer_of_this_exchange'],
  [400, 'INVALID_SCHEMA', 'answers_too_large'],
  [400, 'INVALID_SCHEMA', 'no_group'],
  [400, 'INVALID_SCHEMA', 'answers_not_shared_here'],
];
export const refusal = (code: string, reason: string): Json =>
  conforms('Error', {
    error: { code, reason, message: 'What happened.', request_id: 'req_1' },
  });
