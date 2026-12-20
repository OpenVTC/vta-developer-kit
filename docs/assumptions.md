# Assumptions, step 1 (interface and demo)

Written 2026-12-19. Each entry says where it is used, why, and the same-tier fallback. What was **investigated** is listed
first; the rest is assumed. The design note (`native-hcp-developer.md`, VTI repository, `feat/hcp-int`) wins over this file.

## Investigated (read, not assumed)

- **HCP Core error codes.** Read in `dtgwg-trust-tasks-tf` `origin/main` (`51283b1a`), `specs/hcp/entries/create/0.2/spec.md`
  "Errors" and `specs/hcp/_shared/0.1/CONVENTIONS.md`: HCP defines nine Core errors (malformed-request, invalid-token,
  scope-denied, idempotency-conflict, version-conflict, credential-invalid, subject-unavailable, rate-limited,
  unsupported-version). `spec/errors.md` maps each to the carriage's code. The VTA never sends `invalid-token` or `scope-denied`
  by those names (`hcp:invalidToken`, `permissionDenied`); the interface keeps HCP's names for the caller.
- **Fixed refusal text.** `hcp-demo-ts` uses one text for every refusal (HCP 5.5); the fake's `scope-denied` message is the
  same words.
- **Match number and links.** Read in Keyring `origin/release/tessero` `b18006fad`: `matchNumber.ts`,
  `vectors/match-number.json`, `connectLink.ts` and its test, `vtaAskFlow.ts`, `triggerLink.ts` (skew 60 s, 10 minute
  lifetime, canonical base64url ids) and `vtaAsk.test.ts`. The match number vectors file is byte-identical to the one in the
  working tree the plan read. Note: Keyring `origin/main` (`2c7e8a5ec`) does not contain these files; they are on
  `release/tessero` (the remote's default branch). Vectors were taken from there.
- **hcp-demo-ts.** Read at `dtgwg-trust-tasks-tf` `origin/main` (`51283b1a`): `SCENARIO.md` (parties, seed bytes, VIDs,
  clock, id scheme), `package.json`, `src/demo.ts` head. The three party VIDs are re-derived from their seed bytes in the
  TypeScript tests, so a wrong copy fails.
- **Published packages.** `npm view` on 2026-12-19: `@openvtc/trust-tasks` 0.32.2 (the note says 0.32.1), `-proof` 0.2.11,
  `-tsp` 0.3.3, `@openvtc/vti-didcomm-js` 0.18.0, `@openvtc/rp-sdk` 0.4.0 are all installable.

## Assumptions

**A1. Names.** The npm package is `@vta-developer-kit/interface` and the crate `vta-kit-interface`, both unpublished
(`private`, `publish = false`). Reason: the `@openvtc` scope and crates.io names are the maintainers' to choose when the repository
exists upstream. Fallback: rename in one commit; nothing outside this repository refers to them.

**A2. No new error code for an unconfirmed write.** The note lists the errors exactly (§3.2: HCP's Core codes plus
`not-supported`, `unreachable`, `declined`, `expired`, `revoked`, `not-connected`) and says writes "fail" before `confirm`.
Assumption: they fail with `not-connected` and a machine-readable `reason: "unconfirmed"`. The same `reason` field tells
`pending`, `denied`, `relinquished` and `unknown-connection` apart. Fallback: add a sixteenth code, `unconfirmed`; the cases
change in six places.

**A3. Times are Unix seconds** (`expiresAt`), not RFC 3339 text. Reason: no date library in either binding and no ambiguity
across languages. Fallback: strings; the fake's clock already starts at the `hcp-demo-ts` instant.

**A4. `waitForGrant` never blocks the caller forever.** It waits at most `timeoutSeconds` and returns the connection, still
`pending` if undecided. The fake does not wait at all (its clock is virtual) and reports the state it is in; the provider's
hold lifetime is 300 seconds, and a grant is 4 hours (the VTA's default; 24 hours at most). Reason: deterministic tests with no timers.
Fallback: a promise that resolves only on a decision, with the fake's clock driving it.

**A5. The provider's `invalid-token` ends the connection as `revoked`** (CONVENTIONS section 1: the family reads it as notice
of revocation, HCP 6.2.2). That one call returns `invalid-token`; later calls return `revoked`; a `revoked` event is emitted.
Fallback: keep the connection granted and surface the code only.

**A6. Directives** arrive once, in the result of the next `query`, `getEntry` or `readGrant`, and as an event when they
arrive. The note names directives as events (§3.2) and says they arrive with query, get and read-own; the interface does both.
Fallback: events only.

**A7. The contract is data, run by an interpreter in each binding** (`spec/contract/cases.json`), not generated test code.
Reason: one source of truth for the cases, no code generator to maintain, and a real implementation passes the same cases by
supplying a `ProviderControl`. Fallback: hand-written tests per language that cite the case ids.

**A8. `ProviderControl` is part of the binding, not the interface.** The cases need a way to play the person and the VTA
(approve, decline, revoke, advance time, inject a provider error). The fake implements it directly; step 4 implements it over a
local fake VTA. Fallback: the real implementation's tests run only the cases that need no provider steps.

**A9. The fake's rules where HCP is silent.** `reportSharing` is allowed for an entry the grant can see (otherwise
`scope-denied`); `createEntry` needs the `write` action, the category and the purpose in the grant; seeded entries are the
three of `hcp-demo-ts`. These are the fake's, not the protocol's. Fallback: tighten when step 4 meets the real provider.

