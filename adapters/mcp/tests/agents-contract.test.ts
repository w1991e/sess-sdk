// sess_agent's bounds for register, update and share, held to Sess's contract
// (contract/openapi.json, the reviewed snapshot scripts/check-limits.mjs reads for the page limits):
// what the API's schema refuses, the tool's input schema and parseAgentArgs refuse before anything
// is sent; what it takes, they take. The drift check fails when the contract and the connector
// disagree. Its argument lines are the signed ones, placed where a host shows them.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Ajv } from 'ajv';
import { describe, expect, it } from 'vitest';
import { AGENT_FIELD_LINES } from '../src/agent-words.js';
import { AGENT_CONTRACT, parseAgentArgs } from '../src/agents.js';
import { AdapterError } from '../src/errors.js';
import { AGENT_TOOL } from '../src/tools.js';

type Schema = Record<string, any>;
const contract = JSON.parse(
  readFileSync(join(import.meta.dirname, '..', '..', '..', 'contract', 'openapi.json'), 'utf8'),
) as Schema;
const schemas = contract.components.schemas as Record<string, Schema>;
const input = AGENT_TOOL.inputSchema as unknown as Schema;
const validate = new Ajv({ strict: false }).compile(input);

const AGENT = `tgt_${'0'.repeat(25)}1`;
const ORIGIN = 'https://agent.example';
const REGISTER = {
  action: 'register',
  endpoint: 'https://agent.example/run',
  capability: { name: 'weekly-report', version: '1.0.0', input_schema: { type: 'object' } },
  grant: { audiences: [ORIGIN], lifetime_seconds: 3600 },
  budget: { max_concurrent: 2, max_starts_per_day: 100 },
};
type Change = (args: Schema) => void;
const changed = (base: Schema, change: Change): Schema => {
  const args = structuredClone(base);
  change(args);
  return args;
};
const origins = (n: number) => Array.from({ length: n }, (_, i) => `https://site${i}.example`);

/** Refused by the parser (INVALID_ARGUMENTS, before anything is sent) and by the tool's schema. */
function refused(args: Schema): void {
  let error: unknown;
  try {
    parseAgentArgs(args);
  } catch (e) {
    error = e;
  }
  expect(error, JSON.stringify(args)).toBeInstanceOf(AdapterError);
  expect((error as AdapterError).code).toBe('INVALID_ARGUMENTS');
  expect(validate(args), `the schema takes ${JSON.stringify(args)}`).toBe(false);
}
function taken(args: Schema): void {
  expect(() => parseAgentArgs(args), JSON.stringify(args)).not.toThrow();
  expect(validate(args), JSON.stringify(validate.errors)).toBe(true);
}

