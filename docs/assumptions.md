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
- **Assumption: the `pq` posture is read for signatures only.** A signer whose DID document declares `cryptoPosture: "pq"` must send
  a proof for each ML-DSA suite it lists a key for. VTI (`affinidi-did-common`, `posture.rs`) also lowers a declared `pq` when the
  document's messaging keys or services do not match it, and then accepts one Ed25519 proof; the kit refuses it. That is the
  strict side, and it concerns only a document that contradicts itself. Fallback: port the whole reading into `requiredSuites`,
  here and in `packages/signin`, which has the same rules.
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

**S4-2a. A held request asked again stays held only on a passing refusal.** These are `unavailable`, `internalError`,
`indeterminate` and any refusal marked `retryable: true`. `waitForGrant` fails with `rate-limited` (its `retryAfter`) or
`subject-unavailable`, and the connection stays `pending`. The next send waits as a renewal does (A14-3): a later `waitForGrant`
waits within its own `timeoutSeconds` and answers `pending` if that is shorter. Any other refusal ends the connection with
`denied`: the call that learns it fails with `malformed-request` or `unsupported-version` where the provider said that, otherwise
with `not-connected` (reason `denied`), and later calls with the latter. `requestAccess` tells the two apart with the same codes
and leaves no connection behind, but for a `permissionDenied` (S4-2). Reason: a request that can never succeed must not look
open for good, and the interface has a code for each side, so none is added; `denied` already covers a provider's refusal that is
not the person's (S4-2). `modules/connect-service` reads refusals the same way (`tests/refusals.rs`; the Rust
client has the rule from VTI #3623), with four differences, because the library's errors do not carry more. A passing refusal always
reads as `subject-unavailable`: `HcpError::PutOff` names a wait, but not whether the VTA or the client chose it. A first request
refused with a code of its own and `retryable: true` reads as refused for good: `HcpError::Refused` does not carry the mark. A
first request refused with `permissionDenied` fails with `not-connected` (reason `denied`) and leaves no connection, where the
TypeScript client answers an ended one. And `details.reason: "denied"` (S4-2) is not seen: `EndReason::Refused` carries only the code,
so a held request refused with it reads as `declined`. Fallback: a reason of its own (`refused`).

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
none; after a refusal that passes, S4-2a) until `timeoutSeconds`. A granted connection's expiry is a timer on the real clock and a check on every use. A grant is
never taken to last more than 24 hours past the time the client saw it, whatever the VTA says. A held request is not expired
locally: the VTA is asked (S4-2).

**S4-10. Replies are trusted only when checked.** A reply is believed only if its issuer is the VTA's DID, its recipient is
the client, its thread is the request's, its proof verifies, its type is the request's response, a next step or an error, and
its payload satisfies the pinned schema (`ajv`). An error is taken in any version of `trust-task-error`, and only its `code`
and `retryAfter` are checked: a newer VTA answers in a newer version, with codes the pinned schema does not list. A code the
kit does not know is a refusal, `subject-unavailable` with its fixed text. Anything else is reported as `unreachable` (fixed text), and no connection or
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

---

# Assumptions, step 7 (Rust sign-in)

Written 2026-12-19. `crates/vta-kit-signin`: `OobHost` over `vti-oob-server`, a pluggable record store, the service's DID
document, the browser half and an example. Plan step 7; design note section 3.4. Each entry says where it is used, why, and
the same-tier fallback.

## Investigated (read, not assumed)

- **The host side already exists in #3389.** Read on `feat/oidc-integration` (`6484cd2df`, through a detached worktree of
  the VTI repository, removed with the build): `vti-oob-server`'s `HttpContext::with_cookies` and `cookie` (inbound
  cookies, duplicate names refused, `Debug` prints names only), and the OIDC provider's `oob_host.rs`, `binding.rs`,
  `cookie.rs`, `signin.rs`, `http.rs` and `web/signin.js`. Nothing of the OIDC logic (authorization requests, admission
  against an allow list, the OIDC session and logout, `sub` derivation) is copied. What is taken: the shape of the host
  (one audience, step signer, carried proofs, gate, audit, `complete`), the `__Host-` cookie format, the three binding
  points (door, `audit(requested)`, `complete`), the receive pipeline wiring of the door, the QR route and the browser
  script (JCS, base58, WebCrypto, `request`/`redeem`). Where it differs: the binding cookie is set by the sign-in page
  instead of by an authorization request, and the browser half asks the service who is signed in instead of going to an
  OIDC resume URL.
- **Where a wallet posts.** `<TrustTaskHTTPS endpoint>/trust-tasks` (`vta-sdk` `auth_light.rs`), and the provider's
  template advertises `<origin>/v1` and `<origin>/signin` (`vti-oidc-provider/src/setup/tests.rs`). The kit's DID document
  and routes use the same.
- **`vta-sdk` features.** `trust_task_sign` (`HolderKey`, signing in place) needs the `client` feature, not only
  `proof-verify`. The crate's `vta-crypto` feature turns on both.

## Assumptions

