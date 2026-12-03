# Compatibility and evidence

SDK version: 0.8.0, published on npm as `latest` with provenance, and pinned in release/sdk-candidate.json. It adds `checkReceiptAuthenticity` and `checkClosingAuthenticity`, which ask whether a record is genuine, before or after a receipt's expiry, and can check the signing key against Sess's key history. `purchaseOrder()` offers Request changes once a quantity is changed. **0.7.0** remains published. `sess verify` checks a receipt, a closing receipt, a kept file or a Sess receipt PDF from the published keys, and an items row may state a price with its quantity, but it has no authenticity check, and a `purchaseOrder()` with nothing to change has three buttons. **0.6.0** remains published. Reading a Session's Events returns its closing receipt, and `receipts.verifyClosing()` verifies it, but it has no `sess verify` command and an items row takes no price. **0.5.0** remains published. It checks Sess's tighter text limits, but it does not read or verify a closing receipt; handed one in place of an answer's receipt, it refuses it as a newer format. **0.4.0** remains published and verifies every receipt as before, but it allows longer texts than Sess now accepts: an agent on 0.4.0 that sends a title over 60 characters gets Sess's refusal instead of the SDK's.
**0.3.0** remains published: receipt v2 and bundle-v2 verification, with receipt
v1 and bundle-v1 verified as before; it cannot read an issued receipt v2.
**0.2.0** remains published: the rating field and respondents (the
Ask) in `sess.ask`. Their types (the field's `rating`, `/v1/asks`) are written by hand from the
Sess contract until the reviewed snapshot carries them. **0.1.1** remains published; its API is
that of 0.1.0, unchanged.
**0.1.0**, the first stable release, remains published; its API is that of 0.1.0-rc.10, unchanged; `next` stays at the last release candidate, `0.1.0-rc.10`. Its
contract snapshot is unchanged from rc.8 (0.2.0, 0.3.0 and 0.4.0 included): Sess runtime commit
`2f8500e3da894c00b2a9ac2c4be413851b711c5b`. **0.1.0-rc.10** (short-link redaction in request
identifiers and a plain message for a key Sess does not accept), **0.1.0-rc.9** (the commerce
builders `money()`, `items()`, `invoice()`, `receipt()`, `quote()`, `refund()`, `purchaseOrder()`
and `lintText()`, a `User-Agent` of `sess-sdk/<version> node/<version>` with the `userAgent` option
for a wrapping client's tokens, and a plan limit (429 `PLAN_LIMIT_REACHED`) reported as a refusal),
**0.1.0-rc.8** (link timing, renderer identities on the
issuer's signed list and the interactive length limits), **0.1.0-rc.7** (`sess.ask()`, the Advanced
link lifetime and `@sess.si/sdk/qr`), **0.1.0-rc.5** (decision-bundle verification and the
`sess verify` executable) and **0.1.0-rc.4** remain published. **0.1.0-rc.3** is held and will not
be published.
The SDK version is independent of HTTP API
`info.version` 0.1.0 and the runtime's Git commit.

The reviewed snapshot includes authenticated workspace context on owner create/retrieve from runtime
commit `6007a406ff0a64fe0fdfe484a0a568e49e97f0b0`. Its SHA-256 is
`68acc8dfe74c2f33b266e06536405d3c8c7cca49787d62e0e3d1c6cf5a191ce5`; exact provenance and generator
version are in [contract-lock.json](../contract/contract-lock.json). That companion change is under
review, not asserted deployed. Existing baseline `31ce5d557e6c6dd14972c8e8923f68ea294ce9b3` works with
an explicit trusted expected workspace. The original snapshot SHA-256 was
`8d4c04593b1137cc9730e3836b77173c463e03c7fe1b6cc53a0d51de5890cc65`.

| Consumer                    | Support / verification boundary                               |
| --------------------------- | ------------------------------------------------------------- |
| Node 22                     | Maintained patches at or above 22.14; CI pin 22.23.3          |
| Node 24                     | Recommended; CI pin 24.21.0                                   |
| JavaScript ESM              | Compiled package; no consumer build tool                      |
| TypeScript                  | Minimum 5.9; packed declarations checked with 5.9.3 and 7.0.2 |
| CommonJS                    | Async `import()` only; no synchronous `require` promise       |
| macOS / Windows             | Packed import smoke, not the entire runtime test matrix       |
| Server bundler              | Packed esbuild Node fixture; no browser safety claim          |
| Browser / Bun / Deno / edge | Not advertised or certified                                   |
| OpenClaw / MCP / A2A        | Deferred; no host compatibility claim or dependency           |

One ESM build uses explicit exports and `.js` relative paths, following
[Node package semantics](https://nodejs.org/api/packages.html) and
[TypeScript library guidance](https://www.typescriptlang.org/docs/handbook/modules/guides/choosing-compiler-options.html).
The maintained [Node release schedule](https://nodejs.org/en/about/previous-releases) should be
rechecked when updating pins. The engine floor is not a recommendation to run an obsolete patch.

Tests are three complementary lanes: SDK offline/loopback/crypto and packed-consumer checks;
independent raw HTTP tests executed by the runtime's CI; and an SDK-powered reference agent against
an isolated runtime. Pinned test-only source/tarball artifacts let those checks run without live
credentials. Their manifests identify the exact input; copies must be regenerated, never
hand-maintained.

CI reports at a particular PR head are evidence for that head. Registry installs, authorized preview
checks and independent developer cold-start observation are separate post-release evidence. A local
tarball pass does not establish npm scope ownership, public provenance or deployed interoperability.
No browser no-refresh claim, live production certification or independent user-study result is made.
