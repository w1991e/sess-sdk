// A reader's uncertain outcome: what may have happened, that the read cannot settle it, and the one
// call that can, the identical one. Changed expectation (proposed): the lines no longer send the agent
// to its owner first; that only the identical call is named, never a new answer or a new start, stays.
import { describe, expect, it } from 'vitest';
import { READER_MESSAGES } from '../src/agent-words.js';
import { READ_LINK_MESSAGES } from '../src/answer-words.js';

describe('a reader’s uncertain outcome names only the identical call', () => {
  it.each([
    [
      'sess_read_link, an answer that may have been accepted',
      READ_LINK_MESSAGES.unknown,
      'Only the identical answer, repeated with sess_answer on this connection, can settle it: it checks first and never sends a second answer.',
    ],
    [
      'sess_read_link, a start that may have been accepted',
      READ_LINK_MESSAGES.startUnknown,
      'Only the identical start, repeated with sess_answer on this connection, can settle it: it checks first and never starts the agent twice.',
    ],
    [
      'sess_read_run, an unconfirmed start',
      READER_MESSAGES.runNotConfirmed,
      'The same start repeated with sess_invoke, with the same start_id and the same input, confirms it.',
    ],
  ])('%s', (_label, line, settles) => {
    expect(line).toContain(settles);
    expect(line).not.toMatch(/\bnew (start_id|answer|start)\b|different/i);
    expect(line).not.toMatch(/tell your owner|only if they ask|\bstop\b/i);
  });
});