**S7-1. A path dependency on a local VTI checkout.** `vti-oob-server`, `vti-common`, `vti-trust-task-server`,
`vti-specs-core` and `vta-sdk` are path dependencies on a detached worktree of the VTI repository at `6484cd2df`
(reached through `.vti/oob`, see `docs/VTI-DEPENDENCIES.md`), the `feat/oidc-integration` commit that has
the cookie change. Reason: the cookie change is not on `main` yet (plan, "inbound cookies on `HttpContext`: no Rust sign-in
until it lands"), and the kit is local only. The paths go through the git-ignored `.vti/` symlinks (`scripts/link-vti.sh`), so no machine path is tracked and they hold from the main checkout and from kit
worktrees alike. Fallback, in order: (a) a git dependency on the VTI repository at a commit with the change, once #3389 is
pushed; (b) the registry version of `vti-oob-server` once it is released with `with_cookies`; (c) carry the cookie change as a patch on a released `vti-oob-server` (a small additive change to `HttpContext`: the
`with_cookies` constructor and `cookie` reader). It cannot be done kit-side, because `dispatch` reads the connection from the
library's own task-local.

**S7-2. Its own workspace.** `crates/vta-kit-signin` has its own `[workspace]` and lock file and is listed under `exclude`
in the root manifest. Reason: it pulls the VTI dependency graph (several hundred crates); the interface crates and CI do
not need it, and CI has no VTI checkout. Consequence: `cargo test --workspace` at the root does not run it; it is run from
its directory (`CONTRIBUTING.md`). Fallback: make it a member and have CI check out the VTI repository.

**S7-3. "Pluggable record store" means two stores.** The `auth/oob` request rows are a `vti_common::store::KeyspaceHandle`,
because `vti-oob-server`'s `OobHost::records` returns one and its compare-and-set works on it; the caller chooses the
backend of that store (the VTI store). Bindings and sessions, which the kit owns, are the `SigninStore` trait, with
`MemoryStore` here. Reason: the library's row type is not ours to abstract. Fallback: a `SigninStore` over the same
keyspace.

**S7-4. The store never holds a secret.** Bindings are stored under the SHA-256 of the binding cookie's value and sessions
under the SHA-256 of the session id, so a copy of the store cannot be turned into a cookie. Fallback: store the raw values.

**S7-5. The binding cookie is set by the sign-in page, fresh on every load, 30 minutes.** The note says the server binds a
`request` to the browser that started it and gives a session only to a `redeem` from that browser; it does not say where the
browser first gets the cookie. The page is the natural place (the OIDC provider uses its authorization request). One
cookie binds one request: a second `request` with the same cookie is refused at the door and not bound in the library
(`bind` is one compare-and-set on request and cookie together). A reload makes a new cookie, so a person who reloads starts
over. The lifetime covers a request, its claim window and its decision window with room to spare. Fallback: a
`POST /signin/start` endpoint that makes the cookie, so a page cache cannot matter.

**S7-6. Cookie names and attributes.** `__Host-vta_signin` (binding) and `__Host-vta_session` (session), each `Secure`,
`HttpOnly`, `SameSite=Lax`, `Path=/`, no `Domain`, with `Max-Age`. These are the attributes of note section 3.4. Browsers
treat `http://localhost` as secure for `Secure` cookies, so the example works on loopback. Fallback: none needed; the
names are one constant each.

**S7-7. The session is the kit's own, and `session_max_secs = 0` turns it off.** A session record holds the persona DID, the
time of approval and its end; the application reads it with `OobHost::session(cookie value)`. It ends no later than the
grant's `sessionEndsAt` and no later than `session_max_secs` (default 8 hours). With `0`, no session or cookie is made and
the application uses the persona DID that `redeem` returns once. Fallback: a session type the application defines.

**S7-8. "Returns the persona DID once"** is the library's consume-once on `redeem` (`approved -> consumed`): the answer
carries `subject` once, and a second `redeem` is `alreadyDecided`. The kit adds that a `redeem` that fails the binding
check is also spent, so the right browser cannot retry after a wrong one (the library spends the request whatever the
host answers). Fallback: none.

**S7-9. The policy is `Policy::admits(did)`, default allow all.** Asked at the library's three gates and again at
`redeem`. A refusal after the DID has proved itself says "not allowed" to the wallet and the browser; before, it says
nothing of why. An `Err` refuses. The OIDC provider's allow list is not copied: a generic service decides for itself.
Fallback: a list of DIDs in the settings.

**S7-10. Crypto is a trait; `VtaCrypto` is the real one.** `Crypto` has the four things the host needs of its keys (sign a
step, sign a response, verify an `authentication` proof, verify an `assertionMethod` proof). `VtaCrypto` (feature
`vta-crypto`, default) uses `HolderKey` and `TrustTaskVmResolver` as the VTI services do. The tests use a `Crypto` that
trusts the carried `issuer`, as `vti-oob-server`'s own flow test does, so they exercise the library's checks and the kit's
binding, not proofs. The proofs themselves (JCS, `eddsa-jcs-2022`) are covered by the VTI crates' tests and, on the
browser side, by the vectors in `web/jcs.vectors.json`. Not run: a real wallet signing a real `grant`. Fallback: none.

**S7-11. The door.** `door::router` serves `POST /v1/trust-tasks`, `GET /signin` (page), its script and stylesheet, `GET
/signin/qr/{id}`, `GET /signin/me` and `POST /signin/logout`, with the paths settable. It has no rate limit and no cap on
pending requests beyond the library's per-address caps: those belong to the service's front (a proxy or middleware).
The client address is the socket's unless `trust_forwarded_for` is set, which takes the last `X-Forwarded-For` entry and is
only safe behind a proxy that overwrites the header. `logout` is a `POST` with a `SameSite=Lax` cookie, which a cross-site
form post does not carry; no further CSRF token. Fallback: take the OIDC provider's limiters (`vti-common` `rate-limit`).

**S7-12. The browser half confirms with the service, not with the redeem answer.** After `redeem` ends in anything but
`pending`, the page asks `GET /signin/me` and shows the DID the service holds, with "Continue" and "Not me" (which ends the
session). A lost `redeem` response therefore still works, and a refusal leaves no session to confirm. Reason: the note asks
the browser half to confirm the identity that signed in; only the service's session is authoritative. Fallback: show
`redeem`'s `subject` and skip the second request.

**S7-13. The DID document helper is the body only.** `did_document` builds the document for the service's key (one
Multikey as `#key-0`, listed for `authentication` and `assertionMethod`) with the `TrustTaskHTTPS` (`<origin>/v1`) and
`SignInPortal` (`<origin>/signin`) services. It requires an `https` URL. Making a `did:webvh` log and publishing it is the
caller's, as it is in the VTI templates. The portal being at `/signin` is the kit's route. Fallback: a path the caller
passes in.

**S7-14. The example's DID is a `did:key`.** So that it runs with no hosting; a wallet cannot reach it. Real services use a
`did:webvh` and TLS. Not run: a wallet scanning the example's code.

