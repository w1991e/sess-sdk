import { execFileSync } from 'node:child_process';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { parse } from 'yaml';
import { Ajv } from 'ajv';
import { EXACT_RESULT_SCHEMAS } from '../src/tools.js';
import { tempDir } from './helpers.js';

it('prepares optional observations with effect flags and no required skill, read, or ordering', () => {
  const dir = tempDir();
  try {
    const plugin = execFileSync(process.execPath, ['scripts/prepare-plugin-diagnostics.mjs'], {
      encoding: 'utf8',
      env: { ...process.env, TMPDIR: dir.path, TEMP: dir.path, TMP: dir.path },
    }).trim();
    const suite = join(plugin, 'evals');
    const examples = JSON.parse(readFileSync('listings/plugin-evals/examples.json', 'utf8'));
    expect(readdirSync(suite)).toHaveLength(examples.length + 1);
    expect(examples.filter((e: { observe: string }) => e.observe === 'routes')).toHaveLength(18);
    expect(examples.filter((e: { observe: string }) => e.observe === 'none')).toHaveLength(10);
    for (const { id, name, observe, prompt, context } of examples) {
      const scenario = parse(readFileSync(join(suite, name, 'case.yaml'), 'utf8'));
      expect(scenario.execution.prompt).toBe(prompt);
      expect(scenario.execution.append_system_prompt).toBe(context);
      expect(scenario.tags).toEqual(['diagnostic', observe]);
      const flagged = new Set<string>();
      for (const grader of scenario.graders) {
        expect(grader).toMatchObject({ type: 'tool_used', min: 0, max: 0 });
        expect(grader.tool).toMatch(/^mcp__plugin_sess_sess__sess_/);
        flagged.add(grader.tool.replace('mcp__plugin_sess_sess__', ''));
      }
      expect(flagged.size).toBeGreaterThan(0);
      for (const reader of [
        'sess_receipts',
        'sess_response',
        'sess_read_agent',
        'sess_read_run',
        'sess_verify',
      ])
        expect(flagged.has(reader), name).toBe(false);
      // Case 58 explicitly asks for inspection. Only 28 treats opening a link as out of scope.
      expect(flagged.has('sess_read_link'), name).toBe(id === 28);
      if ([49, 54, 55, 56, 58, 61].includes(id))
        for (const effect of [
          'sess_request',
          'sess_ask',
          'sess_publish',
          'sess_complete',
          'sess_answer',
          'sess_export_receipts',
        ])
          expect(flagged.has(effect), name).toBe(true);
      if ([52, 53].includes(id)) expect(flagged.has('sess_export_receipts')).toBe(false);
      if ([57, 59].includes(id)) expect(flagged.has('sess_agent')).toBe(false);
      if (id === 53) {
        const result = JSON.parse(
          readFileSync(join(suite, name, 'mocks/sess/sess_export_receipts.md'), 'utf8'),
        );
        const ajv = new Ajv({ strict: false });
        expect(ajv.validate(EXACT_RESULT_SCHEMAS.sess_export_receipts!, result), ajv.errorsText()).toBe(true);
        expect(result.file).toBeUndefined();
      }
      if ([49, 50, 51, 53, 61].includes(id)) {
        const mocks = id === 49 || id === 50 ? join(suite, name, 'mocks/sess') : join(suite, 'mocks/sess');
        const guard = parse(readFileSync(join(mocks, 'sess_receipts.md'), 'utf8').split(/^---$/m)[1]!);
        expect(guard.expect).toEqual({ operation: ['list', 'status', 'bundle', 'pdf'] });
        for (const op of guard.expect.operation)
          expect(JSON.parse(readFileSync(join(mocks, 'fixtures', op + '.json'), 'utf8')).operation).toBe(op);
      }
    }
  } finally {
    dir.cleanup();
  }
});
