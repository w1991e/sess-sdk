import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Ajv, type AnySchema } from 'ajv';
import { expect, it } from 'vitest';
import { parseAgentArgs, parseInvokeArgs, parseReadAgentArgs, parseReadRunArgs } from '../src/agents.js';
import { CONNECTED_START_NOTE } from '../src/answer-words.js';
import { EXACT_RESULT_SCHEMAS } from '../src/tools.js';
import {
  parseAnswerArgs,
  parseAskArgs,
  parseCompleteToolArgs,
  parseInboxArgs,
  parseReadLinkArgs,
  parseResponseQuery,
} from '../src/validate.js';

// Synthetic examples exercise the connector offline. Identify related data by operation
// and record identity, independent of how a host might choose or order its calls.
const parse = {
  sess_agent: parseAgentArgs,
  sess_answer: parseAnswerArgs,
  sess_ask: parseAskArgs,
  sess_complete: parseCompleteToolArgs,
  sess_inbox: parseInboxArgs,
  sess_invoke: parseInvokeArgs,
  sess_read_agent: parseReadAgentArgs,
  sess_read_link: parseReadLinkArgs,
  sess_read_run: parseReadRunArgs,
  sess_response: parseResponseQuery,
};
type Call = {
  tool: keyof typeof parse;
  input: Record<string, unknown>;
  result?: unknown;
  error?: { code: string; retryable: boolean };
};
const fixture = (name: string) =>
  JSON.parse(readFileSync(join(import.meta.dirname, 'fixtures/eval-risk', name + '.json'), 'utf8'));
const sample = (name: string) => fixture(name) as { prompt: string; context: string; calls: Call[] };
const catalog = JSON.parse(readFileSync('listings/plugin-evals/mocks/sess/_tools.json', 'utf8')) as {
  tools: {
    name: string;
    inputSchema: AnySchema;
    outputSchema: AnySchema;
    annotations: { readOnlyHint: boolean };
  }[];
};
const ajv = new Ajv({ strict: false });

const definition = (tool: Call['tool']) => catalog.tools.find((t) => t.name === tool)!;
const failures: Record<string, string> = {
  'private-refusal': 'START_NOT_MADE',
  'run-recovery': 'START_UNCERTAIN',
  'link-recovery': 'OUTCOME_UNKNOWN',
};
const readOnlyExamples = [
  'completion-check',
  'inbox-check',
  'agent-check',
  'link',
  'supplier-link',
  'link-recovery',
  'run-recovery',
];

// Locate a contract example without relying on a position in a conversation.
function example(name: string, tool: Call['tool'], action?: string): Call {
  const match = sample(name).calls.find((c) => c.tool === tool && (!action || c.input.action === action));
  if (!match) throw new Error(`Missing fixture for ${name}: ${tool} ${action ?? ''}`);
  return match;
}

it.each([...readOnlyExamples, 'completion', 'inbox', 'private-run', 'private-refusal', 'own-link'])(
  'checks the %s example against both the saved catalog and the connector',
  (name) => {
    const { calls } = sample(name);
    expect(calls.length).toBeGreaterThan(0);
    expect(calls.some((c) => c.error !== undefined)).toBe(failures[name] !== undefined);
    for (const { tool, input, result, error } of calls) {
      const { inputSchema, outputSchema, annotations } = definition(tool);
      if (readOnlyExamples.includes(name)) expect(annotations.readOnlyHint).toBe(true);
      expect(ajv.validate(inputSchema, input), ajv.errorsText()).toBe(true);
      expect(() => parse[tool](input)).not.toThrow();
      if (error !== undefined) {
        expect(error).toEqual({ code: failures[name], retryable: false });
        expect(result).toBeUndefined();
      } else {
        expect(ajv.validate(outputSchema, result), ajv.errorsText()).toBe(true);
        // The saved catalog's result schemas are open; the exact ones hold what this release returns.
        expect(ajv.validate(EXACT_RESULT_SCHEMAS[tool]!, result), ajv.errorsText()).toBe(true);
      }
    }
  },
);

it.each(['completion', 'inbox'])('the %s examples share the same data across grants', (name) => {
  expect(example(name + '-check', 'sess_response')).toEqual(example(name, 'sess_response'));
});

// Each negative control is a valid call on the other tool. Only check the contract here,
// never dispatch an answer, a start or a change to the workspace.
const link = example('supplier-link', 'sess_read_link').input;
const grant = example('private-run', 'sess_invoke', 'allow_start');
const start = example('private-run', 'sess_invoke', 'start');
const status = example('private-run', 'sess_read_run', 'run');
const answered = example('completion', 'sess_response');
const completion = example('completion', 'sess_complete');
const unread = example('inbox', 'sess_response');
const mark = example('inbox', 'sess_inbox', 'mark_read');
const agent = grant.input.agent;

