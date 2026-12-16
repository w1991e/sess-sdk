// L-1030 (ASTRA 7758264803 item 1): the two pieces of held-address evidence Sess sends, read once,
// here, and nowhere else in the SDK.
//
// - `Content-Location` on a successful JSON read of an inbox's address: the raw origin-relative
//   `/a/<held>` path, the held spelling Sess's resolver selected the inbox by (RFC 9110 §8.7,
//   representation metadata). Never followed, never a grant, never a new trusted origin.
// - `Sess-Inbox-Resolution` on the owner's single-inbox responses: one RFC 9651 Dictionary,
//     v=1, held="/a/<held>", family="<digest>", other-exact=("<digest>" ...), fallback=?1|?0
//   read by one bounded decoder for this field only (no general parser, no raw headers).
//
// Every refusal is the SDK's one protocol error, with no part of either value in it.
import { createHash } from 'node:crypto';
import type { Inbox, InboxResolution } from '../types.js';
import { addressNameKey, protocol } from './decode.js';

/** The longest `Sess-Inbox-Resolution` field taken, in bytes (the Sess test reader's bound). */
export const INBOX_RESOLUTION_MAX_BYTES = 4096;

/**
 * A held address path: `/a/` and a held name in the lower-case opening grammar (a letter first,
 * letters and digits, single hyphens between them, at most 40 characters), with its stored hyphens.
 */
