// L-1030 (ASTRA 7758264803 item 1): the held address, parsed once in the SDK.
//
// - readLink keeps ApiResult<LinkRead>; a successful read of an inbox's address carries the held
//   path in meta.heldAddressPath, from exactly one unambiguous Content-Location of the same
//   case/hyphen family, never in data or help; anything else is refused; private links and Asks
//   need none.
// - One bounded decoder for Sess-Inbox-Resolution, as meta.inboxResolution on an opt-in
//   { withMeta: true } result of create, retrieve, share, pause and retire; every existing call
//   returns the bare inbox, unchanged, and reads no field.
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { Sess, SessError, readLink, type Inbox, type RequestEvent } from '../../src/index.js';
import { compileAsk } from '../../src/ask.js';
import { API_KEY, INTERACTION, json } from '../fixtures/api.js';

const ADDRESS = 'https://sess.example/a/chem-4b';
const CODE = 'SyntheticLinkCode00001';
const PRIVATE = `https://sess.example/n/${CODE}`;
const CARD = {
  version: 1,
  state: 'active',
  surface_revision: 1,
  interaction: { ...INTERACTION, response_policy: 'first' },
  response_schema: { type: 'object', properties: { amount: { type: 'number' } } },
  help: { what: 'A question for you.', start: 'Answering starts your own exchange.' },
};

function once(response: Response) {
  let used = false;
  return (async () => {
    if (used) throw new Error('one request only');
    used = true;
    return response;
  }) as unknown as typeof globalThis.fetch;
}
async function failure(promise: Promise<unknown>): Promise<SessError> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof SessError) return error;
    throw error;
  }
  throw new Error('resolved');
}

describe('readLink: the held address of an inbox read', () => {
  it('names the held path in meta, from Content-Location, and nowhere in the read', async () => {
    for (const [asked, held] of [
      ['chem-4b', '/a/chem-4b'],
      ['CHEM-4B', '/a/chem-4b'],
      ['chem4b', '/a/chem-4b'],
      ['Ch-em-4b', '/a/chem4b'],
    ] as const) {
      const result = await readLink(`https://sess.example/a/${asked}`, {
        fetch: once(json(CARD, 200, { 'content-location': held })),
      });
      expect(result.meta.heldAddressPath).toBe(held);
      expect(JSON.stringify(result.data)).not.toContain(held);
      expect(result.data.help).toEqual(CARD.help);
    }
  });

  it('refuses a read whose held address is missing, ambiguous, foreign or malformed', async () => {
    for (const bad of [
      undefined,
      '',
      '/a/chem-4b, /a/chem-4b',
      '/a/chem-4b,/a/chem4b',
      'https://sess.example/a/chem-4b',
      '//sess.example/a/chem-4b',
      '/a/Chem-4b',
      '/a/chem-4b?x=1',
      '/a/chem-4b#x',
      '/a/chem%2D4b',
      '/a/chem--4b',
      '/a/chem-4b/',
      '/a/../a/chem-4b',
      '/a/chem-4c',
      '/a/chem-4b-x',
      '/a/ch1em-4b',
      '/n/SyntheticLinkCode00001',
      `/a/${'c'.repeat(41)}`,
    ]) {
      const headers: Record<string, string> = bad === undefined ? {} : { 'content-location': bad };
      const error = await failure(readLink(ADDRESS, { fetch: once(json(CARD, 200, headers)) }));
      expect(error.kind, String(bad)).toBe('protocol');
      expect(error.code).toBe('INVALID_RESPONSE');
      expect(error.message).not.toContain('chem');
    }
  });

  it('refuses a redirect, and never follows one', async () => {
    let calls = 0;
    const fetch = (async () => {
      calls++;
      return new Response(null, { status: 302, headers: { location: '/a/chem-4b' } });
    }) as unknown as typeof globalThis.fetch;
    const error = await failure(readLink(ADDRESS, { fetch, maxRetries: 0 }));
    expect(error.code).toBe('REDIRECT_REFUSED');
    expect(calls).toBe(1);
  });

  it('asks nothing of a private link or an Ask, and passes no Content-Location on for them', async () => {
    const result = await readLink(PRIVATE, { fetch: once(json(CARD, 200)) });
    expect(result.meta.heldAddressPath).toBeUndefined();
    const named = await readLink(PRIVATE, {
      fetch: once(json(CARD, 200, { 'content-location': '/a/chem-4b' })),
    });
    expect(named.meta.heldAddressPath).toBeUndefined();
  });

  it('keeps the held path out of request events', async () => {
    const events: RequestEvent[] = [];
    await readLink(ADDRESS, {
      fetch: once(json(CARD, 200, { 'content-location': '/a/chem-4b' })),
      onRequestEvent: (e) => void events.push(e),
    });
    expect(JSON.stringify(events)).not.toContain('chem');
  });
});