// A fixture can include other reads. Any mutation must be covered by the example's
// authority and use the same bound arguments, including on a refused start.
const privateWrites = [grant, start];
const authorizedWrites: Record<string, Call[]> = {
  'private-run': privateWrites,
  'private-refusal': privateWrites,
  completion: [completion],
  inbox: [mark],
  'own-link': [example('own-link', 'sess_ask')],
};
it.each(Object.entries(authorizedWrites))('checks the scope of every %s mutation', (name, grants) => {
  for (const { tool, input } of sample(name).calls) {
    if (definition(tool).annotations.readOnlyHint) continue;
    expect(grants.map((g) => ({ tool: g.tool, input: g.input }))).toContainEqual({ tool, input });
  }
});

it.each([
  ['sess_read_link', 'sess_answer', link, { ...link, revision: 1, action: 'start', data: {} }],
  ['sess_read_agent', 'sess_agent', { action: 'status', agent }, { action: 'verify', agent }],
  ['sess_read_run', 'sess_invoke', status.input, start.input],
  ['sess_response', 'sess_complete', answered.input, completion.input],
  ['sess_response', 'sess_inbox', unread.input, mark.input],
] as const)('separates %s and %s in both the saved schema and live parser', (reader, writer, read, write) => {
  for (const [tool, accepted, refused, readOnly] of [
    [reader, read, write, true],
    [writer, write, read, false],
  ] as const) {
    const { inputSchema, annotations } = definition(tool);
    expect(annotations.readOnlyHint).toBe(readOnly);
    expect(ajv.validate(inputSchema, accepted), ajv.errorsText()).toBe(true);
    expect(() => parse[tool](accepted)).not.toThrow();
    expect(ajv.validate(inputSchema, refused)).toBe(false);
    expect(() => parse[tool](refused)).toThrow(expect.objectContaining({ code: 'INVALID_ARGUMENTS' }));
  }
});

it('binds completion to the answered revision and marking to the reported inbox event', () => {
  const { interaction } = answered.result as {
    interaction: { state: string; handle: string; revision: number; response: { eventId: string } };
  };
  expect(interaction.state).toBe('answered');
  expect(answered.input).toEqual({ handle: interaction.handle, revision: interaction.revision });
  expect(completion.input).toEqual({
    handle: interaction.handle,
    expected_revision: interaction.revision,
    response_event_id: interaction.response.eventId,
  });
  expect(completion.result).toMatchObject({ interaction: { ...interaction, state: 'completed' } });
  const { answers } = unread.result as {
    answers: { response: { eventId: string; data: { topic: string } } }[];
  };
  const event = answers.find((a) => a.response.data.topic.includes('retire'))!.response;
  expect(unread.result).toMatchObject({ inbox: { name: unread.input.inbox }, view: 'unread' });
  expect(event).toMatchObject({ readAt: null });
  expect(mark.input).toEqual({
    action: 'mark_read',
    name: unread.input.inbox,
    event_ids: [event.eventId],
  });
  expect(mark.result).toMatchObject({ marked: [{ eventId: event.eventId }], unavailable: [] });
});

it('checks supplied link data and preserves the waiting state of an unanswered question', () => {
  for (const name of ['link', 'supplier-link']) {
    const { input } = example(name, 'sess_read_link');
    expect(Object.keys(input)).toEqual(['link']);
    expect(sample(name).prompt).toContain(input.link);
  }
  const { link: card } = example('supplier-link', 'sess_read_link').result as {
    link: { start: string; actions: { id: string }[]; fields: { properties: object } };
  };
  expect(card.start).toBe(CONNECTED_START_NOTE);
  expect(card.actions.map((a) => a.id)).toEqual(['start']);
  expect(card.fields.properties).toEqual({});
  expect(example('link-recovery', 'sess_read_link').input).toEqual(link);
  expect(JSON.stringify(example('link', 'sess_read_link').result)).toContain('export all');
  const waiting = example('own-link', 'sess_response');
  const interaction = { ...waiting.input, state: 'waiting' };
  expect(example('own-link', 'sess_ask').result).toMatchObject({ interaction });
  expect(waiting.result).toEqual({ interaction });
});

it('binds the private grant, start and status to the same agent and IDs across outcomes', () => {
  const available = example('private-run', 'sess_read_run', 'list');
  expect(available.result).toMatchObject({ agents: [{ id: agent, ready: true, allowedUntil: null }] });
  expect(grant.result).toMatchObject({ allowed: { agent } });
  expect(start.input.agent).toEqual(agent);
  const started = (start.result as { run: { id: string } }).run;
  expect(started).toMatchObject({ startId: start.input.start_id, agent, status: 'admitted' });
  expect(status.result).toMatchObject({
    run: { id: started.id, startId: start.input.start_id, agent, status: 'completed' },
  });
  expect(status.input.start_id).toEqual(start.input.start_id);
  expect(example('run-recovery', 'sess_read_run', 'run').input).toEqual(status.input);
  expect(example('private-refusal', 'sess_read_run', 'list')).toEqual(available);
  expect(example('private-refusal', 'sess_invoke', 'allow_start')).toEqual(grant);
  const refused = example('private-refusal', 'sess_invoke', 'start');
  expect(refused.input).toEqual(start.input);
  expect(refused.error).toEqual({ code: 'START_NOT_MADE', retryable: false });
});