**A10. Link helpers sit in the interface packages** (`links.ts`, `links.rs`), not in a separate crate. Reason: steps 3 and 4
reuse them and a package per helper is overhead now. They are not interface operations. Fallback: split into
`packages/links` and `crates/vta-kit-links`.

**A11. "Which VTA?" code ids.** The reader accepts what Keyring's reader accepts: a canonical base64url handle of 16 to 32
bytes (a lower-case UUID passes, as the note's §3.3 asks for the request id). Fallback: UUID only once Keyring's one scan code is
the only one.

**A12. Demo.** The demo runs on the fake with a simulated phone beside it (no real phone, VTA or mediator). One file
(`examples/demo-site/setup.js`) picks the implementation; step 4 changes only that file ("only setup code changed"). The demo
is plain ES modules served by a small Node script, with no bundler. Its purpose URI is an example, not a task URI.
Fallback: a bundled app.

**A13. Rust.** Edition 2024, `rust-version` 1.85 (the minimum for the edition; the VTI workspace uses 1.95), traits use
`impl Future + Send` returns so a real client can run on a multi-threaded executor. The tests drive the fake with a ten-line
`block_on`, so the crate has no async runtime dependency yet. Dependencies: `serde`, `serde_json`, `sha2`. Fallback: tokio.

**A14. TypeScript.** `typescript` 7.1.2 (the native compiler, as `hcp-demo-ts` uses) and `@types/node`; Node 22 and its built-in
test runner; no other registry install. The `@openvtc` packages are not needed by step 1 (no Trust Task, TSP or DIDComm code
yet) and **nothing is vendored**; step 4 depends on them from the registry (verified installable, above). Fallback: none needed.

**A15. CI.** The workflow file is written, not run (no Actions available here). Actions are pinned by major tag, not digest.
It deletes `modules/` and then runs format, clippy, Rust tests, typecheck and the TypeScript tests. The same steps ran locally
in a throwaway copy with `modules/` deleted (see the report). Fallback: pin by digest on first run.

**A16. Repository metadata.** `repository` in `Cargo.toml` names `https://github.com/OpenVTC/vta-developer-kit`, the place
the note (§G1) says the maintainers will create. Nothing is pushed.

---

# Assumptions, step 4 (TypeScript library, HCP)

Written 2026-12-19, branch `feat/step-4` (`packages/hcp`). Same form as step 1: what was investigated, then each assumption
with where it is used, why, and the same-tier fallback. The design note (`native-hcp-developer.md` §2, §3.2, §3.3, §3.5)
wins over this file.

## Investigated (read, not assumed)

- **Published packages, exact versions installed** (`npm view` and the lockfile, 2026-12-19): `@openvtc/trust-tasks` 0.32.2,
  `@openvtc/trust-tasks-proof` 0.2.11, `@openvtc/trust-tasks-tsp` 0.3.3 (pulls `@openvtc/vti-tsp-js` 0.4.0; 0.5.0 is current but
  the TSP package pins `^0.4.0`), `@openvtc/vti-didcomm-js` 0.18.0, `@noble/curves` 2.5.1, `@noble/hashes` 2.5.1, `ajv` 8.20.0,
  `ajv-formats` 3.0.1. `@openvtc/rp-sdk` 0.4.0 is sign-in (steps 7 and 9) and is not used here. The package versions in
  `packages/hcp/package.json` are pinned exactly for the four `@openvtc` packages.
- **The HCP payloads are in `@openvtc/trust-tasks`** (`hcp/*/payload`, with `PAYLOAD_SCHEMA`, `RESPONSE_PAYLOAD_SCHEMA` and
  `TYPE_URI`), so no generator is run and no URI is typed by hand. The client sends `grants/request` 0.3, `entries/query` 0.1,
  `entries/get` 0.3, `entries/create` 0.2, `entries/revise` 0.3, `entries/withdraw` 0.3, `grants/read-own` 0.1,
  `grants/relinquish` 0.1, `shares/report` 0.1 and reads `grants/revoked` 0.1: the versions `vta-hcp-client` pins
  (`uris.rs`), plus create 0.2 (the Rust client has none).
- **A decline, a timeout, an ended thread and a refused policy are one `permissionDenied` with one fixed message** (request 0.3
  "Errors": "so a client cannot tell a decline from an unknown person"). See S4-2.
- **Create's idempotency key is the document `id`** (create 0.2 "Repeated requests"): there is no key member in the payload.
  The interface's `idempotencyKey` is mapped to a deterministic `urn:uuid` (S4-6).
- **The published proof verifier is `did:key` only** (`DataIntegrityProofVerifier` doc comment). A VTA's DID is a
  `did:webvh`, so the client verifies a VTA's proof against the key in its resolved document (`src/proof.ts`).
- **VTI-LNK-060** read in `dtgwg-vti-spec` `spec/07a-links.md`; the `vta-answer` task in `spec/vta-answer-task`
  (`a3c3f1c35`), including "what the site checks" and its rule that a signed answer is the only kind that counts.
- **The grant store** mirrors `vta-sdk/src/session/records.rs` and `vta-hcp-client/src/grants.rs` on `feat/hcp-2`
  (`ea9f812a4`): the AES-256-GCM envelope, its associated data, the record shape, the index written after the record, the file
  name `sessions.json` and its map-of-envelopes shape. The Rust and TypeScript files should open each other's records; that
  is **not tested** (no cross-language run was made).
- **`@openvtc/vti-didcomm-js` has a mediator client** (`connectVtaViaMediator`, `MediatorSession`); the DIDComm leg to a real
  VTA is built on it (`src/connector.ts`). There is no TSP session over a mediator in the published packages (only the sealed
  message: `trust-tasks-tsp`'s `packTrustTask`/`unpackTrustTask`).

## Assumptions

**S4-1. `ProviderControl` may be asynchronous.** The step 1 interface made `decide`, `revoke`, `advance` and `addDirective`
return `void`. A real provider sends a document (a revocation notice is pushed and acknowledged), so the four now return
`void | Promise<void>`, and the contract runner awaits them (commit `eb9b9e3`; the in-memory fake and the Rust runner are
unchanged, and A8 already put `ProviderControl` in the binding, not the interface). Fallback: keep it synchronous and make the
fake VTA deliver a notice by a direct call, skipping the wire.

**S4-2. The wire cannot tell "declined" from "denied" (a wrong number).** Both are the provider's one `permissionDenied`.
The client reports: a refusal on the first submission as `not-connected` (reason `denied`: the provider's policy); a refusal
after the hold lifetime (300 s, provider policy, configurable) as `expired`; any other refusal of a held request as
`declined`; and `denied` only when the provider says so in `details.reason: "denied"`, an extension no published provider
sends. The fake VTA sends it, which is how the contract's "wrong number" case runs. **Consequence:** against a real VTA a wrong
number reads as `declined`, not `not-connected`; both end the connection with no grant. Fallback: drop `denied` from the
interface and from the wrong-number case, or have the VTA's decline carry a machine-readable reason (a spec change).

**S4-3. Legs.** TSP is preferred over DIDComm when the VTA advertises both and the host can open it (as `vta-hcp-client`'s
`choose_leg`); a mediator is a DID (anything else is not routable). The two wires are tested against the fake VTA with the real
crypto (sealed TSP frames, authcrypt DIDComm messages) and a function call for the mediator hop. **Only the DIDComm leg has a
real mediator connector** (`didcommConnector`, on the published `connectVtaViaMediator`); a TSP carrier over a mediator
(a TSP relationship on the same socket) is the host's to supply and none is provided, so the connector's `legs` is DIDComm
only. Neither real connector was run against a real VTA or mediator. Fallback: ship TSP when `vti-tsp-js` has a session.

**S4-4. A grant record's `confirmed` is the visitor's confirmation.** The Rust record's `confirmed` means "the VTA has answered
under it since it was written"; the note (§3.2, §3.5) says the record holds "whether it is confirmed" and the contract wants
an unconfirmed connection to reappear unconfirmed. The TypeScript record keeps the visitor's confirmation; "the VTA has answered"
is the client's in-memory `checked` flag (a restored grant is read at the VTA, `read-own`, before it is served from). The
record also holds the `label`. Fallback: two fields.

**S4-5. A record that cannot be read ends its handle as `revoked`.** The interface has no "unreadable" reason (Rust has
`EndReason::Unreadable`); `revoked` is the nearest: the grant is gone, ask the person again. Same for a persistent record
(P2, not handled here). Fallback: add an `endedReason` value.

**S4-6. `createEntry`.** The idempotency key maps to the document id: `urn:uuid` of a v5-style hash of
`create:<grantId>:<key>`; a retry of the same content reuses the first attempt's `issuedAt`, so it is the same signed
document and the provider answers it from its duplicate-execution record; the same key with other content reuses the id with
new content and the provider says `idConflict`. The entry is written as `person-declared` General Context content with
`record.provenance.source = "application:<label>"` and the grant's subject pseudonym; the interface has no field for
`assertion`, so there is no choice to make. `reviseEntry` and `withdrawEntry` carry fixed reasons ("Revised by the
application.", "Withdrawn by the application."), which HCP requires. `query` sends the category (or `all context`) as its
`query` text. Fallback: add `assertion`, `reason` and `query` to the interface requests.

**S4-7. The "which VTA?" answer.** The signed `hcp/grants/vta-answer/0.1` task is accepted as the spec's "what the site
checks" says (recipient is the code's `did:peer`, proof verifies against a key the issuer's document lists for authentication,
`payload.requestId` is the code's id, `issuedAt` not in the future, `expiresAt` not past, host rules on the issuer and its
document, first one wins). **Keyring's private `{ id, vtaDid, decision }` is also accepted by default** (`acceptLegacyAnswer`,
true), because the wallet sends nothing else today and note §3.3 says P0 uses Keyring's conventions as they are; it is
unauthenticated, so the visitor's confirmation is what stands behind it. A legacy "no" ends the scan `declined` (anyone who
knows the one-time id can send it; the id is shown only on the visitor's screen). Fallback: set `acceptLegacyAnswer: false`
when the wallet sends the signed task. The Type URI of the answer is the spec branch's; if the published URI differs it is one
constant (`VTA_ANSWER_TYPE_URI`).

**S4-8. The site's `did:peer`.** `did:peer:2` with an Ed25519 authentication key (`V`), an X25519 key agreement key (`E`)
and a `dm` service on the site's mediator. Keyring's code reader accepts only `[A-Za-z0-9._:%=-]` in the DID, so a service block
whose base64url form contains `_` is spelled another way until it has none. The inbox that listens at the `did:peer` through
the mediator (`AnswerInbox`) is the host's: **no real inbox is provided**, and `MediatorSession` refuses an unauthenticated
(anoncrypt) frame, which the signed task's carriage allows. Fallback: a host-written inbox; or the typed VTA address of §3.3.

**S4-9. Time and waiting.** The client takes a `Clock` (`now`, `sleep`, optional `after`); tests use a virtual clock whose
`sleep` advances it, so `waitForGrant` runs without waiting. `waitForGrant` resubmits at each next step's `retryAfter` (1 s if
none) until `timeoutSeconds`. A granted connection's expiry is a timer on the real clock and a check on every use. A grant is
never taken to last more than 24 hours past the time the client saw it, whatever the VTA says. A held request is not expired
locally: the VTA is asked (S4-2).

**S4-10. Replies are trusted only when checked.** A reply is believed only if its issuer is the VTA's DID, its recipient is
the client, its thread is the request's, its proof verifies, its type is the request's response, a next step or an error, and
its payload satisfies the pinned schema (`ajv`). Anything else is reported as `unreachable` (fixed text), and no connection or
grant comes of it. A reply's `message` and `details` are never copied into an error.

**S4-11. The demo runs headless.** `examples/demo-site/setup.real.js` is the only new source; `app-core.js`, `main.js`,
`index.html`, `serve.mjs` and `style.css` are as step 1 shipped them. The real client uses Node's `node:crypto` (sealing, ids,
hashes), so the browser page cannot import it and the real-client run is a Node test over the same `createVisit`, against the
local fake VTA with a simulated phone. The demo package's `test` script also builds `packages/hcp`, and its `package.json`
gains `@vta-developer-kit/hcp` as a dev dependency (packaging, not source). Fallback: a browser build of `packages/hcp` with
Web Crypto, or a demo server that runs the client and the page talks to it.