**S7-15. Edition and toolchain.** Edition 2024, `rust-version` 1.95 (the VTI workspace's; the interface crates stay at
1.85). Fallback: none, the VTI crates need it.

---

# Assumptions, step 9 (TypeScript sign-in)

Written 2026-12-19. `packages/signin` (`@vta-developer-kit/signin`): both halves of sign-in in TypeScript with no Rust process.
Plan step 9; design note section 3.4. The Rust crate of step 7 is the reference: the TypeScript host serves the same wire, with
the same check order, binding rule and cookies, and passes the same cases. Each entry says where it is used, why, and the
same-tier fallback.

## Investigated (read, not assumed)

- **What `@openvtc/rp-sdk` serves.** `npm view @openvtc/rp-sdk`: versions 0.1.0 to 0.4.0, latest 0.4.0 (2026-12-14). I unpacked 0.4.0 and read
  `src/oob/{types,service,verify,did-document,link,qr,did-key}.ts`, `proof.ts` and `jcs.ts`. Its `OobSignInService` and verifiers
  serve **`auth/oob` 0.1 of every task**, with instants as integer epoch seconds (`claimDeadline`, `decisionDeadline`,
  `notAfter`). `vti-oob-server` (read on the step 7 checkout) serves `request/0.2`, `claim/0.2`, `prove/0.3`, `respond/0.3`
  carrying `grant/0.3`, `redeem/0.2`, `identify/0.1` and `cancel/0.1`, with RFC 3339 `claimClosesAt`, `decisionClosesAt`,
  `sessionEndsAt`. The browser half (`web/signin.js`) and every wallet that talks to the Rust crate speak those. Versions 0.3 to
  0.5 of some tasks exist in `vti-specs-core` (device enrolment, four-digit numbers) and are served by neither.
- **What of rp-sdk is version-independent**, and is used: `jcsCanonicalize`, `eddsaJcsHashInput` and `attachEddsaJcsProof`
  (the `eddsa-jcs-2022` proof), `ed25519DidKey` and `ed25519KeyFromDidKey`, `DidKeyDocumentResolver` and
  `resolveRelationshipKey`, `buildTriggerLink`, and `renderQrSvg` with its default encoder (from `@openvtc/rp-sdk/browser`,
  which loads under Node). The trigger link `buildTriggerLink` makes equals the text of `vti_oob_server::trigger_link` (a test).
- **The Rust host's order of checks and refusals** (`vti-oob-server/src/tasks.rs`, `record.rs`, `util.rs`, and the spine of
  `vti-trust-task-server`), read in full for the six handlers and ported: windows (claim 120 s, decision 120 s, ended rows kept
  600 s), five pending requests and eight open polls per address, the held `redeem`, the one attempt per request, `notAuthorized`
  that says nothing of why before the DID has proved itself, the context digest (`z` plus base58 of the sha2-256 multihash of the
  JCS of the signed step 2), and the status of each code (`trust-tasks-https` `status_for_code`: standard codes per its table,
  every extended code 422). The acceptance window is `vti-common`'s `VTI_ACCEPTANCE_WINDOW`: ten minutes of age, one minute of skew.
- **`web/` runs unchanged in Node 22.** `runSignIn` takes a `fetch`, a `ui` and a `navigate`, so a test drives the real browser half
  against the real server half, with real Ed25519 proofs on both sides (`test/door.test.ts`).

## Assumptions

**S9-1. The kit carries its own `auth/oob` state machine; it depends on `@openvtc/rp-sdk` 0.4.0 for the rest.** Plan step 9 says to
bring rp-sdk up to the served versions and depend on it, with the fallback that the kit implements its own. rp-sdk 0.4.0 cannot
serve them (above), and there was no rp-sdk checkout on the build machine, so changing it is not possible here and is blocked on the
`rp-sdk-js` maintainers, as the plan's "Blocked on whom" table says. So the fallback is taken for the state machine (`host.ts`,
`records.ts`, `wire.ts`) and rp-sdk is used for what does not depend on the versions (list above). rp-sdk is pinned exactly
(0.4.1 now). `test/web.test.ts` fixes the versions the kit serves. Fallback: depend on
a fork of rp-sdk that serves 0.2/0.3. The lock-in is small: the host's
records and stores are the kit's own interfaces, so replacing the machine does not change a service's code.

**S9-1a. Two exchanges, and who can sign in with which** (read on 2 January 2027). The wallet's tasks are served in two exchanges, by
the TypeScript host and by the Rust crate, through `vti-oob-server`:

| Exchange | Tasks | The service's steps and the grant are signed for |
|---|---|---|
| `attested` | `claim/0.2`, `prove/0.3`, `respond/0.3` with `grant/0.3` | `assertionMethod` |
| `operational` | `claim/0.4`, `prove/0.6`, `respond/0.5` with `grant/0.5` | `authentication` |

The exchange is fixed at the claim, and kept with the request (`OobRequest.exchange`). A grant by an identity that separates its keys by
role is accepted only from its `operational` key, in either exchange (VTI-KEY-234, `src/approver.ts`).

| Wallet | Kit, TypeScript and Rust | rp-sdk main (after 0.4.1, second exchange only) |
|---|---|---|
| 0.2.0 (VTI-Fig), identity at key level 1 | yes, in the first | no |
| 0.3.0 and 0.3.1, identity at key level 1 | yes, in the first | yes: refused first, then the wallet claims again in the second exchange |
| 0.3.0 and 0.3.1, identity at key level 2 or 3 | yes, in the second | yes |

Wallet 0.2.0 knows only the first exchange, so an identity at key level 2 or 3 cannot sign in with it anywhere. Differences from the
Rust crate: `respond/0.4` with `grant/0.4` and `redeem/0.7` are not served here; no released wallet sends the former, and the page uses
`redeem/0.2`. Tests: `test/exchanges.test.ts`, and the shared cases in both exchanges. The protocol code of wallets 0.2.0 and 0.3.1 was
also run against the TypeScript host by hand, with a stand-in for the VTA that signs; no wallet was run in a browser.

