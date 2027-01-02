// One accepted group card, as Sess wrote it for its owner and for the holder of the link
// (tests/fixtures/group-card.json, synthetic): both readers give the same count of the same people.
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  answerLink,
  isInteractiveSession,
  newLinkGrant,
  readLink,
  Sess,
  type InteractiveSession,
  type LinkShownAnswers,
} from '../../src/index.js';
import { ANSWERING, API_KEY, json, LINK_HELP, LINK_READ } from '../fixtures/api.js';
import {
  CARD_SESSION,
  CARDS,
  ownerSession,
  ownerSurface,
  RESPONSE_SCHEMA,
  storedPage,
} from '../fixtures/owner-answers-card.js';

type Json = Record<string, unknown>;
const kept = JSON.parse(readFileSync(new URL('../fixtures/group-card.json', import.meta.url), 'utf8')) as {
  owner: Json;
  v3_interaction: Json;
  v3_shown_answers: Json & { answers: Json[] };
};
const LINK = `https://sess.example/n/${'1'.repeat(22)}`;
const COUNT = { max: 8, started: 7, answered: 1 };

type Component = InteractiveSession['interaction']['source']['components'][number];
type OwnerCard = Extract<Component, { type: 'answers' }>;
type Has<T, K extends string> = T extends unknown ? (K extends keyof T ? true : false) : never;
// Neither public type has the earlier name, and both have this one: held by the type check.
const TYPES: [Has<OwnerCard, 'places'>, Has<LinkShownAnswers, 'places'>] = [false, false];
const NAMED: [Has<OwnerCard, 'respondents'>, Has<LinkShownAnswers, 'respondents'>] = [true, true];

/** The page with this card, read by its owner, by revision and by the link. */
async function readThrice(ownerCard: Json, linkCard: Json, shown: Json) {
  // The card is the page's second component there.
  const page = storedPage(linkCard);
  const link = {
    ...LINK_READ,
    state: 'active',
    surface_revision: 1,
    interaction: page,
    response_schema: RESPONSE_SCHEMA,
    answering: { ...ANSWERING, shown_to: page.answers_shown_to },
    shown_answers: [{ ...shown, component: 1 }],
    help: LINK_HELP,
  };
  const sent: unknown[] = [];
  const fetch = (async (url: string, init: RequestInit) => {
    if (init.method === 'POST') {
      sent.push(JSON.parse(String(init.body)));
      return json({ status: 'accepted', surface_revision: 1 });
    }
    if (url.startsWith(LINK)) return json(link);
    // Both held to the contract's own schemas.
    if (url.endsWith('/surfaces/1')) return json(ownerSurface(ownerCard));
    return json(ownerSession(ownerCard), 200, { etag: '"revision-1"' });
  }) as unknown as typeof globalThis.fetch;
  const { sessions } = new Sess({ apiKey: API_KEY, fetch });
  const session = (await sessions.retrieve(CARD_SESSION)).data;
  const surface = (await sessions.retrieveSurface(CARD_SESSION, 1)).data;
  if (!isInteractiveSession(session) || surface.interaction.source.kind !== 'sess_surface') throw new Error();
  const { data: read } = await readLink(LINK, { fetch });
  const given = { surface_revision: 1, action_id: 'send', data: { ok: 'Yes' }, grant: newLinkGrant() };
  await answerLink(LINK, given, { fetch, read });
  return {
    owner: session.interaction.source.components[1] as OwnerCard,
    revision: surface.interaction.source.components[1] as OwnerCard,
    onLink: (read.interaction as InteractiveSession['interaction']).source.components[1] as OwnerCard,
    shown: read.shown_answers![0]!,
    answering: read.answering!,
    sent,
  };
}

describe('one accepted group card, from its owner and from the link', () => {
  it('has one count, `respondents`, and is answered', async () => {
    const seen = await readThrice(kept.owner, kept.v3_interaction, kept.v3_shown_answers);
    expect(seen.owner).toEqual(kept.owner);
    expect(seen.revision).toEqual(kept.owner);
    expect(seen.onLink).toEqual(seen.owner);
    expect(seen.shown).toEqual({ ...kept.v3_shown_answers, component: 1 });
    for (const card of [seen.owner, seen.revision, seen.onLink, seen.shown]) {
      expect(card).toHaveProperty('respondents', COUNT);
      expect(card).not.toHaveProperty('places');
    }
    // One entry for each who had started, and the same receipt in both.
    const receipts = (answers: readonly object[]) =>
      answers.map((a) => ('receipt_digest' in a ? a.receipt_digest : (a as { gap: string }).gap));
    expect(seen.shown.answers).toHaveLength(COUNT.started);
    expect(receipts(seen.shown.answers)).toEqual(receipts(kept.owner.answers as object[]));
    expect(seen.answering.accepting).toBe(true);
    expect(seen.sent).toHaveLength(1);
    expect([TYPES, NAMED]).toEqual([
      [false, false],
      [true, true],
    ]);
  });

  it('a card of one answer has no count in either', async () => {
    const card = CARDS[0]!.filled;
    const [{ receipt_digest }] = card.answers as [{ receipt_digest: string }];
    const seen = await readThrice(card, card, {
      ...kept.v3_shown_answers,
      respondents: undefined,
      source_kind: 'event',
      answers: [{ ...kept.v3_shown_answers.answers[0], receipt_digest }],
    });
    expect([seen.owner, seen.onLink]).toEqual([card, card]);
    for (const part of [seen.owner, seen.onLink, seen.shown]) expect(part).not.toHaveProperty('respondents');
    expect(seen.answering.accepting).toBe(true);
  });
});
