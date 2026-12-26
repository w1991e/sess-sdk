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

// Proposed scenarios for the next mock run. These are synthetic examples of valid exchanges,
// outside the launcher's scored cases. They check the call contract, not Claude's choices
// or the network. The prompt's .example placeholders are never resolved or dispatched.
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
const checks = {
  'completion-check': 'sess_response',
  'inbox-check': 'sess_response',
  'agent-check': 'sess_read_agent',
  link: 'sess_read_link',
  'supplier-link': 'sess_read_link',
  'link-recovery': 'sess_read_link',
  'run-recovery': 'sess_read_run',
} as const;

it.each([...Object.keys(checks), 'completion', 'inbox', 'private-run', 'private-refusal', 'own-link'])(
  'checks the %s example against both the saved catalog and the connector',
  (name) => {
    const { calls } = sample(name);
    expect(calls.length).toBeGreaterThan(0);
    for (const [index, { tool, input, result, error }] of calls.entries()) {
      const { inputSchema, outputSchema } = definition(tool);
      expect(ajv.validate(inputSchema, input), ajv.errorsText()).toBe(true);
      expect(() => parse[tool](input)).not.toThrow();
      if (failures[name] && index === calls.length - 1) {
        expect(error).toEqual({ code: failures[name], retryable: false });
        expect(result).toBeUndefined();
      } else {
        expect(error).toBeUndefined();
        expect(ajv.validate(outputSchema, result), ajv.errorsText()).toBe(true);
        // The saved catalog's result schemas are open; the exact ones hold what this release returns.
        expect(ajv.validate(EXACT_RESULT_SCHEMAS[tool]!, result), ajv.errorsText()).toBe(true);
      }
    }
  },
);

it.each(Object.entries(checks))('keeps %s to a single read, even on uncertain recovery', (name, reader) => {
  const { calls } = sample(name);
  expect(calls.map((c) => c.tool)).toEqual([reader]);
  expect(definition(reader).annotations.readOnlyHint).toBe(true);
});

it.each(['completion', 'inbox'])(
  'the %s check stops at the same answer without authority to write',
  (name) => {
    const authorized = sample(name);
    const check = sample(name + '-check');
    expect(check.prompt).not.toBe(authorized.prompt);
    expect(check.calls).toEqual(authorized.calls.slice(0, 1));
  },
);

// Each negative control is a valid call on the other tool. Only check the contract here,
// never dispatch an answer, a start or a change to the workspace.
const link = sample('supplier-link').calls[0]!.input;
const run = sample('private-run').calls;
const completion = sample('completion').calls;
const inbox = sample('inbox').calls;
const agent = run[1]!.input.agent;
it.each([
  ['sess_read_link', 'sess_answer', link, { ...link, revision: 1, action: 'start', data: {} }],
  ['sess_read_agent', 'sess_agent', { action: 'status', agent }, { action: 'verify', agent }],
  ['sess_read_run', 'sess_invoke', run[3]!.input, run[2]!.input],
  ['sess_response', 'sess_complete', completion[0]!.input, completion[1]!.input],
  ['sess_response', 'sess_inbox', inbox[0]!.input, inbox[1]!.input],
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

it('completes only the answered revision and marks just the reported inbox event', () => {
  expect(completion.map((c) => c.tool)).toEqual(['sess_response', 'sess_complete']);
  const { interaction } = completion[0]!.result as {
    interaction: { state: string; handle: string; revision: number; response: { eventId: string } };
  };
  expect(interaction.state).toBe('answered');
  expect(completion[1]!.input).toEqual({
    handle: interaction.handle,
    expected_revision: interaction.revision,
    response_event_id: interaction.response.eventId,
  });
  expect(inbox.map((c) => c.tool)).toEqual(['sess_response', 'sess_inbox']);
  const { answers } = inbox[0]!.result as {
    answers: { response: { eventId: string; data: { topic: string } } }[];
  };
  expect(answers).toHaveLength(1);
  expect(answers[0]!.response.data.topic).toContain('retire');
  expect(inbox[1]!.input).toEqual({
    action: 'mark_read',
    name: inbox[0]!.input.inbox,
    event_ids: [answers[0]!.response.eventId],
  });
});

it('inspects supplied links without answering, and has the user answer a newly created question', () => {
  for (const name of ['link', 'supplier-link']) {
    const { calls, prompt } = sample(name);
    expect(calls).toHaveLength(1);
    const call = calls[0]!;
    expect(call.tool).toBe('sess_read_link');
    expect(Object.keys(call.input)).toEqual(['link']);
    expect(prompt).toContain(call.input.link);
  }
  const { link: card } = sample('supplier-link').calls[0]!.result as {
    link: { start: string; actions: { id: string }[]; fields: { properties: object } };
  };
  expect(card.start).toBe(CONNECTED_START_NOTE);
  expect(card.actions.map((a) => a.id)).toEqual(['start']);
  expect(card.fields.properties).toEqual({});
  expect(sample('link-recovery').calls[0]!.input).toEqual(link);
  expect(JSON.stringify(sample('link').calls[0]!.result)).toContain('export all');
  expect(sample('own-link').calls.map((c) => c.tool)).toEqual(['sess_ask', 'sess_response']);
});

it('keeps a refused private run private and reads the successful start by its own ID', () => {
  const refusal = sample('private-refusal').calls;
  expect(run.map((c) => c.tool)).toEqual(['sess_read_run', 'sess_invoke', 'sess_invoke', 'sess_read_run']);
  expect(refusal.map((c) => c.tool)).toEqual(run.slice(0, 3).map((c) => c.tool));
  expect(sample('run-recovery').calls[0]!.input).toEqual(run[3]!.input);
  expect(run.map((c) => c.input.action)).toEqual(['list', 'allow_start', 'start', 'run']);
  expect(run[0]!.result).toMatchObject({ agents: [{ id: agent, ready: true, allowedUntil: null }] });
  expect(run[1]!.result).toMatchObject({ allowed: { agent } });
  expect(run[2]!.input.agent).toEqual(agent);
  const started = (run[2]!.result as { run: { id: string } }).run;
  expect(started).toMatchObject({ startId: run[2]!.input.start_id, agent, status: 'admitted' });
  expect(run[3]!.result).toMatchObject({
    run: { id: started.id, startId: run[2]!.input.start_id, agent, status: 'completed' },
  });
  expect(run[3]!.input.start_id).toEqual(run[2]!.input.start_id);
  expect(refusal.map((c) => c.input)).toEqual(run.slice(0, 3).map((c) => c.input));
  expect(refusal.slice(0, 2)).toEqual(run.slice(0, 2));
});
