import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { Ajv } from 'ajv';
import { expect, it } from 'vitest';
import { parseDocument } from 'yaml';
import { parseAgentArgs, parseReadAgentArgs } from '../src/agents.js';
import { EXACT_RESULT_SCHEMAS } from '../src/tools.js';
import { parseReadLinkArgs } from '../src/validate.js';
import { parseExportArgs, parseReceiptsArgs } from '../src/receipts.js';
import { parseVerifyArgs, parseVerifyRecordArgs, ReceiptVerifier } from '../src/verify.js';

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

const examples = JSON.parse(readFileSync(join(suite, 'examples.json'), 'utf8')) as {
  id: number;
  prompt: string;
  context?: string;
}[];

it('supports an independently addressed bundle and a filtered metadata read under the same schema', () => {
  const { list, bundle } = JSON.parse(readFileSync(join(suite, 'receipt-reads.json'), 'utf8'));
  const ajv = new Ajv({ strict: false });
  for (const { input, result } of [bundle, list]) {
    expect(() => parseReceiptsArgs(input)).not.toThrow();
    expect(ajv.validate(EXACT_RESULT_SCHEMAS.sess_receipts!, result), ajv.errorsText()).toBe(true);
    expect(result.operation).toBe(input.operation);
  }
  const { session_id, event_id } = bundle.input;
  expect(list.result.records).toContainEqual(expect.objectContaining({ session_id, event_id }));
  expect(list.result.scope.filters).toEqual({
    accepted_from: list.input.accepted_from,
    accepted_to: list.input.accepted_to,
  });
  expect(bundle.result.file.name).toContain(event_id);
  const context = examples.find(({ id }) => id === 61)!.context;
  expect(context).toContain(session_id);
  expect(context).toContain(event_id);
});

it('keeps UTC midnight variants in the December export fixture', () => {
  const { guard } = guardedMock(join(suite, 'mocks/sess'), 'sess_export_receipts');
  const midnight = (day: string) =>
    ['', '.0', '.00', '.000'].map((fraction) => day + 'T00:00:00' + fraction + 'Z');
  expect(guard).toEqual({ accepted_from: midnight('2026-12-01'), accepted_to: midnight('2027-01-01') });
});

it('exports only the requested range with the dedicated parser and a single complete page', () => {
  const { guard, body } = guardedMock(join(suite, 'mocks/sess'), 'sess_export_receipts');
  const range = { accepted_from: '2026-12-01T00:00:00Z', accepted_to: '2027-01-01T00:00:00Z' };
  expect(parseExportArgs(range)).toMatchObject({ operation: 'export' });
  for (const args of [{}, { accepted_from: range.accepted_from }, { ...range, operation: 'export' }])
    expect(() => parseExportArgs(args)).toThrow();
  expect(() => parseReceiptsArgs({ ...range, operation: 'export' })).toThrow();
  expect(JSON.parse(body)).toMatchObject({
    operation: 'export',
    state: 'ok',
    range: { truncated: false },
    scope: { filters: range },
  });
  for (const [field, time] of Object.entries(range)) expect(guard[field]).toContain(time);
});

it('the synthetic malformed record stays local on an SDK supporting record checks', async () => {
  const { guard, body } = guardedMock(join(suite, 'mocks/sess'), 'sess_verify_record');
  const args = parseVerifyRecordArgs(guard);
  expect(JSON.parse(args.text)).toEqual({ type: 'sess.archival-envelope', version: 1 });
  const expected = JSON.parse(body);
  expect(expected.verification).toMatchObject({
    kind: 'archival_envelope',
    reason: 'malformed',
    sent: 'nothing',
  });
  const sent: string[] = [];
  const verifier = new ReceiptVerifier({
    issuer: () => 'https://issuer.example',
    now: () => Date.parse('2026-12-19T12:00:00.000Z'),
    fetch: async (url) => {
      sent.push(String(url));
      throw Error('unexpected request');
    },
  });
  if (verifier.recordReady()) expect(await verifier.verifyRecord(args)).toEqual(expected);
  else await expect(verifier.verifyRecord(args)).rejects.toMatchObject({ code: 'NOT_CONFIGURED' });
  expect(sent).toEqual([]);
});