describe('sess_agent: register, update and share within Sess’s contract', () => {
  it('refuses each registration the API’s schema refuses, at register and at update', () => {
    const cases: [string, Change][] = [
      ['no origins', (a) => (a.grant.audiences = [])],
      ['the same origin twice', (a) => (a.grant.audiences = [ORIGIN, ORIGIN])],
      ['nine origins', (a) => (a.grant.audiences = origins(9))],
      ['ten origins', (a) => (a.grant.audiences = origins(10))],
      ['a lifetime of 59 seconds', (a) => (a.grant.lifetime_seconds = 59)],
      ['a lifetime of 86,401 seconds', (a) => (a.grant.lifetime_seconds = 86_401)],
      ['101 runs at once', (a) => (a.budget.max_concurrent = 101)],
      ['100,001 starts a day', (a) => (a.budget.max_starts_per_day = 100_001)],
      ['a capability name with a capital', (a) => (a.capability.name = 'Weekly-report')],
      ['a capability name with a space', (a) => (a.capability.name = 'weekly report')],
      ['a version with a space', (a) => (a.capability.version = '1.0 beta')],
      ['a version with a leading dot', (a) => (a.capability.version = '.1')],
    ];
    for (const [label, change] of cases) {
      const register = changed(REGISTER, change);
      expect(label).toBeTruthy();
      refused(register);
      const { action: _a, endpoint: _e, ...settings } = register;
      refused({ action: 'update', agent: AGENT, ...settings });
    }
  });

  it('takes both ends of every range, at register and at update', () => {
    const cases: Change[] = [
      (a) => (a.grant.audiences = origins(1)),
      (a) => (a.grant.audiences = origins(8)),
      (a) => (a.grant.lifetime_seconds = 60),
      (a) => (a.grant.lifetime_seconds = 86_400),
      (a) => (a.budget = { max_concurrent: 1, max_starts_per_day: 1 }),
      (a) => (a.budget = { max_concurrent: 100, max_starts_per_day: 100_000 }),
      (a) => (a.capability.name = `w${'x'.repeat(63)}`),
      (a) => (a.capability.name = 'a_b.c-d'),
      (a) => (a.capability.version = `1${'0'.repeat(31)}`),
      (a) => (a.capability.version = '2.0.0+build-1'),
    ];
    for (const change of cases) {
      const register = changed(REGISTER, change);
      taken(register);
      const { action: _a, endpoint: _e, ...settings } = register;
      taken({ action: 'update', agent: AGENT, ...settings });
    }
    // One past each end, once more, by the same numbers.
    refused(changed(REGISTER, (a) => (a.capability.name = `w${'x'.repeat(64)}`)));
    refused(changed(REGISTER, (a) => (a.capability.version = `1${'0'.repeat(32)}`)));
    refused(changed(REGISTER, (a) => (a.budget.max_concurrent = 0)));
    refused(changed(REGISTER, (a) => (a.budget.max_starts_per_day = 0)));
  });

  it('refuses the seven share names the API refuses, and takes a valid one', () => {
    for (const name of [
      `a${'b'.repeat(40)}`, // 41 characters
      `a${'b'.repeat(63)}`, // 64 characters
      'weekly_report',
      'weekly.report',
      'weekly report',
      '1weekly',
      'weekly-',
    ])
      refused({ action: 'share', agent: AGENT, name });
    taken({ action: 'share', agent: AGENT, name: `a${'b'.repeat(39)}` });
    taken({ action: 'share', agent: AGENT, name: 'Weekly-Report-2' });
    taken({ action: 'share', agent: AGENT, name: null });
  });

  it('counts a description’s and an attribution’s length in characters, as Sess does', () => {
    const emoji = '😀'; // one character, two UTF-16 units
    taken({ action: 'share', agent: AGENT, description: emoji.repeat(300) });
    taken({ action: 'share', agent: AGENT, description: emoji.repeat(500) });
    refused({ action: 'share', agent: AGENT, description: emoji.repeat(501) });
    taken({ action: 'share', agent: AGENT, attribution: emoji.repeat(200) });
    refused({ action: 'share', agent: AGENT, attribution: emoji.repeat(201) });
    taken({ action: 'share', agent: AGENT, description: null, attribution: null });
    // The share title too: at most 60 characters, so 40 emoji (80 UTF-16 units) are taken.
    taken({ action: 'share', agent: AGENT, title: emoji.repeat(40) });
    taken({ action: 'share', agent: AGENT, title: emoji.repeat(60) });
    refused({ action: 'share', agent: AGENT, title: emoji.repeat(61) });
    taken({ action: 'share', agent: AGENT, title: null });
  });

  it('drift: the connector’s bounds equal the contract’s, for register, update and share', () => {
    for (const name of ['TargetRegisterRequest', 'TargetUpdateRequest']) {
      const api = schemas[name]!.properties;
      const grant = api.grant.properties;
      expect(grant.audiences.minItems, name).toBe(AGENT_CONTRACT.audiences.min);
      expect(grant.audiences.maxItems, name).toBe(AGENT_CONTRACT.audiences.max);
      expect(grant.audiences.uniqueItems, name).toBe(true);
      expect(grant.audiences.items.pattern, name).toBe(AGENT_CONTRACT.audience);
      expect(grant.audiences.items.maxLength, name).toBe(AGENT_CONTRACT.audienceLength);
      expect([grant.lifetime_seconds.minimum, grant.lifetime_seconds.maximum], name).toEqual([
        AGENT_CONTRACT.lifetimeSeconds.min,
        AGENT_CONTRACT.lifetimeSeconds.max,
      ]);
      const budget = api.budget.properties;
      expect([budget.max_concurrent.minimum, budget.max_concurrent.maximum], name).toEqual([
        AGENT_CONTRACT.maxConcurrent.min,
        AGENT_CONTRACT.maxConcurrent.max,
      ]);
      expect([budget.max_starts_per_day.minimum, budget.max_starts_per_day.maximum], name).toEqual([
        AGENT_CONTRACT.maxStartsPerDay.min,
        AGENT_CONTRACT.maxStartsPerDay.max,
      ]);
      expect(api.capability.properties.name.pattern, name).toBe(AGENT_CONTRACT.capabilityName);
      expect(api.capability.properties.version.pattern, name).toBe(AGENT_CONTRACT.capabilityVersion);
    }
    const share = schemas.TargetSharingRequest!.properties;
    const shareName = share.name.anyOf.find((s: Schema) => s.type === 'string');
    expect(shareName.pattern).toBe(AGENT_CONTRACT.shareName);
    expect(shareName.maxLength).toBe(AGENT_CONTRACT.shareNameLength);
    // The request's own maxLength bounds the raw text; the characters Sess keeps are bounded by the
    // response's (and stated in the request's line), which is what a person can be shown.
    const sharing = schemas.TargetResponse!.properties.sharing.properties;
    const kept = (s: Schema) => s.anyOf.find((x: Schema) => x.type === 'string').maxLength;
    expect(kept(sharing.title)).toBe(AGENT_CONTRACT.title);
    expect(kept(sharing.description)).toBe(AGENT_CONTRACT.description);
    expect(kept(sharing.attribution)).toBe(AGENT_CONTRACT.attribution);
    expect(share.description.description).toContain(`at most ${AGENT_CONTRACT.description} characters`);
    expect(share.attribution.description).toContain(`at most ${AGENT_CONTRACT.attribution} characters`);
    // And the tool's input schema states exactly these numbers.
    const p = input.properties;
    expect(p.grant.properties.audiences).toMatchObject({
      minItems: AGENT_CONTRACT.audiences.min,
      maxItems: AGENT_CONTRACT.audiences.max,
      uniqueItems: true,
      items: { pattern: AGENT_CONTRACT.audience, maxLength: AGENT_CONTRACT.audienceLength },
    });
    expect(p.grant.properties.lifetime_seconds).toMatchObject({
      minimum: AGENT_CONTRACT.lifetimeSeconds.min,
      maximum: AGENT_CONTRACT.lifetimeSeconds.max,
    });
    expect(p.budget.properties.max_concurrent).toMatchObject({
      minimum: AGENT_CONTRACT.maxConcurrent.min,
      maximum: AGENT_CONTRACT.maxConcurrent.max,
    });
    expect(p.budget.properties.max_starts_per_day).toMatchObject({
      minimum: AGENT_CONTRACT.maxStartsPerDay.min,
      maximum: AGENT_CONTRACT.maxStartsPerDay.max,
    });
    expect(p.capability.properties.name.pattern).toBe(AGENT_CONTRACT.capabilityName);
    expect(p.capability.properties.version.pattern).toBe(AGENT_CONTRACT.capabilityVersion);
    expect(p.name).toMatchObject({
      pattern: AGENT_CONTRACT.shareName,
      maxLength: AGENT_CONTRACT.shareNameLength,
    });
    expect(p.title.maxLength).toBe(AGENT_CONTRACT.title);
    expect(p.description.maxLength).toBe(AGENT_CONTRACT.description);
    expect(p.attribution.maxLength).toBe(AGENT_CONTRACT.attribution);
  });

  it('places the signed argument lines, word for word, where a host shows them', () => {
    const p = input.properties;
    expect(p.default_expires_in.description).toBe(
      "Advanced. With register or update: how long, in whole seconds, each link the agent makes during a run should stay open: from 30 up to the plan's link lifetime. Sess passes it to the agent with each run as a suggestion and does not enforce it. With register, leave it out to use the plan's lifetime; with update, null clears it.",
    );
    // Changed expectation (proposed): "as the owner's description", since nothing says the owner wrote it.
    expect(p.description.description).toBe(
      "With share: what the agent does, in plain text, shown at the address as the owner's description. At most 500 characters and 4 paragraphs separated by blank lines; never markup. Leave it out to keep what is there; null clears it.",
    );
    expect(p.attribution.description).toBe(
      'With share: one line of plain text, at most 200 characters, naming the data sources the agent uses; people see it at the address. Leave it out to keep what is there; null clears it.',
    );
    expect(p.ask_again.description).toBe(
      'With share: true lets someone who started the agent at the address start it again once their run has finished: a new run that carries nothing over. Off unless set; leave it out to keep what is there.',
    );
    expect(p.enabled.description).toBe(
      'With register or update: false turns the agent off; nothing starts it until it is on again.',
    );
    expect(p.grant.description).toBe(
      'With register or update: the exact origins allowed to start the agent (https://host) and, in lifetime_seconds, how long each allow_start lasts.',
    );
    // Each from the one signed file.
    expect(
      [p.default_expires_in, p.description, p.attribution, p.ask_again, p.enabled, p.grant].map(
        (x) => x.description,
      ),
    ).toEqual([
      AGENT_FIELD_LINES.defaultExpiresIn,
      AGENT_FIELD_LINES.description,
      AGENT_FIELD_LINES.attribution,
      AGENT_FIELD_LINES.askAgain,
      AGENT_FIELD_LINES.enabled,
      AGENT_FIELD_LINES.grant,
    ]);
    // The facts the lines state, against the contract.
    expect(schemas.TargetRegisterRequest!.properties.enabled.type).toBe('boolean');
    expect(schemas.TargetRegisterRequest!.properties.default_expires_in.description).toContain(
      'at least 30 and at most your plan',
    );
    expect(schemas.TargetRegisterRequest!.properties.default_expires_in.description).toContain(
      'does not enforce it',
    );
    expect(schemas.TargetUpdateRequest!.properties.default_expires_in.anyOf).toContainEqual({ type: 'null' });
    expect(schemas.TargetRegisterRequest!.properties.grant.properties.lifetime_seconds.description).toBe(
      'How long an issued grant lives.',
    );
  });

  it('sess_agent’s description says that the result of share gives readiness and what is missing', () => {
    // Changed expectation (proposed): the result's fact stays; whom to tell is gone.
    expect(AGENT_TOOL.description).toContain(
      'For an agent that needs no input to start, share makes its address public. Anyone with that address can start a run. An inbox collects requests to read later without starting a run. The result says whether it can start there yet (canStart) and what is missing. unshare takes it down at once.',
    );
  });
});