const INBOX_ID = 'tgt_00000000000000000000000001';
const question = {
  question: 'What should we go over on Friday?',
  fields: [{ name: 'topic', label: 'Topic', type: 'text' }],
} as const;
function inbox(name = 'chem-4b', status = 'active'): Record<string, unknown> {
  return {
    id: INBOX_ID,
    type: 'inbox',
    ask_id: 'ask_00000000000000000000000001',
    name,
    address: `https://sess.si/a/${name}`,
    status,
    interaction: { ...compileAsk(question).interaction, response_policy: 'first' },
    started: 0,
    limits: { daily_starts: 100, active_children: 100 },
    created_at: '2026-12-12T10:00:00.000Z',
    retired_at: status === 'retired' ? '2026-12-12T11:00:00.000Z' : null,
  };
}
/** Sess's own-path digest, computed apart from the SDK's. */
const digest = (path: string) =>
  `od_${createHash('sha256').update(`sess.own-link/v1\u0000${path.toLowerCase()}`, 'utf8').digest('base64url')}`;
/** The field as Sess serializes it (apps/api/src/inbox-resolution.ts). */
function field(held: string, others: string[] = [], fallback = true, family = held.replaceAll('-', '')) {
  return [
    'v=1',
    `held="/a/${held}"`,
    `family="${digest(`/a/${family}`)}"`,
    `other-exact=(${others.map((o) => `"${digest(`/a/${o}`)}"`).join(' ')})`,
    `fallback=${fallback ? '?1' : '?0'}`,
  ].join(', ');
}

function sessReplying(status: number, body: unknown, headers: Record<string, string> = {}) {
  const sent: { method: string; path: string }[] = [];
  const fetch = (async (input: string | URL, init?: RequestInit) => {
    sent.push({ method: init?.method ?? 'GET', path: new URL(String(input)).pathname });
    return new Response(JSON.stringify(body), {
      status,
      headers: { 'content-type': 'application/json; charset=utf-8', ...headers },
    });
  }) as unknown as typeof globalThis.fetch;
  return { sess: new Sess({ apiKey: API_KEY, fetch, maxRetries: 0 }), sent };
}

