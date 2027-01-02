// link-reads-v3.json: the version 3 bodies Sess's own code wrote for synthetic pages, unedited but
// for a group card's count, since renamed `respondents`, and for `help`, which is kept once for each
// kind of link and put back here in its place, the last. In a state that takes no new answer Sess
// says other words in some of its members (`help_by_state`): the same members, in the same order.
import { readFileSync } from 'node:fs';

type Help = Record<string, string>;
const kept = JSON.parse(readFileSync(new URL('./link-reads-v3.json', import.meta.url), 'utf8')) as {
  help: Record<string, Help>;
  help_by_state: Record<string, Help>;
  reads: Record<string, Record<string, unknown> & { help: string; state: string; surface_revision: number }>;
};
const helpOf = (kind: string, state: string): Help =>
  Object.fromEntries(
    Object.entries(kept.help[kind]!).map(([member, line]) => [
      member,
      kept.help_by_state[state]?.[member] ?? line,
    ]),
  );
export const LINK_READS: Readonly<Record<string, Record<string, unknown> & { surface_revision: number }>> =
  Object.fromEntries(
    Object.entries(kept.reads).map(([name, read]) => [
      name,
      { ...read, help: helpOf(read.help, read.state) },
    ]),
  );
