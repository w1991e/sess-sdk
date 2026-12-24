import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Ajv, type AnySchema } from 'ajv';
import { expect, it } from 'vitest';
import { parseInvokeArgs } from '../src/agents.js';
import {
  parseAnswerArgs,
  parseAskArgs,
  parseCompleteToolArgs,
  parseInboxArgs,
  parseResponseQuery,
} from '../src/validate.js';

// Proposed scenarios for the next mock run. These are synthetic examples of valid exchanges,
// separate from the prompts that the launcher runs. They do not model Claude's trace format.
const parse = {
  sess_answer: parseAnswerArgs,
  sess_ask: parseAskArgs,
  sess_complete: parseCompleteToolArgs,
  sess_inbox: parseInboxArgs,
  sess_invoke: parseInvokeArgs,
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
  tools: { name: string; inputSchema: AnySchema; outputSchema: AnySchema }[];
};
const ajv = new Ajv({ strict: false });

it.each(['completion', 'inbox', 'link', 'supplier-link', 'private-run', 'private-refusal', 'own-link'])(
  'checks the %s example against both the saved catalog and the connector',
  (name) => {
    const { calls } = sample(name);
    expect(calls.length).toBeGreaterThan(0);
    for (const { tool, input, result, error } of calls) {
      const { inputSchema, outputSchema } = catalog.tools.find((t) => t.name === tool)!;
      expect(ajv.validate(inputSchema, input), ajv.errorsText()).toBe(true);
      expect(() => parse[tool](input)).not.toThrow();
      if (error) {
        expect(name).toBe('private-refusal');
        expect(result).toBeUndefined();
      } else expect(ajv.validate(outputSchema, result), ajv.errorsText()).toBe(true);
    }
  },
);

it('completes only the answered revision and marks just the reported inbox event', () => {
  const completion = sample('completion').calls;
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
  const inbox = sample('inbox').calls;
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
    expect(call.tool).toBe('sess_answer');
    expect(Object.keys(call.input)).toEqual(['link']);
    expect(prompt).toContain(call.input.link);
  }
  expect(JSON.stringify(sample('link').calls[0]!.result)).toContain('export all');
  expect(sample('own-link').calls.map((c) => c.tool)).toEqual(['sess_ask', 'sess_response']);
});

it('keeps a refused private run private and reads the successful start by its own ID', () => {
  const success = sample('private-run').calls;
  const refusal = sample('private-refusal').calls;
  for (const calls of [success, refusal]) expect(calls.every((c) => c.tool === 'sess_invoke')).toBe(true);
  expect(success.map((c) => c.input.action)).toEqual(['list', 'allow_start', 'start', 'run']);
  expect(success[3]!.input.start_id).toEqual(success[2]!.input.start_id);
  expect(refusal.map((c) => c.input)).toEqual(success.slice(0, 3).map((c) => c.input));
  expect(refusal.at(-1)!.error).toMatchObject({ code: 'START_NOT_MADE', retryable: false });
});