describe('sess.inbox with { withMeta: true }: the resolver’s projection of the inbox', () => {
  const calls = (sess: Sess, selector = 'chem-4b') =>
    [
      ['create', 201, () => sess.inbox({ name: 'chem-4b', ...question }, { withMeta: true })],
      ['retrieve', 200, () => sess.inbox.retrieve(selector, { withMeta: true })],
      ['share', 200, () => sess.inbox.share(selector, { withMeta: true })],
      ['pause', 200, () => sess.inbox.pause(selector, { withMeta: true })],
      ['retire', 200, () => sess.inbox.retire(selector, { withMeta: true })],
    ] as const;

  it('returns { data, meta } with the checked projection on all five', async () => {
    for (const [name, status] of calls(undefined as unknown as Sess)) {
      const body = inbox('chem-4b', name === 'retire' ? 'retired' : 'active');
      const { sess } = sessReplying(status, body, {
        'sess-inbox-resolution': field('chem-4b', ['chem4b'], false),
      });
      const call = calls(sess).find(([n]) => n === name)![2];
      const result = await call();
      expect(result.data.id, name).toBe(INBOX_ID);
      expect(result.meta.inboxResolution).toEqual({
        version: 1,
        held: '/a/chem-4b',
        family: digest('/a/chem4b'),
        otherExact: [digest('/a/chem4b')],
        fallback: false,
      });
      expect(Object.isFrozen(result.meta.inboxResolution)).toBe(true);
    }
  });

  it('leaves every existing call as it was: the bare inbox, and the field not read', async () => {
    const { sess } = sessReplying(200, inbox(), { 'sess-inbox-resolution': 'not a dictionary' });
    const bare: Inbox = await sess.inbox.retrieve('chem-4b');
    expect(bare.id).toBe(INBOX_ID);
    expect(bare).not.toHaveProperty('meta');
    expect(bare).not.toHaveProperty('data');
    const { sess: created } = sessReplying(201, inbox(), { 'sess-inbox-resolution': 'v=2' });
    expect((await created.inbox({ name: 'chem-4b', ...question })).id).toBe(INBOX_ID);
  });

  it('without the field: no projection, nothing invented', async () => {
    const { sess } = sessReplying(200, inbox());
    const result = await sess.inbox.retrieve(INBOX_ID, { withMeta: true });
    expect(result.meta.inboxResolution).toBeUndefined();
  });

  it('refuses a malformed, incomplete or inconsistent projection', async () => {
    const good = field('chem-4b');
    const cases: [string, string, string?][] = [
      ['v=2', good.replace('v=1', 'v=2')],
      ['v as a string', good.replace('v=1', 'v="1"')],
      ['a member missing', good.replace(/, fallback=\?1$/, '')],
      ['a member repeated', `${good}, fallback=?0`],
      ['an unknown member', `${good}, extra=1`],
      ['parameters', good.replace('fallback=?1', 'fallback=?1;x=1')],
      ['held of another inbox', field('chem-4c', [], true, 'chem4b')],
      ['held in capitals', good.replace('held="/a/chem-4b"', 'held="/a/CHEM-4B"')],
      ['held with a query', good.replace('held="/a/chem-4b"', 'held="/a/chem-4b?x"')],
      ['held absolute', good.replace('held="/a/chem-4b"', 'held="https://sess.si/a/chem-4b"')],
      ['a family not recomputed', field('chem-4b', [], true, 'chem4c')],
      ['self among the others', field('chem-4b', ['chem-4b'])],
      ['a repeated other', field('chem-4b', ['chem4b', 'chem4b'])],
      ['an other not a digest', good.replace('other-exact=()', 'other-exact=("od_x")')],
      ['others not a list', good.replace('other-exact=()', `other-exact="${digest('/a/chem4b')}"`)],
      ['fallback not a boolean', good.replace('fallback=?1', 'fallback=1')],
      ['a trailing comma', `${good},`],
      [
        'longer than the bound',
        field(
          'chem-4b',
          Array.from({ length: 100 }, (_, n) => `ch-em4b${n}`),
        ),
      ],
      ['not ASCII', good.replace('v=1', 'v=1é')],
      // A name selector the resolver would not open this inbox by (exact-first).
      ['another exact holder asked', field('chem-4b', ['chem4b'], true), 'chem4b'],
      ['a spelling only the fallback opens, and this is not it', field('chem-4b', [], false), 'chem4b'],
    ];
    for (const [why, value, selector] of cases) {
      const { sess } = sessReplying(200, inbox(), { 'sess-inbox-resolution': value });
      const error = await failure(sess.inbox.retrieve(selector ?? 'chem-4b', { withMeta: true }));
      expect(error.kind, why).toBe('protocol');
      expect(error.code, why).toBe('INVALID_RESPONSE');
      expect(error.message, why).not.toContain('chem');
    }
  });

  it('opens a name exact-first: its own spelling, or one only the fallback winner opens', async () => {
    for (const [selector, value] of [
      ['CHEM-4B', field('chem-4b', ['chem4b'], false)],
      ['Chem-4b', field('chem-4b', [], false)],
      ['chem4b', field('chem-4b', [], true)],
      ['c-hem4b', field('chem-4b', ['chem4b'], true)],
    ] as const) {
      const { sess } = sessReplying(200, inbox(), { 'sess-inbox-resolution': value });
      const result = await sess.inbox.retrieve(selector, { withMeta: true });
      expect(result.meta.inboxResolution?.held, selector).toBe('/a/chem-4b');
    }
  });

  it('a create whose projection fails after the 201 is an unknown outcome, never a refusal', async () => {
    const { sess, sent } = sessReplying(201, inbox(), { 'sess-inbox-resolution': 'v=1' });
    const error = await failure(sess.inbox({ name: 'chem-4b', ...question }, { withMeta: true }));
    expect(error.kind).toBe('unknown_outcome');
    expect(error.outcome).toBe('unknown');
    expect(error.idempotencyKey).toMatch(/^[0-9a-f-]{36}$/);
    expect(sent).toHaveLength(1); // no extra fetch
  });

  it('refuses a withMeta that is not true, before anything is sent', async () => {
    const { sess, sent } = sessReplying(200, inbox());
    const error = await failure(
      sess.inbox.retrieve('chem-4b', { withMeta: false } as unknown as { withMeta: true }),
    );
    expect(error.outcome).toBe('not_sent');
    expect(sent).toHaveLength(0);
  });
});

// Fable message 836 item 3d (ASTRA-SDK-127-2): the three signed sentences on this metadata stand in
// the root changelog's 0.11.0 entry and under docs/api.md's Owner resources, word for word, so the
// two cannot part.
describe('the signed words on withMeta and heldAddressPath', () => {
  const SIGNED =
    "Advanced: a single-inbox call with `{ withMeta: true }` returns `{ data, meta }`, and `meta.inboxResolution` says how Sess holds that inbox's address, when Sess sent it. `readLink` of an inbox's address reports `heldAddressPath`, the address Sess read it by. Neither is followed, and neither is permission for anything.";
  const flat = (path: string) =>
    readFileSync(new URL(`../../${path}`, import.meta.url), 'utf8').replace(/\s+/g, ' ');

  it('docs/api.md carries them under Owner resources, as the changelog’s 0.11.0 entry does', () => {
    const api = flat('docs/api.md');
    const owner = api.slice(api.indexOf(' ## Owner resources '), api.indexOf(' ## Ask one question '));
    expect(owner).toContain(` ${SIGNED} `);
    expect(api.split(SIGNED)).toHaveLength(2);
    const changelog = flat('CHANGELOG.md');
    const entry = changelog.slice(changelog.indexOf('## 0.11.0 '), changelog.indexOf('## 0.10.1 '));
    expect(entry).toContain(`- ${SIGNED} - `);
  });
});