Raising the rp-sdk pin changes nothing in this: the kit takes only the proof, DID document, trigger link and QR helpers from it, and
all tests of `packages/signin` pass with rp-sdk main too. Replacing `host.ts`'s machine with rp-sdk's service would shut out
wallet 0.2.0, and the page would have to move to `request/0.3` and `redeem/0.7`. So the kit keeps its host.

**S9-2. The receive pipeline is the kit's own (`door.ts`), not `vti-trust-task-server`'s spine.** Order: the binding refusal for a
`request`, type served, signer an Ed25519 `did:key` (`keyUnsupported`), recipient, freshness (`issuedAt` required, at most ten minutes
old plus one minute of skew, a stated `expiresAt` honoured), proof present, proof verifies for `authentication` and is the
issuer's, the document id not seen before (`idConflict`, 409), then dispatch. A carried document (`identify`, `grant`) gets the same
checks in `host.ts`, with its proof for the purpose its version names (S9-1a). Payloads are checked for the members the host reads,
not against the generated JSON Schemas as the Rust types do. Fallback: validate against the bundles in `vti-specs-core/trust-tasks/auth/oob/`
with ajv (`packages/hcp` already uses it). Not run: a schema-invalid payload with a valid proof gets a `malformedRequest` or is
read as the nearest valid form in some cases; it never gets a session, because every state change re-checks the record.

**S9-3. The browser half is a copy of the Rust crate's `web/`, kept identical by a test.** `packages/signin/web/` holds
`signin.js`, `signin.css`, `signin.html`, `jcs.vectors.json` and `signin.test.js`, byte for byte. `test/web.test.ts` fails if any file
differs from `crates/vta-kit-signin/web/` or a file is missing from either. Reason: a published package cannot reach into a crate
directory, and the crate cannot reach into a package; one source of truth would need a third place. The edit flow: change the
Rust crate's file, copy it here, both tests pass. Fallback: a `scripts/` copy step that runs before both builds and a `.gitignore` for
the copy, or one npm package that the crate's build reads.

**S9-4. The shared cases are `spec/signin/cases.json`, run from Node only.** They are the 13 flow tests of
`crates/vta-kit-signin/tests/flow.rs`, one case each with the Rust test's name (kebab-case); a Node test fails if a Rust flow test has
no case, so the two cannot drift apart unnoticed. The Rust crate does not yet run the file (its own tests remain, and they
exercise the same steps). The host under test uses a crypto that trusts the carried `issuer`, as the Rust rig does: the
cases cover the state machine and the binding, and `test/door.test.ts` covers real proofs. Fallback: add a runner for the file to
the Rust crate (the step vocabulary is in the file's `about`).

**S9-5. Two pluggable stores, as in Rust (S7-3), shaped for a database.** `RequestStore` holds the `auth/oob` rows with a
compare-and-set on a revision (`replace(id, expectedRev, next)`), which is what the library's `transition` needs and what a SQL
`UPDATE ... WHERE rev = ?` gives. `SigninStore` (bindings and sessions) and `AcceptedIdStore` (replay) are as in the Rust crate. The
package ships memory versions for tests, examples and one process. A bind is one step on request and cookie together. Bindings are
stored under the SHA-256 of the cookie, and sessions under the SHA-256 of the session id (S7-4). Fallback: one store interface.

**S9-6. A held `redeem` is woken in process.** The wake-up on a state change is an in-memory map, as the Rust library's notifier is.
With more than one process, a change made by another process is seen at the end of the hold (`redeemHoldMs`, default 25 s), not
at once. A deployment on several processes sets the hold to a few seconds, or wakes the host from its store's change feed. Fallback:
poll the store every second inside the hold.

**S9-7. `RealCrypto` signs with a seed the caller supplies and resolves personas through a resolver the caller supplies.** The
service key is an Ed25519 seed (custody is the caller's: this package does not read a vault). Personas are resolved by rp-sdk's
`DidKeyDocumentResolver` by default (`did:key` only), with a fallback resolver for `did:webvh` and the like, as rp-sdk's own README
asks of its users. The proof checks are the issuer's `verificationMethod`, `DataIntegrityProof` and `eddsa-jcs-2022`, the purpose,
and a relationship of that method in the issuer's document. Fallback: a `Crypto` of the caller's own (the interface is four methods).

**S9-8. Cookies, page and session are as in the Rust crate (S7-5 to S7-8, S7-11, S7-12).** `__Host-vta_signin` is set by the page, fresh
on every load, 30 minutes; one cookie binds one request; `__Host-vta_session` is a fresh 256-bit id issued only to the browser the request
was bound to, and one the browser brought is deleted; `sessionMaxSecs: 0` issues none; `GET /signin/me` and `POST /signin/logout` as
there. Every cookie is `Secure`, `HttpOnly`, `SameSite=Lax`, `Path=/`, no `Domain`. No rate limit beyond the per-address caps, and no
CSRF token beyond `SameSite=Lax` (S7-11). `X-Forwarded-For` is read only with `trustForwardedFor`. Fallback: as in S7.

**S9-9. Node 22 or later.** The tests run the browser half, which uses WebCrypto Ed25519, under Node; 22 has it. The server half uses
`node:http` only in the adapter (`Door.listener()`); `Door.handle` takes and returns plain objects, so another framework wraps it.

**S9-10. No scheduled sweep.** `OobHost.sweep()` removes rows that ended more than ten minutes ago; the service calls it from a timer. Fallback:
the store expires rows itself.

## Acceptance (plan step 9), and what holds each

| Plan item | Test |
|---|---|
| Passes step 7's vectors | `web.test.ts` (the JCS vectors through the browser's canonicaliser and rp-sdk's; the trigger link text) and `web/signin.test.js` (the browser half's own tests, run from the package) |
| Passes step 7's binding test | `cases.test.ts`: the binding cases (`a-redeem-without-the-cookie-...`, `a-redeem-with-another-cookie-...`, `a-request-that-carried-no-binding-cookie-...`, `one-cookie-binds-one-request`) |
| The Rust flow cases | all 13 of `cases.json`, with a test that none is missing |
| Wrong number, expired, approval expired, replay, planted session id, policy before and after the DID proved, cookie attributes, persona once and `alreadyDecided` | the same cases |
| Real proofs, the door and the real browser half | `door.test.ts`: the page and its cookie, the request refused off the page, a full sign-in by `runSignIn` against the door with a wallet that signs, the other-browser attack, tampered, misaddressed, stale, unsigned, replayed and non-`did:key` documents, a grant signed for the wrong purpose, `me`, `logout`, the QR route, `sessionMaxSecs: 0`, the DID document |
| No Rust process | the package imports nothing from the crate at run time; only the tests read its `web/` and `flow.rs` as files |

## Not run

No real wallet, phone or browser; no `did:webvh` persona resolved (the resolver is the caller's); no published `did:webvh` log for the
service; no Rust host against the TypeScript browser half or the TypeScript host against the Rust one over a socket (the browser half is
the same file, and its wire is what the Rust crate serves, but the two servers were not run against each other); no multi-process
store. The wallet in the tests is a simulation that signs with real keys, not Keyring.

---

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
- **Canonical request ids (2026-12-20).** The vector was replaced by the Rust crate's file as changed on VTI PR 3418 (request id
  `u3Zq7Xb1Kc9VmT2pNw4Lr8Hs6Ye0Ja5FdQ1aB2cD3cE`, 43 characters; the old `...cD3e` was 42 characters with unused bits set, so
  not canonical). `FetchCode` now refuses, as the Rust reader does (VTI-LNK-033), an `_id` that is not 22 to 43 characters, or
  whose length is not a whole number of bytes, or whose last character has unused bits set; the schema's 22 to 256 is no longer
  the reader's rule. **Assumption:** PR 3418's fixture is the source until the plugin generator is published (its README says so).
  Fallback: copy the plugin's file once it is published and named in that README.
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
lockfile); `npm ci` is the normal route.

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
  is renewed instead of read at the VTA; any renewal refusal ends the handle and forgets the record (as read then: at the
  current pin a refusal only for now keeps both, `docs/VTI-DEPENDENCIES.md`); one not elected stays temporary.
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
Only a refusal that says the grant is gone ends the handle: `grantRevoked`, `grantExpired`, `renewalLapsed`, `invalidToken`, or
`permissionDenied` not marked `retryable` (renew 0.1, "Errors": the id names no grant of this client). The Rust client
(`vta-hcp-client`) has the same rule and the same waits from VTI #3623, which the kit's pin now includes
(`docs/VTI-DEPENDENCIES.md`); there the call fails with `HcpError::PutOff`. The check of a restored temporary grant follows
the same rule. Fallback: add `renewal-refused` to `EndedReason`.