**S4-12. Grant store backends.** The store takes the host's `RecordBackend`: a file (`FileBackend`, mode 0600, atomic rename,
plaintext, so a seal key is required), memory (for tests), or the host's own wrapper over an OS keychain or vault declared
`secret-store`. Node has no OS-keyring API in its standard library, so none is bundled; the Rust `SessionStore`'s default
backend choice ("OS keyring, Azure, a file only by explicit choice, or refusal") has no TypeScript counterpart yet. With no
store configured nothing is kept and a restart means connecting again. Fallback: bundle a keyring dependency.

**S4-13. Nothing in this step is an interface change but S4-1.** `HcpClient`, the types and the errors are step 1's. The
connect scan (`startConnectScan`), `restoreGrants`, `checkClocks`, `close` and `threadOf` are on the implementation, not the
interface.

## Not run

No real VTA, mediator or phone. Specifically not run: the DIDComm connector against a real mediator; any TSP carrier over a
mediator; the site's inbox on a mediator; the signed answer from a real wallet or VTA; the Rust store opening a TypeScript
record (or the reverse); the demo in a browser on the real client.

# Assumptions, step 10d (TypeScript one scan)

Written 2026-12-19, branch `feat/step-10d` (off `feat/step-4`, `c111288`; `packages/hcp`, `spec/`). It mirrors the Rust open
offer (`vta-hcp-client/src/open_scan.rs` and `open_scan/tests.rs`, VTI worktree `hcp-10b`) and its assumptions A10.1 to A10.8
(`native-hcp-developer-assumptions.md`, "Step 10"). The design note wins over this file.

