// The README's refusals: what a connection is told about a handle whose Session or Ask Sess has
// deleted at the end of its retention period. The line is the signed reference form, word for
// word; it stands once, in "Error classes", where HANDLE_NOT_FOUND's class is given.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const README = readFileSync(join(import.meta.dirname, '..', 'README.md'), 'utf8');
/** The README's prose with each line break read as a space (Markdown wraps it). */
const prose = (text: string) => text.replace(/\s*\n\s*/g, ' ');

const RETENTION_LINE =
  'After a Session or Ask is deleted at the end of its retention period, a lookup of its handle ' +
  'through a connection answers `HANDLE_NOT_FOUND`.';

describe('the README’s refusals', () => {
  it('says once, in Error classes, that a deleted Session’s or Ask’s handle answers HANDLE_NOT_FOUND', () => {
    const whole = prose(README);
    expect(whole.split(RETENTION_LINE)).toHaveLength(2);
    const start = README.indexOf('\n### Error classes\n');
    const end = README.indexOf('\n## ', start + 1);
    expect(start).toBeGreaterThan(-1);
    expect(prose(README.slice(start, end))).toContain(RETENTION_LINE);
    // The narrower form ("through the connection that made it") is not the one placed: another
    // connection gets the same answer, so the line says "through a connection".
    expect(whole).not.toContain('through the connection that made it answers');
  });
});