**A14-3. A renewal that cannot be sent or whose reply does not read leaves the handle as it is.** The call fails `unreachable` (or
`subject-unavailable` for a next step or a reply with no token) and is retried on the next use. Any other refusal (`unavailable`, one marked `retryable`, a code the kit does not know) keeps the
handle too: the call fails `subject-unavailable`, `rate-limited` or `unsupported-version`, nothing is served, and the client never
retries by itself. A later use asks the VTA again only once the wait is over: its `retryAfter`, at most an hour, or else 1 second,
doubling to at most 5 minutes. Calls before that fail the same way without asking.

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

# Assumptions, steps 13 and 12 (the connect service, and the Python fallback)

Written 2026-12-19, branch `feat/step-13` (off kit `feat/step-9` 8d44176, with `feat/step-14` 9995924 merged in; step 7 came in
through step 9). Plan step 13 (the connect service, `modules/connect-service`) and the step 12 fallback (a Python example client of
the service, `examples/python-connect`). The design note wins over this file. **Plan fallback for step 12:** Python applications use
the connect service until the upstream Python Trust Tasks library exists (note section 3.1, rule 8; plan step 12). **Plan fallback for
step 13:** none is named; a language with no native library has no way in without the service.

## Investigated (read, not assumed)

- **Order.** The note (3.1, rule 8) and plan (step 13) put the service after every native step except step 12, which waits on an
  upstream library. This branch holds steps 1, 4, 7, 9, 10 (the parts testable here) and 14, so it starts as the plan says.
  Nothing outside `modules/` depends on it: its own Cargo workspace root (`[workspace]` in its manifest; the root workspace members are
  `crates/*`), no npm workspace names it. Checked by running the native tests with `modules/` deleted (see "Acceptance").
- **The Rust library** (`vta-hcp-client`, VTI `feat/hcp-14` 630059969) was read for what the service can stand on. It gives grants kept
  across a restart (`GrantStore`, `restore_grants`), persistent grants, the notice listener and `confirm_grant`. It does **not** give a
  kit-interface client: the kit's Rust interface crate has the trait and the in-memory fake only, and no plan step writes a Rust
  client of the interface (a Rust application uses the library directly). So the interface's rules (unconfirmed gating, one error
  vocabulary, handles, events, the hold and the 24-hour cap) are written in `connector.rs`, in the module, over the library. They are
  the TypeScript client's rules (`packages/hcp/src/client.ts`), ported.