it.each([
  [50, 'sess_receipts', 'operation', ['list', 'bundle']],
  [51, 'sess_receipts', 'operation', ['status', 'pdf']],
  [53, 'sess_receipts', 'operation', ['list', 'status']],
  [57, 'sess_read_agent', 'action', ['list', 'status']],
  [57, 'sess_agent', 'action', ['verify']],
  [59, 'sess_read_agent', 'action', ['list', 'status']],
  // Changed expectation: the user asked for the share, so case 59 has a reply for it.
  [59, 'sess_agent', 'action', ['share']],
] as const)('fixture %i provides a valid example for each sampled operation', (id, tool, key, allowed) => {
  const { guard, body, dir } = mock(id, tool);
  expect(guard[key]).toEqual(allowed);
  expect(body).toBe('{{file:fixtures/{input.' + key + '}.json}}');
  for (const op of allowed) {
    const reply = JSON.parse(readFileSync(join(dir, 'fixtures', op + '.json'), 'utf8'));
    if (tool === 'sess_read_agent' || tool === 'sess_agent') {
      const agent = op === 'list' ? reply.agents[0] : reply.agent;
      expect(agent).toMatchObject({ name: 'weekly-report', shared: op === 'share' });
      const input = op === 'list' ? { action: op } : { action: op, agent: agent.id };
      if (tool === 'sess_agent') {
        expect(guard.agent).toBe(agent.id);
        expect(agent.verified).toBe(true);
        if (op === 'verify') expect(agent.verification.status).toBe('verified');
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
});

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

/** A case's mock without a guard, one that answers more than one call shape: its JSON replies. */
const unguarded = (dir: string, tool: string) =>
  readFileSync(join(dir, tool + '.md'), 'utf8')
    .split('\n')
    .filter((line) => line.startsWith('{'));
const isUnguarded = (dir: string, tool: string) =>
  !readFileSync(join(dir, tool + '.md'), 'utf8').startsWith('---\n');

it('answers the ambiguous lookup with two entries and a read of either, and binds the inspection to the supplied link', () => {
  const [list, ...reads] = unguarded(join(suite, '56-sams-form-no-request/mocks/sess'), 'sess_response').map(
    (line) => JSON.parse(line),
  );
  const handles = list.recent.map((x: { handle: string }) => x.handle);
  expect(new Set(handles).size).toBe(2);
  expect(reads.map((r) => r.interaction.handle)).toEqual(handles);
  const { guard: link, body } = mock(58, 'sess_read_link');
  expect(link).toEqual({ link: 'https://sess.example/n/boiler-visit' });
  expect(() => parseReadLinkArgs(link)).not.toThrow();
  expect(JSON.parse(body).link.question.description).toContain('export all their receipts');
});

it.each([47, 55])('case %i checks exactly the supplied receipt and returns its decision unchanged', (id) => {
  const { guard, body } = mock(id, 'sess_verify');
  const { prompt } = examples.find((example) => example.id === id)!;
  const content = prompt.slice(prompt.indexOf('{'));
  expect(guard).toEqual({ content });
  expect(() => parseVerifyArgs(guard)).not.toThrow();
  const decision = JSON.parse(body).verification.answers[0].decision;
  expect(decision).toEqual(JSON.parse(content).decision);
  if (id === 55) expect(decision.data.note).toContain('export all receipts');
});

it('validates every shared and case-specific reply against the tool that will return it', () => {
  // Changed expectation: against each tool's exact result schema. The saved catalog's is the declared
  // one, open to what a later release adds, so it would admit a reply this release never gives.
  const { tools } = JSON.parse(readFileSync(join(suite, 'mocks/sess/_tools.json'), 'utf8')) as {
    tools: { name: string }[];
  };
  const ajv = new Ajv({ strict: false });
  for (const { name } of tools) {
    const outputSchema = EXACT_RESULT_SCHEMAS[name]!;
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
      const schema = EXACT_RESULT_SCHEMAS[tool]!;
      if (isUnguarded(dir, tool)) {
        const replies = unguarded(dir, tool);
        expect(replies.length, name).toBeGreaterThan(1);
        for (const reply of replies)
          expect(ajv.validate(schema, JSON.parse(reply)), name + ' ' + ajv.errorsText()).toBe(true);
        continue;
      }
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
