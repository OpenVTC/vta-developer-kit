# Dependencies on the verifiable-trust-infrastructure (VTI) repository

Two parts of the kit build on code from https://github.com/OpenVTC/verifiable-trust-infrastructure (VTI), now merged on its
`main` and pinned to a commit there. Everything else (the interface crate, all TypeScript packages, the examples, the specification, CI's `native`
job) needs no VTI checkout.

| Kit part | Needs from VTI | Crates used |
|---|---|---|
| `crates/vta-kit-signin` (step 7, Rust sign-in) | the inbound-cookie change on `vti-oob-server`'s `HttpContext` (`with_cookies`, `cookie`), from the OIDC work (VTI PR #3389) | `vti-oob-server`, `vti-common`, `vti-trust-task-server`, `vti-specs-core`, `vta-sdk` (features `proof-verify`, `client`) |
| `modules/connect-service` (step 13) | `vta-hcp-client` with persistent grants and the `test-support` feature (native HCP client, VTI PR #3390 and its follow-ups) | `vta-hcp-client` |

## Current pin (2027-01-02)

Both crates are pinned to VTI `main` commit `1f9419ce6c01fcf1c1294799f3cb598bb4ce08e0` (#3663, the release of 2 January 2027), at
`https://github.com/OpenVTC/verifiable-trust-infrastructure`. `crates/vta-kit-signin/Cargo.toml` and
`modules/connect-service/Cargo.toml` name that URL and commit, so cargo fetches it: no local VTI checkout is needed.

What changed for the kit since the previous pin (`ffca43e06`, #3623, 69 commits earlier):

- **A reply counts only when the VTA signed it** (#3660, #3690). `vta-hcp-client` checks the proof on every reply, refusals
  included; one without the VTA's proof fails that call and changes nothing. When the VTA's key could not be looked up, the error
  is the new `HcpError::NotChecked`. The connect service reads it as `unreachable`, as it reads no answer: what was asked may have
  been done. Its fake VTA signs its replies now.
- **Keys, signatures and lists of keys have a maximum length** (#3710), in the sign-in crate and in the client.
- **A report of sharing that is sent again counts once** (#3690): the client sends it with an idempotency key made from the report.
- VTI answers errors as `trust-task-error/0.7`. The kit reads an error in any version.

The lock files take the versions VTI itself is released with, among them `affinidi-messaging-sdk` 0.63, `affinidi-tdk` 0.65 and
`trust-tasks-rs` 0.49. `rust-toolchain.toml` follows VTI's, 1.101.0.

The pin before that, `ffca43e06`, moved from `0f56ced49` (#3604, 15 commits earlier):

- **A renewal refused only for now keeps the grant** (#3623). Up to the previous pin, `vta-hcp-client` ended a kept grant and
  deleted its sealed record on any refusal of a renewal, `unavailable` included. Now only a final refusal (the grant revoked,
  expired, past its renewal horizon or not this client's) ends it; any other fails that call with `HcpError::PutOff` and is
  asked again on a later use. The same holds for the check of a grant restored after a restart, and a held request refused
  `unavailable` stays held. The connect service reads `PutOff` as `subject-unavailable`.
- The other changes to the crates below (in `vti-common`'s ACL entries and in `vta-sdk`'s signing) needed no change here.

The lock files also take `affinidi-did-resolver-cache-sdk` 0.11.8, `affinidi-did-resolver-traits` 0.3.1 and `affinidi-did-webs`
0.17.1, which VTI now requires.

#3623's own `CI` run on `main` was cancelled by the next push; its pull request's `CI` run passed.

Before that, `0f56ced49` moved from `30c92508b` (#3449, 114 commits earlier):

- **A signed document is its `issuer`'s, or it is refused** (VTI `683d8a102`). VTI's `verify_received_proof` returns whoever
  signed, as it always has, and leaves the comparison with `issuer` to its caller; the new `verify_received_issuer` makes it.
  `VtaCrypto` uses the second, as VTI's own `auth/oob` hosts do (`tests/crypto.rs`). `vti-oob-server` and the receive pipeline
  compare the two as well, before and after this change, so no sign-in was accepted that is now refused; an application that
  calls `Crypto::verify_authentication` itself is now covered too.
- `vta-hcp-client` 0.13 to 0.17: revocation notices and scan answers go through the same check, `hcp/grants/vta-answer/0.1` is a
  pinned task, and its `hcp-connect` link reader refuses `_exp` (VTI-LNK-145). The connect service needed no code change.
- The lock files took `affinidi-messaging-sdk` 0.60, `affinidi-messaging-delivery` 0.4 and `affinidi-tdk` 0.62.

To move the pin, use a commit on VTI `origin/main` whose CI passed, not a branch name:

```sh
scripts/pin-vti.sh --url https://github.com/OpenVTC/verifiable-trust-infrastructure --oob-rev <sha> --connect-rev <sha>
(cd crates/vta-kit-signin && cargo test -- --test-threads=1)
(cd modules/connect-service && cargo test --features fake-vta)
git add -A && git commit -s -m "build: move the VTI pin"
```

The first cargo command in each crate moves the lock file: the VTI crates, and only what they newly require. If cargo
reports `failed to select a version`, name the crate it locked in `cargo update -p <crate>` in that directory, and only that. A plain
`cargo update` also takes every other crate to its latest release; leave that to Dependabot, which waits a week.
Then read VTI's changes to the crates in the table above. A build that passes is not enough: VTI added
`verify_received_issuer` beside the function the kit called, and nothing failed to compile.

`scripts/pin-vti.sh --check` lists what is path and what is git. CI's `vti-dependent` and `connect-service` jobs build the
committed manifests and lock files with `--locked`: commit the lock files with the manifests, or those jobs fail. CI needs no
repository variables (earlier versions read `VTI_GIT_URL`, `VTI_OOB_REV` and `VTI_CONNECT_REV`; nothing does now).

The pin does not follow VTI by itself, and Dependabot leaves it alone (`.github/dependabot.yml`): a fix on VTI's `main` reaches
the kit when someone moves the pin.

## History (kept for the record)

2026-12-23 to 2026-12-29: VTI `main` at `30c92508b3189d0087cbfef9625d80bfd0169e59` (#3449, the OIDC provider and the cookie
change; it contains #3448, the native HCP client, as `d773b0b62`).

Before the merge the kit was verified on draft branches from a fork (2026-12-22: #3449 `feat/oidc-provider` at `7c0794592`,
#3448 `feat/native-hcp-client` at `d2e706dfa`, on `bmiller59/verifiable-trust-infrastructure`; earlier `a49511d28`, `b0cc452d1`,
`6484cd2df`, `630059969`). Those commits are superseded and may disappear when the fork branches are rebuilt.

## Old local-path setup (no longer the committed state)

`scripts/link-vti.sh` creates `.vti/oob` and `.vti/connect` symlinks to VTI checkouts. It only helps if you rewrite the
manifests back to path dependencies (`../../.vti/oob/<crate>`) by hand; `pin-vti.sh --restore` restores the committed (git)
form, not paths. Ignore it unless you are working on VTI and the kit together.

## Known flake: the sign-in `flow` tests in parallel

Against VTI `6484cd2df`, `cargo test` in `crates/vta-kit-signin` fails one `tests/flow.rs` case in about two runs in three (a
different case each time, with `auth/oob:rateLimited` where the test expects another code), and passes with
`cargo test --test flow -- --test-threads=1` (13 of 13) and in some parallel runs. The limiter is in `vti-oob-server`, not in
the kit (the crate's sources are unchanged from before this finding). Run the crate with `-- --test-threads=1` until the
limiter is made per-host or the tests give each host its own client key. Seen 2026-12-20, three runs of four.

Fallbacks, in the order of `docs/assumptions.md` S7-1, if the pin cannot be used: a registry release of `vti-oob-server` with
`with_cookies`; or carry the cookie change as a patch on a released `vti-oob-server`.