## Investigated (read, not assumed)

- **The Rust design** was read in full: `FetchCode` (link format, limits), the leg B and push readers, `OpenOffer::take_first`
  (the order of checks), `HcpClient::on_fetch`, `hand_over`, `on_issued`, `acknowledge_push`, and the 15 tests in
  `open_scan/tests.rs`. Each test has a case of the same name in `spec/contract/one-scan.json` (ids use dashes).
- **The code format is shared by a vector, not by prose.** The Rust crate's `tests/fixtures/hcp-fetch.json` (written by the
  plugin from a run, which Keyring copies unchanged) is copied unchanged to `spec/vectors/hcp-fetch.json`. The TypeScript
  `FetchCode` parses both links in it, writes the same links from the same parts, and refuses what the Rust parser refuses.
  The site's acknowledgement in it, signed by a Rust-minted `did:peer:2`, **verifies in TypeScript** against the key read from
  the DID text (`did:peer:2` verification methods are numbered `#key-N` in the order the keys appear), so the two sides read a
  site DID alike.
- **The published `@openvtc/trust-tasks` 0.32.2 has `hcp/grants/fetch-request` 0.1 and 0.2 and `hcp/grants/issued` 0.1.** The
  Rust crate pins fetch-request 0.1; the specification's 0.2 only raises `sitePeerDid` (Rust note, "Investigated"). See A10d-6.
