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