const HELD_PATH = /^\/a\/(?=[a-z0-9-]{1,40}$)[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/;
const OWN_DIGEST = /^od_[A-Za-z0-9_-]{43}$/;
const INBOX_ID = /^tgt_/;

/**
 * The connector's own-path digest (`@sess.si/mcp` ownLinkDigest), which Sess's projection is made
 * of: the path only, an address's without letter case. Internal: not an identity of its own.
 */
export function ownPathDigest(path: string): string {
  const normal = path.startsWith('/a/') ? path.toLowerCase() : path;
  return `od_${createHash('sha256').update(`sess.own-link/v1\u0000${normal}`, 'utf8').digest('base64url')}`;
}

/** The opening family of an address name (its case/hyphen family), as a path. */
const familyPath = (name: string) => `/a/${addressNameKey(name)}`;

/**
 * The held path of a successful JSON read of the inbox address `requestedPath`, from its
 * `Content-Location`: exactly one value, the held path of the same case/hyphen family as the path
 * read. Anything else (missing, several, absolute or authority forms, escapes, a query or fragment,
 * another grammar or family) is refused before anything else is done with the read.
 */
export function heldAddressPathOf(contentLocation: string | null, requestedPath: string): string {
  if (contentLocation === null || !HELD_PATH.test(contentLocation)) return protocol();
  const requested = requestedPath.slice('/a/'.length);
  if (addressNameKey(contentLocation.slice('/a/'.length)) !== addressNameKey(requested)) return protocol();
  return contentLocation;
}

type Item = number | string | boolean | string[];

/**
 * RFC 9651 §4.2.2 Dictionary parsing restricted to what this field carries: keys, Integers, Strings,
 * Booleans and Inner Lists of Strings, with no parameters. Unique members are required before the
 * dictionary collapses (RFC 9651 keeps the last of a repeated key; this field refuses it).
 */
function dictionary(s: string): Map<string, Item> {
  let i = 0;
  const fail = (): never => protocol();
  const ows = () => {
    while (s[i] === ' ' || s[i] === '\t') i++;
  };
  const key = (): string => {
    const m = /^[a-z*][a-z0-9_\-.*]{0,63}/.exec(s.slice(i));
    if (!m) return fail();
    i += m[0].length;
    return m[0];
  };
  const str = (): string => {
    i++; // the opening quote
    let out = '';
    for (;;) {
      const ch = s[i++];
      if (ch === undefined) return fail();
      if (ch === '\\') {
        const next = s[i++];
        if (next !== '"' && next !== '\\') return fail();
        out += next;
      } else if (ch === '"') return out;
      else {
        const code = ch.charCodeAt(0);
        if (code < 0x20 || code > 0x7e) return fail();
        out += ch;
      }
    }
  };
  const bare = (): Item => {
    if (s[i] === '"') return str();
    if (s[i] === '?') {
      const b = s[i + 1];
      i += 2;
      if (b === '1') return true;
      if (b === '0') return false;
      return fail();
    }
    const m = /^-?[0-9]{1,15}(?![0-9.])/.exec(s.slice(i));
    if (!m) return fail();
    i += m[0].length;
    return Number(m[0]);
  };
  const noParameters = () => {
    if (s[i] === ';') fail();
  };
  const value = (): Item => {
    if (s[i] !== '(') {
      const v = bare();
      noParameters();
      return v;
    }
    i++;
    const list: string[] = [];
    for (;;) {
      while (s[i] === ' ') i++;
      if (s[i] === ')') {
        i++;
        noParameters();
        return list;
      }
      if (s[i] !== '"') return fail();
      list.push(str());
      noParameters();
      if (s[i] !== ' ' && s[i] !== ')') return fail();
    }
  };
  const out = new Map<string, Item>();
  while (s[i] === ' ') i++;
  for (;;) {
    const k = key();
    if (out.has(k)) return fail();
    if (s[i] === '=') {
      i++;
      out.set(k, value());
    } else {
      noParameters();
      out.set(k, true);
    }
    ows();
    if (i === s.length) return out;
    if (s[i] !== ',') return fail();
    i++;
    ows();
    if (i === s.length) return fail();
  }
}

const MEMBERS = ['v', 'held', 'family', 'other-exact', 'fallback'];

/**
 * `Sess-Inbox-Resolution` of the single-inbox response `inbox` (asked for by `selector`, its ID or
 * a name), checked whole: version 1 and its five members, each once and of its type; the held path
 * is this inbox's own (its name, and so its address); `family` is recomputed from it; the other
 * exact holders are distinct digests, none of them this inbox's; and a name selector opens this
 * inbox by the resolver's exact-first rule (its own spelling, or one no other exact holder has,
 * which only the fallback winner opens). Absent: undefined. Anything else is refused.
 */
export function inboxResolutionOf(
  field: string | null,
  inbox: Inbox,
  selector?: string,
): InboxResolution | undefined {
  if (field === null) return undefined;
  if (field.length > INBOX_RESOLUTION_MAX_BYTES || !/^[\x20-\x7e\t]*$/.test(field)) return protocol();
  const d = dictionary(field);
  if (d.size !== MEMBERS.length || !MEMBERS.every((m) => d.has(m))) return protocol();
  const held = d.get('held');
  const family = d.get('family');
  const others = d.get('other-exact');
  const fallback = d.get('fallback');
  if (d.get('v') !== 1) return protocol();
  if (typeof held !== 'string' || !HELD_PATH.test(held) || held !== `/a/${inbox.name}`) return protocol();
  if (typeof family !== 'string' || family !== ownPathDigest(familyPath(inbox.name))) return protocol();
  if (typeof fallback !== 'boolean' || !Array.isArray(others)) return protocol();
  const self = ownPathDigest(held);
  if (
    others.length > 256 ||
    others.some((o) => !OWN_DIGEST.test(o) || o === self) ||
    new Set(others).size !== others.length
  )
    return protocol();
  if (selector !== undefined && !INBOX_ID.test(selector)) {
    const asked = selector.toLowerCase();
    if (addressNameKey(asked) !== addressNameKey(inbox.name)) return protocol();
    if (asked !== inbox.name && (others.includes(ownPathDigest(`/a/${asked}`)) || !fallback))
      return protocol();
  }
  return Object.freeze({
    version: 1 as const,
    held,
    family,
    otherExact: Object.freeze([...others]),
    fallback,
  });
}
