// The unreleased changelog's contract snapshot line names the commit the lock records, so a new
// snapshot cannot ship with the line still naming the one before it.
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const changelog = readFileSync('CHANGELOG.md', 'utf8');
const lock = JSON.parse(readFileSync('contract/contract-lock.json', 'utf8')) as {
  source_runtime_commit: string;
};
const unreleased = /^## [^\n]*unreleased\n([\s\S]*?)(?=^## )/m.exec(changelog)?.[1];

describe('the changelog follows the contract lock', () => {
  it('an unreleased contract snapshot line names the locked commit', () => {
    if (unreleased === undefined) return;
    const named = [...unreleased.matchAll(/Contract snapshot from Sess runtime commit `([0-9a-f]{7,40})`/g)];
    for (const [, commit] of named) expect(lock.source_runtime_commit.startsWith(commit!)).toBe(true);
  });
});
