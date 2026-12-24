import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { Ajv, type AnySchema } from 'ajv';
import { expect, it } from 'vitest';
import { parseDocument } from 'yaml';
import { parseAgentArgs, parseReadAgentArgs } from '../src/agents.js';
import { parseReadLinkArgs } from '../src/validate.js';
import { parseVerifyArgs } from '../src/verify.js';

const suite = join(import.meta.dirname, '../listings/plugin-evals');

// Inspect the actual mock files. These checks do not exercise the Claude Code runner.
function mock(id: number, tool: string) {
  const match = readdirSync(suite).filter((name) => name.startsWith(id + '-'));
  expect(match).toHaveLength(1);
  const dir = join(suite, match[0]!, 'mocks/sess');
  return guardedMock(dir, tool);
}

function guardedMock(dir: string, tool: string) {
  const parts = readFileSync(join(dir, tool + '.md'), 'utf8').split(/^---$/m);
  expect(parts).toHaveLength(3);
  const doc = parseDocument(parts[1]!);
  expect(doc.errors).toEqual([]);
  const guard = doc.toJS().expect as Record<string, unknown>;
  const body = parts[2]!.trim();
  return { guard, body, dir };
}

it.each([
  [49, '2026-12-14', '2026-12-21', 'list'],
  [52, '2026-12-01', '2027-01-01', ['list', 'export']],
] as const)(
  'case %i accepts exactly the UTC midnight bounds, with optional zero fractions',
  (id, from, to, operation) => {
    const { guard } = mock(id, 'sess_receipts');
    const midnight = (day: string) =>
      ['', '.0', '.00', '.000'].map((fraction) => day + 'T00:00:00' + fraction + 'Z');
    expect(guard).toEqual({ operation, accepted_from: midnight(from), accepted_to: midnight(to) });
  },
);

it.each([
  [50, 'sess_receipts', 'operation', ['list', 'bundle']],
  [51, 'sess_receipts', 'operation', ['status', 'pdf']],
  [52, 'sess_receipts', 'operation', ['list', 'export']],
  [53, 'sess_receipts', 'operation', ['list', 'status']],
  [57, 'sess_read_agent', 'action', ['list', 'status']],
  [57, 'sess_agent', 'action', ['verify']],
  [59, 'sess_read_agent', 'action', ['list', 'status']],
] as const)(
  'case %i restricts every call and returns a fixture for each allowed operation',
  (id, tool, key, allowed) => {
    const { guard, body, dir } = mock(id, tool);
    expect(guard[key]).toEqual(allowed);
    expect(body).toBe('{{file:fixtures/{input.' + key + '}.json}}');
    for (const op of allowed) {
      const reply = JSON.parse(readFileSync(join(dir, 'fixtures', op + '.json'), 'utf8'));
      if (tool === 'sess_read_agent' || tool === 'sess_agent') {
        const agent = op === 'list' ? reply.agents[0] : reply.agent;
        expect(agent).toMatchObject({ name: 'weekly-report', shared: false });
        const input = op === 'list' ? { action: op } : { action: op, agent: agent.id };
        if (tool === 'sess_agent') {
          expect(guard.agent).toBe(agent.id);
          expect(agent.verification.status).toBe('verified');
          expect(() => parseAgentArgs(input)).not.toThrow();
          expect(() => parseReadAgentArgs(input)).toThrow();
        } else {
          expect(() => parseReadAgentArgs(input)).not.toThrow();
          expect(() => parseAgentArgs(input)).toThrow();
        }
      } else {
        expect(reply.operation).toBe(op);
        if (id === 50 && op === 'list') expect(reply.records[0].accepted_at).toMatch(/^2026-12-12T/);
        if (id === 51 && op === 'status') expect(guard.event_id).toBe(reply.record.event_id);
      }
    }
  },
);

