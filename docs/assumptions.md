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
(`/srv/dev/code/tessero/verifiable-trust-infrastructure-worktrees/kit-oob`), the `feat/oidc-integration` commit that has
the cookie change. Reason: the cookie change is not on `main` yet (plan, "inbound cookies on `HttpContext`: no Rust sign-in
until it lands"), and the kit is local only. The paths are absolute so they hold from the main checkout and from kit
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
