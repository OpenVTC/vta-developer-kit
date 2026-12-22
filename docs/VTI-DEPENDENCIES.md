# Dependencies on the verifiable-trust-infrastructure (VTI) repository

Two parts of the kit build on code from https://github.com/OpenVTC/verifiable-trust-infrastructure (VTI) that is **not on its
`main` yet**. Everything else (the interface crate, all TypeScript packages, the examples, the specification, CI's `native`
job) needs no VTI checkout.

| Kit part | Needs from VTI | Crates used |
|---|---|---|
| `crates/vta-kit-signin` (step 7, Rust sign-in) | the inbound-cookie change on `vti-oob-server`'s `HttpContext` (`with_cookies`, `cookie`), from the OIDC work (VTI PR #3389) | `vti-oob-server`, `vti-common`, `vti-trust-task-server`, `vti-specs-core`, `vta-sdk` (features `proof-verify`, `client`) |
| `modules/connect-service` (step 13) | `vta-hcp-client` with persistent grants and the `test-support` feature (native HCP client, VTI PR #3390 and its follow-ups) | `vta-hcp-client` |

## Which VTI branches and commits

Values below were read from the VTI checkout on the build machine on 2026-12-20. None of these branches is known to be
pushed; **a SHA stops being valid when its branch is rebuilt or rebased**, so treat this table as what was true on that date,
and re-read it from the branches before pinning.

| Need | Branch | Local head on 2026-12-20 | Status |
|---|---|---|---|
| Cookie change (sign-in) | `feat/oidc-provider` | `2aac82810` | Being rebuilt by another agent; it may not exist upstream yet. It contains `with_cookies` in `vti-oob-server`. The kit has **not** been built against it. |
| Cookie change (sign-in), what the kit was verified on | `feat/oidc-integration` | `6484cd2df` | The kit's sign-in tests (Rust and browser half) ran on this commit. Local only; superseded by the branch above. |
| Native HCP client (connect service) | `feat/native-hcp-client` | `aa78640e0` | Has `vta-hcp-client`. The kit has **not** been built against it. |
| Native HCP client, what the kit was verified on | `feat/hcp-14` | `630059969` | The connect service's tests ran on this commit. Local only. It is **not** an ancestor of `feat/native-hcp-client` (that branch was rebuilt). |

So: the two commits the kit was tested on (`6484cd2df`, `630059969`) are the only verified pair, and neither is pushed. The two
newer branches are the intended pins; whether `crates/vta-kit-signin` and `modules/connect-service` compile and pass against
them is **not yet known** and is the first thing to check once they are pushed.

The sign-in crate needs one pin that has both the cookie change and the `vta-sdk` features it names; the connect service
needs one pin that has `vta-hcp-client`. They may be the same commit once the branches are merged.

## Current state (2026-12-22)

The branches are pushed, as draft pull requests on OpenVTC/verifiable-trust-infrastructure, from a fork:

| Need | PR | Fork branch | Pinned commit |
|---|---|---|---|
| Cookie change and the newer `OobHost` (sign-in) | #3449 | `feat/oidc-provider` | `7c0794592e8c8b4acd583e89fc42cd55c46ceed3` |
| Native HCP client (connect service) | #3448 (stacked on #3418) | `feat/native-hcp-client` | `d2e706dfa34a2bb983a62244df9173d60d0c5eba` |

`crates/vta-kit-signin/Cargo.toml` and `modules/connect-service/Cargo.toml` as committed here name that fork
(`https://github.com/bmiller59/verifiable-trust-infrastructure`) at those commits (the earlier pins, `a49511d28` and
`b0cc452d1`, were from before #3449 and #3448 were rebuilt; the connect-service one is no longer on the branch), and CI's `vti-dependent` and
`connect-service` jobs pin the same through the repository variables. Both builds and tests passed against them. **These pins
move**: when either PR is rebased they change, and when it merges the URL becomes the OpenVTC repository and the commit a
`main` commit. Re-pin with `scripts/pin-vti.sh --url <url> --oob-rev <sha> --connect-rev <sha>`, then `cargo update` and commit
the lock files in both crates. The table above this section is the history of how they were first verified.

## Known flake: the sign-in `flow` tests in parallel

Against VTI `6484cd2df`, `cargo test` in `crates/vta-kit-signin` fails one `tests/flow.rs` case in about two runs in three (a
different case each time, with `auth/oob:rateLimited` where the test expects another code), and passes with
`cargo test --test flow -- --test-threads=1` (13 of 13) and in some parallel runs. The limiter is in `vti-oob-server`, not in
the kit (the crate's sources are unchanged from before this finding). Run the crate with `-- --test-threads=1` until the
limiter is made per-host or the tests give each host its own client key. Seen 2026-12-20, three runs of four.

## Local development (path dependencies, what the repository ships)

The two `Cargo.toml` files use path dependencies through git-ignored symlinks, so no machine path is tracked:

```sh
scripts/link-vti.sh /path/to/vti-checkout-with-cookies [/path/to/vti-checkout-with-hcp-client]
# creates .vti/oob and .vti/connect (second argument defaults to the first)
(cd crates/vta-kit-signin && cargo test -- --test-threads=1)
(cd modules/connect-service && cargo test --features fake-vta)
```

Without `.vti/` these two crates do not build; the root workspace (`cargo test --workspace`) and `npm test` do not need it.

## Publishable setup (git dependencies)

Once the VTI commits are pushed to a URL you can name:

```sh
scripts/pin-vti.sh --url https://github.com/OpenVTC/verifiable-trust-infrastructure --oob-rev <sha> --connect-rev <sha>
(cd crates/vta-kit-signin && cargo update && cargo test)
(cd modules/connect-service && cargo update && cargo test --features fake-vta)
git add -A && git commit -s -m "build: pin the VTI dependencies"
```

`scripts/pin-vti.sh --check` lists what is path and what is git; `--restore` puts the paths back. The script takes SHAs only
(a branch name would move). CI's `vti-dependent` job runs the same script from three repository variables (`VTI_GIT_URL`,
`VTI_OOB_REV`, `VTI_CONNECT_REV`) and is skipped while they are unset.

Fallbacks, in the order of `docs/assumptions.md` S7-1: a registry release of `vti-oob-server` with `with_cookies`; or carry the
cookie change as a patch on a released `vti-oob-server`.
