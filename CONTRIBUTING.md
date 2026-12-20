# Contributing (and notes for agents)

This file is written to be read by people and by coding agents. It is the repository's CLAUDE.md-style guide.

## What this repository is

The developer kit of the native HCP and sign-in design (`native-hcp-developer.md`). **The note is normative**; where this
repository and the note disagree, this repository is the bug. `§n` below means the note's section n.

Rules from the note that shape every change:

1. `hcp/*` and `auth/oob` Trust Task flows are the product. The **core** never imports, calls or configures a module
   (`modules/`). Native tests pass with every module deleted (§3.1).
2. One SDK interface, named after HCP's operations and not after REST (§3.2). A feature lands in the core first.
3. A new connection is unconfirmed: reads are display-only and writes fail until `confirm` (§3.2). A contract case holds it.
4. A handle is opaque. No operation returns, logs, or puts in an error or event an access token (§3.2).
5. Server-side libraries hold the application's keys and tokens. **Demo and example sources hold no task URI, key or
   token**; a test scans for them.
6. The match number is Keyring's convention and is not part of the interface (§3.3). Vectors test compatibility.

## Assume and flag

When the note and plan leave something open, investigate first (read the code or spec), then choose, mark the choice
**Assumption:** where it is used, and add it to `docs/assumptions.md` with the reason and a same-tier fallback. Never
defer what code could settle.

## Commits

- `git commit -s`, signed. Identity `Brendan A. Miller <code+os@brendanmiller.com>` for author, committer and
  `Signed-off-by`. Never disable signing.
- No AI, Claude or Anthropic attribution anywhere: commit messages, code comments, docs.
- Small commits; conventional titles (`feat(spec): ...`, `test(ts): ...`, `docs: ...`, `ci: ...`).
- Before opening a PR, check DCO with `dco-identity-check.sh <base>..<head>`.

## Tests

- The contract cases in `spec/contract/cases.json` are the acceptance tests of the interface. A new operation or error code
  needs a case; the coverage tests in both bindings fail otherwise. Add the case once, in JSON, and both languages run it.
- Tests first for bug fixes. A control test shows a check can fail (see the no-token and demo-source checks).
- `cargo fmt --all -- --check`, `cargo clippy --workspace --all-targets -- -D warnings`, `cargo test --workspace`,
  `npm test`. `scripts/test-native.sh --delete-modules` is what CI runs.
- `crates/vta-kit-signin` is outside the root workspace (it builds on a local VTI checkout, `docs/assumptions.md` S7-1/S7-2): run
  `cargo fmt --check`, `cargo clippy --all-targets -- -D warnings` and `cargo test` in its directory, and
  `node --test web/signin.test.js`. CI does not run it until the VTI dependency is a published one.
- `packages/signin/web/` is a copy of `crates/vta-kit-signin/web/`: change the crate's file, copy it, and `npm test` in the package
  fails until they match. Sign-in flow cases go once in `spec/signin/cases.json` (a Node test fails if a Rust flow test has no case).

## Heavy runs on the shared machine

This machine is shared. Before a build or full test run check `free -h`, `uptime` against `nproc`, and
`vartmp-tidy check` (it fails under 20 GiB free on `/`). Run under `umask 002` and nice, through the queue:

```sh
umask 002; export TMPDIR=/var/tmp/<user>-<topic>-<date>/tmp CARGO_TARGET_DIR=/var/tmp/<user>-<topic>-<date>/target
nice -n 10 /srv/dev/scratch/bam_bot/heavy-run.sh local <label> -- <command>
```

Put a `.keep-until` file (ISO date, purpose, owner) in the task directory and remove your build trees at the end.

## Layout rules

`crates/` Rust crates (workspace members), `packages/` npm workspaces, `examples/` apps that use the interface,
`spec/` the language-neutral specification and its tests, `modules/` optional legacy support, `docs/` notes.
