// Each tool's hints, held to a declared table of what each of its actions does. A tool's hints are
// derived from its actions: read-only only when no action writes; destructive when any action
// deletes or replaces something; idempotent only when every action repeats safely; open-world when
// any action's domain is open-ended rather than one bounded, private set. A hint that disagrees
// with the table fails here, and so does a tool or an action missing from it.
import { describe, expect, it } from 'vitest';
import {
  AGENT_READ_ACTIONS,
  AGENT_WRITE_ACTIONS,
  INVOKE_WRITE_ACTIONS,
  RUN_READ_ACTIONS,
} from '../src/agents.js';
import { RECEIPT_OPERATIONS, RECEIPT_READ_OPERATIONS } from '../src/receipts.js';
import { TOOL_CATALOG } from '../src/tools.js';
import { INBOX_ACTIONS } from '../src/validate.js';

/** What one action does. `writes`: changes something at Sess or for a person (not this server's own records). */
interface Effect {
  writes: boolean;
  /** Deletes, ends or replaces something a person or the workspace had. */
  deletesOrReplaces: boolean;
  /** The same call again changes nothing more. */
  repeatsSafely: boolean;
  /**
   * Its domain is open-ended: a public address, whoever has a link, someone else's link, an agent's
   * endpoint or a public service. False where it stays within the connected workspace's own records,
   * this connection's own, or the bytes supplied: that the call reaches Sess does not decide it.
   */
  openEnded: boolean;
}
const read: Effect = { writes: false, deletesOrReplaces: false, repeatsSafely: true, openEnded: true };
const boundedRead: Effect = { ...read, openEnded: false };
const write = (deletesOrReplaces: boolean, repeatsSafely: boolean): Effect => ({
  writes: true,
  deletesOrReplaces,
  repeatsSafely,
  openEnded: true,
});

// Tools without an action field are declared by their call shapes.
const EFFECTS: Record<string, Record<string, Effect>> = {
  sess_request: { create: write(false, false) },
  sess_response: {
    wait: read,
    inbox: read,
    list_inboxes: read,
    check_names: read,
    // This connection's own records only.
    recent: boundedRead,
  },
  // Replaces the live revision: the previous form stops taking answers. The same response_event_id
  // again is the same revision.
  sess_publish: { replace: write(true, true) },
  sess_complete: { complete: write(true, true), close_group: write(true, true) },
  sess_ask: { single: write(false, false), group: write(false, false) },
  sess_inbox: {
    create: write(false, false),
    share: write(false, true),
    pause: write(false, true),
    retire: write(true, true),
    mark_read: write(false, true),
  },
  sess_read_link: { read },
  // An accepted answer cannot be taken back; the identical answer again sends the saved request.
  sess_answer: { answer: write(true, true), start: write(true, true), recover: write(true, true) },
  // The connected workspace's own agents; no agent's endpoint is contacted.
  sess_read_agent: { list: boundedRead, status: boundedRead },
  sess_agent: {
    register: write(false, true),
    // A write: Sess fetches the agent's site, and the result changes whether it can be started.
    verify: write(false, true),
    update: write(true, false),
    share: write(false, true),
    unshare: write(true, true),
  },
  // The agents this connection may run, or a run it already holds.
  sess_read_run: { list: boundedRead, run: boundedRead },
  sess_invoke: {
    allow_start: write(false, false),
    revoke_start: write(true, true),
    // The same start_id and input is the same run; a new start_id is a new one.
    start: write(false, false),
    cancel: write(true, true),
  },
  // Computes over the supplied bytes against one configured issuer's published keys (GETs); never
  // sends the supplied file (sess-mcp-tools/14).
  sess_verify: { check: boundedRead },
  // Sends the supplied record whole to the issuer's public check, which changes nothing and keeps
  // nothing for the caller: a read, open because the record goes to a public service.
  sess_verify_record: { check: read },
  // The connected workspace's own receipts, as is the export.
  sess_receipts: Object.fromEntries(RECEIPT_READ_OPERATIONS.map((op) => [op, boundedRead])),
  // Changes nothing at Sess; each export counts toward the workspace's exports only. It returns
  // records in bulk, with the questions and answers Sess keeps: a read, as the hints define it.
  sess_export_receipts: { export: boundedRead },
};

const derived = (effects: Effect[]) => ({
  readOnlyHint: effects.every((e) => !e.writes),
  destructiveHint: effects.some((e) => e.deletesOrReplaces),
  idempotentHint: effects.every((e) => e.repeatsSafely),
  openWorldHint: effects.some((e) => e.openEnded),
});

describe('each tool’s hints agree with what its actions do', () => {
  it('the table names every catalog tool, and no other', () => {
    expect(Object.keys(EFFECTS)).toEqual(TOOL_CATALOG.map((e) => e.tool.name));
  });

  it('the table names exactly the actions each action-taking tool takes', () => {
    expect(Object.keys(EFFECTS.sess_inbox!)).toEqual([...INBOX_ACTIONS]);
    expect(Object.keys(EFFECTS.sess_read_agent!)).toEqual([...AGENT_READ_ACTIONS]);
    expect(Object.keys(EFFECTS.sess_agent!)).toEqual([...AGENT_WRITE_ACTIONS]);
    expect(Object.keys(EFFECTS.sess_read_run!)).toEqual([...RUN_READ_ACTIONS]);
    expect(Object.keys(EFFECTS.sess_invoke!)).toEqual([...INVOKE_WRITE_ACTIONS]);
    expect(Object.keys(EFFECTS.sess_receipts!)).toEqual([...RECEIPT_READ_OPERATIONS]);
    // Between them, the two receipt tools take every operation a receipts result names, once.
    expect([...Object.keys(EFFECTS.sess_receipts!), ...Object.keys(EFFECTS.sess_export_receipts!)]).toEqual([
      ...RECEIPT_OPERATIONS,
    ]);
    for (const { tool } of TOOL_CATALOG) {
      const properties = tool.inputSchema.properties as Record<string, { enum?: readonly string[] }>;
      const field = properties.action?.enum ?? properties.operation?.enum;
      if (field) expect(Object.keys(EFFECTS[tool.name]!), tool.name).toEqual([...field]);
    }
  });

  it.each(TOOL_CATALOG.map((e) => [e.tool.name, e.tool] as const))('%s', (name, tool) => {
    const { title: _title, ...hints } = tool.annotations;
    expect(hints).toEqual(derived(Object.values(EFFECTS[name]!)));
  });

  it('verify is on the writer only, and the readers take no write action', () => {
    expect(AGENT_WRITE_ACTIONS).toContain('verify');
    expect(AGENT_READ_ACTIONS).not.toContain('verify');
    for (const name of ['sess_read_link', 'sess_read_agent', 'sess_read_run'])
      for (const [action, effect] of Object.entries(EFFECTS[name]!))
        expect(effect.writes, `${name} ${action}`).toBe(false);
  });

  it('sess_publish is destructive: it replaces the live revision', () => {
    const publish = TOOL_CATALOG.find((e) => e.tool.name === 'sess_publish')!.tool;
    expect(publish.annotations.destructiveHint).toBe(true);
  });
});