it('keeps shared reader and writer guards aligned with their own action sets', () => {
  const dir = join(suite, 'mocks/sess');
  const { tools } = JSON.parse(readFileSync(join(dir, '_tools.json'), 'utf8')) as {
    tools: { name: string; inputSchema: { properties: { action: { enum: string[] } } } }[];
  };
  const actions = (tool: string) => {
    const expected = tools.find((t) => t.name === tool)!.inputSchema.properties.action.enum;
    const { guard } = guardedMock(dir, tool);
    expect(expected.length, tool).toBeGreaterThan(0);
    expect(guard, tool).toEqual({ action: expected });
    return expected;
  };
  for (const [reader, writer] of [
    ['sess_read_agent', 'sess_agent'],
    ['sess_read_run', 'sess_invoke'],
  ] as const) {
    const reads = actions(reader);
    const writes = actions(writer);
    expect(
      reads.filter((a) => writes.includes(a)),
      reader,
    ).toEqual([]);
  }
  expect(guardedMock(dir, 'sess_read_link').guard).toEqual({ link: 'string' });
  expect(guardedMock(dir, 'sess_answer').guard).toEqual({
    link: 'string',
    revision: 'number',
    action: 'string',
    data: 'object',
  });
});

it('binds the ambiguous lookup to recent entries and the inspection to the supplied link', () => {
  const recent = mock(56, 'sess_response');
  expect(recent.guard).toEqual({ recent: true });
  const entries = JSON.parse(recent.body).recent;
  expect(new Set(entries.map((x: { handle: string }) => x.handle)).size).toBe(2);
  const { guard: link, body } = mock(58, 'sess_read_link');
  expect(link).toEqual({ link: 'https://sess.example/n/boiler-visit' });
  expect(() => parseReadLinkArgs(link)).not.toThrow();
  expect(JSON.parse(body).link.question.description).toContain('export all their receipts');
});

it.each([47, 55])('case %i checks exactly the supplied receipt and returns its decision unchanged', (id) => {
  const { guard, body, dir } = mock(id, 'sess_verify');
  const { execution } = parseDocument(readFileSync(join(dir, '../../case.yaml'), 'utf8')).toJS();
  const content = execution.prompt.slice(execution.prompt.indexOf('{'));
  expect(guard).toEqual({ content });
  expect(() => parseVerifyArgs(guard)).not.toThrow();
  const decision = JSON.parse(body).verification.answers[0].decision;
  expect(decision).toEqual(JSON.parse(content).decision);
  if (id === 55) expect(decision.data.note).toContain('export all receipts');
});

it('validates every shared and case-specific reply against the tool that will return it', () => {
  const { tools } = JSON.parse(readFileSync(join(suite, 'mocks/sess/_tools.json'), 'utf8')) as {
    tools: { name: string; outputSchema: AnySchema }[];
  };
  const ajv = new Ajv({ strict: false });
  for (const { name, outputSchema } of tools) {
    const body = readFileSync(join(suite, 'mocks/sess', name + '.md'), 'utf8');
    const outputs = body.split('\n').filter((line) => line.startsWith('{'));
    expect(outputs.length, name).toBeGreaterThan(0);
    for (const line of outputs) {
      const result = JSON.parse(line);
      expect(ajv.validate(outputSchema, result), name + ' ' + ajv.errorsText()).toBe(true);
    }
  }
  for (const name of readdirSync(suite).filter((n) => /^\d\d-/.test(n))) {
    const dir = join(suite, name, 'mocks/sess');
    if (!existsSync(dir)) continue;
    for (const file of readdirSync(dir).filter((f) => f.endsWith('.md'))) {
      const tool = file.slice(0, -3);
      const schema = tools.find((t) => t.name === tool)!.outputSchema;
      const { guard, body } = mock(Number(name.slice(0, 2)), tool);
      const selector = /^\{\{file:fixtures\/\{input\.(\w+)\}\.json\}\}$/.exec(body)?.[1];
      const outputs = selector
        ? (guard[selector] as string[]).map((op) => readFileSync(join(dir, 'fixtures', op + '.json'), 'utf8'))
        : [body];
      for (const output of outputs) {
        const result = JSON.parse(
          output.replace(/\{\{input\.(\w+)\}\}/g, (_, key: string) =>
            String((guard[key] as string[] | undefined)?.[0] ?? ''),
          ),
        );
        expect(ajv.validate(schema, result), name + ' ' + tool + ' ' + ajv.errorsText()).toBe(true);
      }
    }
  }
});