- **The interface has no scan at all.** `spec/interface.md` and both fakes carry `requestAccess` only; the connect scan
  (step 4) is on the implementation. See A10d-1.

## Assumptions

**A10d-1. The Rust interface and its fake do not carry the one-scan cases.** One scan is not part of the interface (the
connect scan, which is, is not either), and a model of an offer in `fake.rs` and `contract.rs` needs new types (a code, a
status, an arrived grant), a new control trait for the VTA's side (fetch, push, revoke with proofs) and a second runner:
not a small change, and it would put one-scan into the interface before step 6 decides what the interface's scans are.
`spec/contract/one-scan.json` is therefore run by the TypeScript library over the real `OpenOffer`
(`test/oneScanContract.test.ts`), and the Rust interface crate has `tests/one_scan_cases.rs`, which checks the file's shape and
that its case ids are, in order, the names of the Rust client's tests they mirror. Fallback: an offer model in both fakes
with the same step language (the cases do not change).

**A10d-2. The one-scan cases are a second file, not more steps in `cases.json`.** Reason: their steps drive VTAs that fetch
and push, not the interface's client; the two step languages do not mix. The file defines its steps in its `about` text.
Fallback: fold them into `cases.json` once the interface has an offer.

**A10d-3. `OpenOffer` is built on `HcpKitClient`, signing as the site's `did:peer`.** At binding it makes a client whose
identity is the site (its minted keys; `siteSigner` signs with the authentication key as `<did>#key-2`), takes the pushed
grant into it (`adoptPushedGrant`, then the client's own grant handling, store and expiry), and hands the host that client
and the connection id only through `confirmed()`. A revocation notice arrives at the site's inbox, not down the wire, so the
client reads it through `acceptInbound`. Fallback: a separate grant holder in `openOffer.ts` (the Rust client does the same
as one client).

**A10d-4. The site's inbox and the wire to the VTA are the host's** (`openInbox`, `connect`), as step 4's S4-3 and S4-8 say
for the connect scan: no real mediator inbox and no TSP carrier over a mediator exist in the published packages.
`connect` is called once, after a fetch has passed every check, with the leg and mediator the VTA's document chose (A10.5);
a `connect` that throws does not use the code up. Fallback: none needed until the published packages gain a session.

**A10d-5. The Rust assumptions A10.1 to A10.4 and A10.8 apply unchanged.** The VTA is the fetch's `issuer` and "proves
itself" is an `authentication` proof that verifies as that DID (A10.1; the transport's sender is not read); a fetch counts as
the first only if it passes everything, including VTI-LNK-060 on the VTA's document (A10.2); the order is the DID's text,
then the proof, then the document and its mediators' documents, then the connection (A10.3: the mediators' documents are
resolved and checked as Rust's `check_vta_hosts` does, and one that cannot be resolved is a failure, fail-closed); the bound
VTA's re-fetch while the code is valid is answered again on the offer's one thread, any other sender's is ignored, and a
re-fetch for another id is refused with a signed `permissionDenied` (A10.4); the code is `_c=site` (A10.8). A10.5 (leg from
the document, TSP before DIDComm) is applied as above. Fallbacks are the Rust ones.

**A10d-6. A fetch of either `fetch-request` version is taken and answered in its own version.** The published package has
0.2 and the Rust client pins 0.1 (payload `{ requestId }` in both). Which one the VTA and Keyring send in step 10c is not
settled, and a site that reads only one would ignore the other with no answer. Both are read; the answer is
`<the fetch's type>#response`. The site's request and the push are unchanged. Fallback: 0.2 only once 10c fixes it.

**A10d-7. Errors and names follow the interface, not Rust's.** `confirmed()` before the visitor confirmed (including with no
grant, or after the grant ended) is `not-connected` with `reason: "unconfirmed"` (A2; Rust's `NotConfirmed`); `confirm()`
with no grant held is `not-connected` / `pending`. The offer's own status is `unfetched | expired | bound` with a grant
state `offered | granted | ended`; `no-push` (the handed-over offer waited its 75 minutes) is an offer reason, not an
`EndedReason` of the interface, so it does not change the interface (S4-5 made the same choice for an unreadable record).
Time is the client's `Clock` in milliseconds, so the 75 minute wait and the code's expiry run on the virtual clock in tests.

**A10d-8. A clean checkout has no `node_modules`.** This worktree's `node_modules` is a copy of `feat/step-4`'s (same
lockfile); `npm ci` is the normal route and queues behind the heavy-run lock.

## Acceptance (plan step 10, the parts testable here), and what holds each

All in `packages/hcp/test`. Case ids are in `spec/contract/one-scan.json`.

| Plan bullet | Case or test |
|---|---|
| A code before a VTA is known, nothing sent | `a-code-is-made-before-any-vta-is-known-and-nothing-is-sent`; `openOffer.test.ts` (the code is the shared vector's) |
| First fetch whose sender proves itself, over TSP or DIDComm | `the-first-provable-fetch-binds-...-over-tsp`, `a-didcomm-only-vta-is-bound-on-didcomm`, `a-vta-that-speaks-neither-...`, `a-fetch-that-does-not-prove-itself-...` (unsigned, forged, other request, other site, extra member), `a-stale-fetch-or-an-expired-code-...` |
| VTI-LNK-060 before the site contacts the VTA | `a-vta-or-mediator-that-breaks-the-host-rules-is-not-contacted` (the DID text before any resolution, then document, endpoint, mediator, mediator's document); turning the DID-text check off fails it |
| Push held to that VTA | `the-push-is-held-to-the-vta-that-fetched`, `a-revocation-notice-from-another-sender-is-ignored` |
| A failed fetch does not use up the code | the "does not count" case, the host-rules case, and `a failed fetch does not use the code up` (a wire that cannot be opened) |
| A second fetch gets nothing | `a-second-fetch-of-one-code-from-another-sender-gets-nothing`, `two-fetches-at-once-give-one-winner`; re-fetch by the same VTA, `openOffer.test.ts` |
| The visitor confirms what arrived before it is used | `the-visitor-confirms-what-arrived-before-it-is-used-and-revoking-ends-it` |
| A declined approval pushes no grant | `a-declined-approval-pushes-no-grant` (ends `no-push`, nothing but the hand-over sent) |
| The hand-over and push are signed, on the right threads; the grant is recorded before it is acknowledged | `openOffer.test.ts` (hand-over proofs verify as the site; the acknowledgement is on the push's thread; a repeat push is acknowledged again; a push for another thread is refused) |
| No token in a status, listing or sent document | the visitor case (`noToken`) and `openOffer.test.ts` |

## Not run

No real VTA, mediator or phone. Specifically not run: the site's own mediator inbox; a real TSP or DIDComm connection to a
VTA that fetched (the wire is a recording stub; the framing of both legs is covered by step 4's loopbacks, not by one scan);
a VTA resolving the site's `did:peer:2` for the hand-over's proof (the Rust-signed vector verifies here, but the VTA side was
not run); the Rust `OpenOffer` and the TypeScript one against each other. The lab procedure in the VTI assumptions note
(Step 10, "Manual lab procedure") is the way to run them, with the TypeScript site in place of the Rust one.

# Assumptions, step 14 (TypeScript: keep a connection)

Written 2026-12-19, branch `feat/step-14` (off `feat/step-10d`; `packages/hcp`). It mirrors the Rust client's persistent grants
(`vta-hcp-client/src/client.rs` and `grants.rs`, VTI worktree `hcp-14`; plan step 14, design note section 3.5). The design note
wins over this file. **Plan fallback:** temporary grants, 24 hours at most, which is what `requestAccess` does without this step.

## Investigated (read, not assumed)

- **The Rust behaviour** was read: a grant is persistent when the response says `election: "persistent"` or
  `grant.grantType == "persistent"`; its record keeps no token; a token with under 60 seconds left (or none, or an end that does not
  read) is renewed with `hcp/grants/renew` (payload `{grantId}`, signed by the client's key, no token); a restored persistent grant
  is renewed instead of read at the VTA; any renewal refusal ends the handle and forgets the record; one not elected stays temporary.
- **The published `@openvtc/trust-tasks` 0.32.2 has `hcp/grants/renew` 0.1** (response `accessToken`, `tokenExpiresAt`,
  `renewableUntil`) and `hcp/grants/request` 0.3 with `grantType` and the response's `election`. Nothing was added to the package.
- **The grant record already had** a `persistent` flag and a nullable token (step 2 refused such a record at restore); now the
  record writer never writes a token for a persistent grant, and restore serves it.
- **The interface needs no change.** `requestAccess` stays temporary-only (a `persistent` grantType there is still
  `not-supported`, as the contract cases and both fakes say). The new calls are on the implementation, as `requestAccessOn` is,
  so `spec/contract/*.json` is unchanged and the Rust side has nothing new to consume. A contract case for it would need the interface
  to gain a call, which is the maintainers' choice (see A14-1).

## Assumptions

**A14-1. The API is `requestAccessPersistent(request)` and `requestAccessPersistentOn(request, thread)` on `HcpKitClient`, plus
`isPersistent(id)`; not on the `HcpClient` interface.** Reason: the Rust `request_access_persistent` is on its client type, and
changing the interface would change the Rust trait and every fake. A `grantType` of `temporary` there is `malformed-request` (Rust:
`InvalidArguments`). Fallback: add `requestAccessPersistent` to the interface with a contract case, and a Rust counterpart.

**A14-2. A renewal refusal reads as `revoked` when the code's last segment mentions `revoked`, otherwise as `expired`.** Reason:
the interface's `EndedReason` has no "renewal refused"; the Rust `EndReason::RenewalRefused{code}` has no counterpart here, and
`expired` (`renewalLapsed`, `grantExpired`) and `revoked` are the two meanings the visitor needs. The event is `revoked` or `expired`.
Any refusal ends the handle, as in Rust. Fallback: add `renewal-refused` to `EndedReason`.

**A14-3. A renewal that cannot be sent or whose reply does not read leaves the handle as it is.** The call fails `unreachable` (or
`subject-unavailable` for a next step or a reply with no token) and is retried on the next use. Same as Rust (only a refusal ends).

**A14-4. A persistent grant has no `expiresAt` in `ConnectionInfo`** (the grant's `expiresAt` is null); a persistent grant with a
string `expiresAt` is ended at it, with no 24 hour cap. Fallback: report a far-future instant.

**A14-5. The renewal margin is 60 seconds, as Rust's `RENEW_MARGIN`.** A restored persistent grant has no token end on record
and is renewed on first use or restore, in place of the read-own check (a refusal then covers a revocation made while down).
Two calls at once share one renewal.

**A14-6. A temporary grant now also ends at its token's end** (`tokenExpiresAt`), as Rust's `instant_passed(token_expires_at)`, and a
restored temporary grant past it is not restored. The fake VTA gives the same end for both, so earlier tests are unaffected.

**A14-7. The fake VTA's codes are `hcp:grantRevoked`, `hcp:renewalLapsed`, `hcp:grantExpired`** (namespaced like `hcp:invalidToken`;
the un-namespaced form failed the error schema in the client). Its election defaults to `persistent`, set per thread with
`vta.elect(thread, ...)`; the renewal horizon (default 30 days) and persistent token life (24 hours) are fields. The real codes
of the renewal refusals are not fixed by the published task; the client reads only the last segment for `revoked`.

## Acceptance (plan step 14), and what holds each

All in `packages/hcp/test/persistent.test.ts`.

| Plan bullet | Test |
|---|---|
| Asks with `grantType: persistent` | `asks with grantType persistent, and the plain request does not` |
| Works after 24 hours | `a kept connection works after 24 hours, renewed with the client's key and no token` |
| Works after a restart with no stored token | `a kept connection works after a restart with no stored token` (the record is read through the seal and holds `token: null`; no issued token is in the raw file) |
| Not elected stays temporary | `... not elected (declined)` and `(none)`; `a temporary grant is not restored past its token's end` |
| Revocation ends it | `revocation ends a kept connection`, `a revocation made while the client was down ...`, `... on the next renewal too` |
| Past the renewal horizon reads as ended | `a grant past the renewal horizon reads as ended`, `... lapsed while the client was down ...` |

## Not run

No real VTA, mediator or wallet: the wallet's `hcp/grants/elect` and a real provider's renewal codes and horizon were not
exercised; the fake VTA stands in. The Rust client and this one were not run against each other's stores.
