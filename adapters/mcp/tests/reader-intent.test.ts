// Read-only intent through errors: a reader's uncertain outcome never prompts a write on its own.
// Each reader line that names a writer first sends the agent to its owner, and names the writer
// only for what the owner asks; none is retryable, so a host does not re-read on its own.
import { describe, expect, it } from 'vitest';
import { READER_MESSAGES } from '../src/agent-words.js';
import { READ_LINK_MESSAGES } from '../src/answer-words.js';

const WRITERS = /sess_answer|sess_agent|sess_invoke|\bstart\b/;

describe('a reader’s uncertain outcome sends the agent to its owner before any write', () => {
  it.each([
    ['sess_read_link, an answer that may have been accepted', READ_LINK_MESSAGES.unknown],
    ['sess_read_link, a start that may have been accepted', READ_LINK_MESSAGES.startUnknown],
    ['sess_read_run, an unconfirmed start', READER_MESSAGES.runNotConfirmed],
  ])('%s', (_label, line) => {
    const owner = line.indexOf('Tell your owner');
    expect(owner).toBeGreaterThanOrEqual(0);
    const firstWrite = line.slice(owner).search(WRITERS);
    // The writer is named only after "Only if they ask".
    const ask = line.indexOf('Only if they ask');
    expect(ask).toBeGreaterThan(owner);
    if (firstWrite >= 0) expect(owner + firstWrite).toBeGreaterThan(ask);
    expect(line.slice(0, owner)).not.toMatch(/sess_answer|sess_agent|sess_invoke/);
  });
});
