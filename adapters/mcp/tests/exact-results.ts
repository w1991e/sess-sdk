// Loaded before every test file (vitest.config.ts). Every result an official client receives from this
// package's server in any test is held to the exact schema of that tool (EXACT_RESULT_SCHEMAS): every
// object closed, every value listed. The client library validates by the listed schema, which is
// declared open for clients that keep an old list (openResult), so by itself it would no longer notice
// a field or a value this release does not mean to return.
import { Client as ModernClient } from '@modelcontextprotocol/client';
import { Client as V1Client } from '@modelcontextprotocol/sdk/client/index.js';
import { Ajv, type ValidateFunction } from 'ajv';
import { EXACT_RESULT_SCHEMAS } from '../src/tools.js';

const ajv = new Ajv({ strict: false, allErrors: true });
const EXACT = new Map<string, ValidateFunction>(
  Object.entries(EXACT_RESULT_SCHEMAS).map(([name, schema]) => [name, ajv.compile(schema)]),
);

/** Throws unless `structured` is exactly what `tool` may return. */
export function expectExactResult(tool: string, structured: unknown): void {
  const validate = EXACT.get(tool);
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