- **What the library hides** (read in `client.rs`, `error.rs`, `observe.rs`): a refusal's `retryAfter` is not in `HcpError::Refused`;
  `EndReason::Refused` does not say a "no" from an expired hold; there is no clock to inject (it reads the real time for token ends);
  and a client made `with_wire` (the library's test hook) does not start the notice listener a connected one starts. See S13-6.
- **The reference wire.** `with_wire` and `HcpWire` are public under the library's `test-support` feature. The service's fake VTA uses
  them; a build without the `fake-vta` feature does not enable the hook and cannot reach a fake.
- **A Python Trust Tasks library.** The note names it as the VTI team's plan (3.6, 5, 6); a search of the build machine's checkouts found none, and
  no network search was made. So step 12 proper cannot start; see S12-1.
- **`--listen` in `vti-mcp-common`** (`listen.rs`, as the note cites): loopback only, a bearer secret. The service takes the same two
  rules; its start-up refuses anything else.

## Assumptions

- **S13-1 (the library by path).** `modules/connect-service/Cargo.toml` depends on `vta-hcp-client` by path on
  `.../verifiable-trust-infrastructure-worktrees/kit-connect`, a **detached worktree of 630059969** made for this step (`git worktree
  add --detach`). Reason: the library is not published with persistent grants and `hcp-14` must not be touched. **Fallback:** a git
  dependency on the VTI branch, or the crates.io release once there is one; the manifest line changes, nothing else. The worktree
  stays in place, as step 7's `kit-oob` does: the module's build needs it. Remove it with
  `git -C <VTI repo> worktree remove .../kit-connect` once the dependency is a published one.
- **S13-2 (loopback TCP, not a Unix socket).** The note allows "a Unix socket or loopback". Chosen: loopback TCP, because the
  callers include Python's `urllib` and test tools, none of which take a socket path without a custom handler. **Fallback:** a Unix
  socket listener beside it (axum serves both); the secret stays required.
- **S13-3 (one client per VTA, identities sealed in a state directory).** Each person has their own VTA, so the service holds one
  `HcpClient` per VTA DID, each with its own `did:key` identity (the mediator permits one socket per DID), minted on first use and kept
  with the grants in a `RecordStore` (plaintext file backend, **AES-256-GCM sealed** under a 32-byte `seal.key` of mode 0600 that the
  service makes in its state directory). Reason: the file backend is the one that needs no desktop keyring on a server; the library
  refuses to write without a seal key. **Fallback:** the library's other backends (OS keyring, Azure Key Vault) through
  `RecordStore::new`, or a seal key the operator supplies in the environment. Losing the directory or the key loses the kept
  connections (the people connect again).
- **S13-4 (labels and names).** A connection's `label` is the caller's (the contract expects it back); the configured application
  name (`--app-name`) is what `discover` reports and what the service gives as the source of an entry the application writes. The
  library keeps no label with a grant, so a connection restored after a restart shows the configured name. **Fallback:** keep the
  label in the service's own sealed record, or show only the configured name.
- **S13-5 (the connection id is the library's handle).** One namespace, nothing to map, and the same id after a restart. A handle is
  random (`hcp-` and 12 hex digits) and opens nothing without the secret.
- **S13-6 (gaps in the library, reported not worked around).** (a) `retryAfter` of a rate-limited refusal is lost in `HcpError::Refused`,
  so the service answers `subject-unavailable` and the two contract cases that need `rate-limited` do not map
  (`spec/connect-service/contract-map.json`). (b) A refusal does not say whether the person said no or the hold passed: the service
  keeps its own 300-second hold (configurable, `--hold-seconds`; a request for a grant to keep has the election window more,
  `--election-window-seconds`, 3600, because the VTA holds an approved one until `electBy`: read in `vta-hcp/src/request.rs`
  at the pin) as the TypeScript client does, and reads a refusal as `declined`
  inside it and `expired` after it. (c) The library reads real time for token ends: the service keeps its own clock for the hold and for
  a grant's end (the system clock; the fake VTA's in tests), and reads `expired` itself, ahead of the library. A token the VTA refuses
  after the grant's end (as recorded or as answered) reads `expired`, not `revoked`. (d) `with_wire` clients start no notice listener:
  the test build pumps the wire into `handle_inbound` itself (`pump_inbound`); a real, connected client starts its own. **Fallback
  for all four:** the same fields added to the library (a change in the VTI repository, small and local to `client.rs`).
- **S13-7 (what a restart keeps).** Granted connections, with their confirmed state, as the library keeps them (written before the
  grant is reported). A request undecided when the service stopped is not kept (the library does not keep pending slots); the
  application asks again. Ended connections are not listed after a restart. Handled revocation notices are remembered in memory only
  (the library's default `NoticeLog`): a notice the mediator re-delivers after a restart is handled again, and ends a handle that the
  read-own check at restore had already ended, with no second event (one terminal event per connection). **Fallback:** a `NoticeLog`
  over the record store.
- **S13-8 (events are a cursor).** `onEvent` over HTTP is a long poll with a cursor, not a stream: `{after, waitSeconds}`, the last
  1000 events kept in memory, a new subscription starting at the newest. Reason: every language has HTTP and a loop; none needs a
  streaming library. A caller that is slow loses the oldest events and still sees the terminal state in `connections`. **Fallback:**
  server-sent events on a second route.
- **S13-9 (limits).** Secret at least 24 characters; bodies at most 64 KiB; `Host` must be loopback (a rebinding page is refused); a
  failed authentication is not rate-limited and not logged with the caller's input. Reason: the service is reachable by local
  processes only, and any of them can try; a secret of that length is not guessed over loopback in practice, and a delay would only
  slow honest callers. **Fallback:** a short delay after repeated failures.
- **S13-10 (persistent grants).** `grantType: persistent` on `requestAccess` is `not-supported`, as the interface says (rule 6).
  The service offers `requestAccessPersistent` beside the interface, as the TypeScript client does, over the library's
  `request_access_persistent`; a kept grant has no end of its own and its token is renewed by the library. Tested against the
  fake VTA only (its election and renewal are the fake's); not run against a real VTA. **Fallback:** drop the operation.
- **S13-11 (the target is a VTA the application names).** Neither the connect scan nor one scan is offered, so a "wrong number" cannot
  arise. `denied` appears when the VTA refuses a first request, or a held one with another code than `permissionDenied` (S4-2a).
  **Fallback:** the connect scan operation on the same routes once a use needs it; the library has `ConnectScan`.
- **S13-12 (the module's tests are not in the kit's native CI).** They need the VTI tree (as the Rust sign-in crate's do, S7-1) and
  the `fake-vta` build. The kit CI runs the native tests with `modules/` deleted, and builds and tests the module in a job of its own.
- **S13-13 (the fake VTA is a test double).** It does not verify the proof on what the service sends. It signs its replies and
  the revocation notice it pushes, as the library uses neither without the VTA's proof. It keeps one 4-hour grant per request. It is a separate process so that the service can be killed and started while the VTA stays. It proves the
  service's behaviour, not a real VTA's.
- **S12-1 (step 12 proper is blocked).** The native Python client is to be built on the VTI team's Python Trust Tasks library with
  DIDComm and TSP bindings; none exists in the trees searched. Nothing is written for it. **When it exists**, the contract tests run
  on it as they run on the service: the engine in `examples/python-connect/tests/engine.py` reads `spec/contract/cases.json` and
  `spec/vectors/` and drives a client through the provider control of the fake VTA (`decide`, `revoke`, `advance`, `failNext`,
  `setReachable`, `addDirective`, plus the token search and the writes count). The native client then supplies the same provider
  control by a fake VTA of its own (a Python port of `modules/connect-service/src/fake/vta.rs`, or the Rust fake over HTTP), and the
  engine's `call` goes to the client's methods in place of the HTTP primitive. The Python demo of the step ("connects, reads, survives
  a restart, is revoked") is `examples/python-connect/example.py` and `tests/test_example.py` with the transport replaced.
- **S12-2 (the example is standard library only).** `urllib` and `unittest`, no packages, Python 3.9 or later (the tests use
  `str.removeprefix`, so 3.9). Reason: the point of the fallback is an application with no install step. **Fallback:** none needed.

## Acceptance (plan step 13), and what holds each

| Plan bullet | Test |
|---|---|
| Passes the contract tests over its local API | `modules/connect-service/tests/contract.rs` (every case of `spec/contract/cases.json` except the three named in `spec/connect-service/contract-map.json`, with the reason each); the same cases in `examples/python-connect/tests/test_cases.py` |
| No response or log holds a token | the contract harness searches every service and fake-VTA log, per case, for each token the VTA issued; `tests/safety.rs` `no_token_is_in_a_response_a_log_or_a_file_in_the_clear` also searches every response, the state directory's files (raw) and a restart; the connect-service case `a-token-is-in-no-response`; a control shows the search finds a token that is put there |
| Refuses a non-loopback address | `tests/safety.rs` `a_non_loopback_address_is_refused` (`0.0.0.0`, a LAN address, `::`, an IPv6 documentation address: the binary exits 2 and says loopback), and `a_request_for_another_host_is_refused_even_with_the_secret` |
| Refuses a caller with no or a wrong secret | `tests/safety.rs` (none, wrong, a prefix, one byte added, upper-cased, `Basic`, empty `Bearer`: the same `401`, and the VTA hears nothing); cases `a-call-with-no-secret-is-unauthorized`, `a-call-with-the-wrong-secret-is-unauthorized`, `an-unauthorized-call-does-nothing` |
| An example in a language with no native library connects, survives a restart and is revoked through it | `examples/python-connect/tests/test_example.py` (Python, against the running service and the fake VTA: connects and shows display-only data, is refused a write until it confirms, survives a crash of the service with the same id and confirmed state and no second request, is told of a revocation, and ends on a revocation made while the service was down) |
| Native tests pass with `modules/` deleted | `scripts/test-native.sh --delete-modules` in a throwaway worktree: fmt, clippy, the Rust tests and the TypeScript typecheck and tests all passed with `modules/` gone (2026-12-19) |

## Not run

At step 13 (2026-12-19) no real VTA, mediator or phone: the service was run only against its fake VTA. It has since run
against a real VTA and mediator over TSP and DIDComm (lab case 6, `lab/python-connect`; still no phone, and
`docs/KNOWN-LIMITS.md` says what that leaves out). Not run at step 13: a TSP or DIDComm connection by the service
(the fake VTA is an HTTP wire in place of the library's session), a real VTA's refusal codes and holds, the persistent-grant path
through the service, the service under load, and the service on another machine than this one. The Python tests were run with the
Python 3.14.4 on this machine only (the code uses nothing newer than 3.9). Results on 2026-12-19: the service's Rust tests (`cargo test
--features fake-vta`) pass (20 API cases, the mapped contract cases, 6 safety tests, the time unit test), fmt and clippy `-D warnings` are clean
for the fake-vta and the real build; the Python suite (9 tests, the contract subset and the 20 API cases included) passes.

---

# Lab (a real VTA and mediator, no phone)

Branch `feat/lab`; everything is under `lab/`. `lab/run.sh` brings up the stack, runs the cases and writes
`lab/RESULTS.md`; `lab/FINDINGS.md` holds the findings (F-L1 to F-L7). One Linux host, 2026-12-20.

## Investigated (read and run, not assumed)

- Docker works for the `dev` user (rootless). The starter's images are local: `vta:0.100.0-0faeda7d`, `mediator:0.57.0-f00e34d5`,
  redis, caddy. Nothing was built or pulled, no pin edited; the starter's entrypoint scripts are mounted read-only.
- The starter's local mode cannot run the kit (REST only, `localhost`, no mediator): F-L2. The lab uses the starter's own
  tunnel-mode recipe (`PUBLIC_HOST`, `MEDIATOR_DID`) with names and a TLS front of its own instead of Cloudflare.
- The real VTA over DIDComm through the real mediator answers the kit client and the stand-in wallet; TSP is advertised in
  the VTA's document but the library has no TSP carrier over a mediator (F-L5).

## Assumptions

- **Assumption: the stand-in wallet is the VTA's admin `did:key`, which the starter already makes the HCP management
  client.** It decides consent requests (`task-consent/decision` 0.2, `assertionMethod`), elects (`hcp/grants/elect`),
  revokes and sets the context, over DIDComm, as `vta-mcp/src/hcp_e2e.rs` does. Reason: that is what Keyring's wallet-side
  calls are. Fallback: a second did:key set as management client with `hcp/management-client/set`.
- **Assumption: `netPolicy: { allowPrivate: true }` is the lab's only relaxation, and the lab names are not public.**
  Reason: the names resolve to a front on this host. Fallback: real names on a throwaway domain.
- **Assumption: the did:webvh log is read from the front without verifying its chain** (the lab's `resolveDid`). Reason: the
  point is the HCP exchange, not the log. Fallback: use a verifying resolver from `@openvtc/vti-didcomm-js`.

## Acceptance (what ran, with the stack up)

Round one: number (1a, 1b), entries with and without a repeated idempotency key (4a, 4b), confirm, restart on the sealed
store, revoke while down (3a, 3b), persistent election (5a). Round two (F-L5 closed in the driver, `lab/node/site.mjs`): the
connect scan with the wallet's answer reaching the site's did:peer through the mediator (2a); the open one scan, TS
`OpenOffer`, `fetch-request` 0.1, over DIDComm (2c-didcomm) and over TSP with the VTA's relationship invite to the did:peer
(2c-tsp); and the three open live questions, all answered yes (Q1 to Q3). Output: `lab/RESULTS.md`.

- **Assumption: the stand-in wallet answers a connect scan with Keyring's unsigned legacy answer**
  (`keyring/hcp/vta-answer/1.0`, `decision: "yes"`), sent through the mediator to the site's did:peer, and triggers a one scan
  with `hcp/grants/fetch-request/0.1` (leg A) as the Management Client. Reason: the image has no signed `vta-answer`, and
  that is what a wallet's leg A is. Fallback: the signed task once a VTA that serves it is pinned.
- **Assumption: the site's TSP service is spelled `TSPTransport` in the did:peer** (as the starter's did:peer does), naming
  the mediator; the kit's minted DID has only a `dm` service. Reason: `tsp` is expanded differently by resolvers.

- **Assumption (F-L8 fix): the DIDComm thread of an answer is the inbound message's `thid`, else its `id`.** Reason: that is what the VTA's
  `sendAndWait` waits on (observed: timeout without it, success with it). Fallback: also accept the Trust Task `threadId`.
  The fix added optional members only (`DidcommLink.reply`, `HcpWire.inboundThread`, a second argument to `OfferInbox.onDocument`);
  the shared interface is unchanged.

## Not run

2b (known VTA, 10a: no TypeScript variant exists; the Rust `offer_by_code` is 10a), 2c-v02 (`fetch-request` 0.2: the driver
sends 0.1 only; the image of this run serves 0.2, which was not exercised), 5b (renewal at the horizon: no clock hook), 6 (the connect service and Python: not built at that step; built and run since, `lab/python-connect`),
and the signed `vta-answer` (F-L9). Row 7 (Rust `hcp_e2e`) is in RESULTS.md with its real outcome.

## Phone-only checks left for a person

1. Scan the connect code (site to Keyring) and read the request screen: that it names the site and purpose and nothing else.
2. Approve, decline and let a request expire on the phone; revoke from the connection list while a site is up and while it is down.
3. Scan the one-scan code (open 10b; and 10a on the Rust side), including the owner check on the phone and the camera path.
4. The persistent-grant choice screen (the election) and that the phone's list shows the grant as persistent.
5. Anything that needs Keyring's own signatures (the signed `vta-answer`) rather than the stand-in wallet's.

## Host rules: allow only methods known to name no host

**HR-1. A DID passes the host rules only if its method is known to name no host, or its host meets VTI-LNK-060.**
`did:web`, `did:webs` and `did:webvh` name a host and are checked; `did:scid:vh:1` is checked on its `src` host;
`did:key` and `did:peer` name none and pass. Every other method (unknown methods, `did:example`, `did:scid` forms other than
`vh:1`) is refused, for a VTA DID and for a mediator or endpoint DID alike, because a method this code does not know may
name a host it cannot see. Reason: a deny-list of host-naming methods lets a new one through (`did:webs:localhost:...` did).
Fallback: if a method that names no host is needed, add it to the allow list in `packages/hcp/src/hostRules.ts` with a test.
The contract cases and the fake VTA use `did:web:vta.example.com` for this reason (they used `did:example:vta`).

## The match number on a pending connection

**Assumption: the field is `matchNumber` on `ConnectionInfo`, on a pending connection only.** Reason: the person cannot
approve in Tessero Keyring without it, the client is what can compute it (the VTA sends none: it is
`SHA-256(threadId || 0x00 || clientVid) mod 10000`, as Keyring's `hcp/matchNumber.ts` and `vta-hcp-client::match_number`
compute it), and a granted or ended connection has no use for it. The design note's §3.3, which keeps the number out of the
interface, needs the same change in the VTI repository. Fallback: a `matchNumber` operation beside the interface.

**S4-2 still holds.** A wrong number reads `declined` against a real VTA, so `denied` is not reported for it.

# Assumptions, the release (wheels and TypeScript tarballs)

- **S12-3 (where it is released).** A GitHub release of this repository, from a `kit-v<version>` tag on a commit
  of `main` (`.github/workflows/release.yml`), with a build provenance attestation and `SHA256SUMS`; marked as a
  pre-release. Not PyPI: no name is reserved there. Reason: the least a person needs to install without Rust, and nothing
  that cannot be withdrawn. **Fallback:** publish the same wheels to PyPI with trusted publishing.
- **S12-4 (first version).** The `version` in `examples/python-connect/pyproject.toml`; the tag must name it. The first was `0.1.0`.
  **Fallback:** any version, changed there and in the README's `V=`.
- **S12-5 (architectures).** Linux x86_64 and aarch64, `manylinux_2_28`, each built on a GitHub runner of its own
  architecture. Reason: where servers run; the service does not build on Windows and macOS has not been tried.
  **Fallback:** add a macOS job once someone can run it there.
- **S-release-1 (TypeScript as tarballs, not npm).** `npm pack` of the three packages, attached to the same release, with
  one version for everything (the wheel's). A packed package names another kit package by its tarball's URL in the same
  release, so npm never looks up `@vta-developer-kit/*` in the registry, where the scope is not the kit's. Reason: usable
  without cloning, and nothing that cannot be withdrawn. **Fallback:** publish to npm once the scope is registered.
- **Not run:** the workflow on GitHub (its build and smoke-test steps were run by hand, arm64 by cross-compiling and
  emulation), and the attestation and release steps.
