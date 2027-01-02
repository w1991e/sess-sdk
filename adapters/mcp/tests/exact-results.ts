// Loaded before every test file (vitest.config.ts). Every result an official client receives from this
// package's server in any test is held to the exact schema of that tool (EXACT_RESULT_SCHEMAS): every
// object closed, every value listed. The client library validates by the listed schema, which is
// declared open for clients that keep an old list (openResult), so by itself it would no longer notice
// a field or a value this release does not mean to return.
import { Client as ModernClient } from '@modelcontextprotocol/client';
import { Client as V1Client } from '@modelcontextprotocol/sdk/client/index.js';
import { Ajv, type ValidateFunction } from 'ajv';
import { EXACT_RESULT_SCHEMAS, EXACT_STATUS_RESULT_SCHEMAS } from '../src/tools.js';

const ajv = new Ajv({ strict: false, allErrors: true });
const compiled = (schemas: typeof EXACT_RESULT_SCHEMAS) =>
  new Map<string, ValidateFunction>(
    Object.entries(schemas).map(([name, schema]) => [name, ajv.compile(schema)]),
  );
const EXACT = compiled(EXACT_RESULT_SCHEMAS);
const STATUS = compiled(EXACT_STATUS_RESULT_SCHEMAS);

/** What a link's read says of answering: declared from 0.14.0 on, and in no list before it. */
export const DECLARED_IN_0_14: readonly string[] = ['served_at', 'answering', 'shown_answers'];
/** The exact result schema of a tool as it was in 0.13.1: without those, and `state` with no description. */
export function exactBefore0_14(tool: string): { readonly type: string } {
  const exact = EXACT_RESULT_SCHEMAS[tool]!;
  if (tool !== 'sess_read_link' && tool !== 'sess_answer') return exact;
  const { properties } = exact as unknown as {
    properties: { link: { properties: Record<string, Record<string, unknown>> } };
  };
  const before = Object.entries(properties.link.properties)
    .filter(([name]) => !DECLARED_IN_0_14.includes(name))
    .map(([name, field]) => {
      const { description: _, ...rest } = field;
      return [name, name === 'state' ? rest : field];
    });
  // `not` is of the new members alone.
  const { not: _, ...rest } = properties.link as Record<string, unknown>;
  const link = { ...rest, properties: Object.fromEntries(before) };
  return { ...exact, properties: { ...properties, link } } as { readonly type: string };
}

/** Throws unless `structured` is exactly what `tool` may return. */
export function expectExactResult(tool: string, structured: unknown): void {
  // A progress check (`status: true`) and one respondent's read (`session_id`) have their own kinds of
  // result, held to their own exact schemas.
  const own =
    typeof structured === 'object' &&
    structured !== null &&
    ('progress' in structured || 'respondent' in structured);
  const validate = own ? STATUS.get(tool) : EXACT.get(tool);
  if (!validate) throw new Error(`${tool} has no exact result schema`);
  if (!validate(structured))
    throw new Error(
      `${tool} returned what its exact result schema does not have: ${ajv.errorsText(validate.errors)}`,
    );
}

/** The v1 client's own callTool, unchecked: for a test that changes a result on its way on purpose. */
export const officialCallTool = V1Client.prototype.callTool;

type Called = { isError?: unknown; structuredContent?: unknown };
for (const { prototype } of [V1Client, ModernClient] as unknown as {
  prototype: { callTool(request: { name: string }, ...rest: unknown[]): Promise<Called> };
}[]) {
  const original = prototype.callTool;
  prototype.callTool = async function (request, ...rest) {
    const result = await original.call(this, request, ...rest);
    if (!result.isError && EXACT.has(request.name)) expectExactResult(request.name, result.structuredContent);
    return result;
  };
}
