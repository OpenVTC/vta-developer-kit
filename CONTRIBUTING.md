# Contributing

This file is the repository's contributor guide, for people and for coding agents alike.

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
6. The match number is Keyring's convention; the interface carries it on a pending connection so that the application can
   show it (`spec/interface.md`, "The match number"). The design note's §3.3 predates this. Vectors test compatibility.

## Assume and flag

When the note and plan leave something open, investigate first (read the code or spec), then choose, mark the choice
**Assumption:** where it is used, and add it to `docs/assumptions.md` with the reason and a same-tier fallback. Never
defer what code could settle.

## Commits

- Sign off every commit (`git commit -s`): the `Signed-off-by:` trailer is your Developer Certificate of Origin
  (https://developercertificate.org/) and its name and email must match the commit's author or committer. A pull request
  with commits that lack it fails the DCO check. Sign commits cryptographically too (SSH or GPG) where you can.
- Put no tool, assistant or generator attribution lines or bylines in commit messages, code comments or docs.
- Small commits; conventional titles (`feat(spec): ...`, `test(ts): ...`, `docs: ...`, `ci: ...`).
- Before opening a PR, check that every commit in `<base>..<head>` has a `Signed-off-by:` matching its author
  (`git log --format='%an <%ae>%n%b' <base>..<head>`).

## Tests

- The contract cases in `spec/contract/cases.json` are the acceptance tests of the interface. A new operation or error code
  needs a case; the coverage tests in both bindings fail otherwise. Add the case once, in JSON, and both languages run it.
- Tests first for bug fixes. A control test shows a check can fail (see the no-token and demo-source checks).
- `cargo fmt --all -- --check`, `cargo clippy --workspace --all-targets -- -D warnings`, `cargo test --workspace`,
  `npm test`. `scripts/test-native.sh --delete-modules` is what CI runs.
- `crates/vta-kit-signin` is outside the root workspace (it builds on a pinned VTI commit, `docs/VTI-DEPENDENCIES.md`): run
  `cargo fmt --check`, `cargo clippy --all-targets -- -D warnings` and `cargo test` in its directory, and
  `node --test web/signin.test.js`. `modules/connect-service` is its own workspace too: the same, with `--features fake-vta`
  for clippy and the tests, then `python3 -m unittest discover -s tests` in `examples/python-connect`. CI runs all of these
  with `--locked`, so commit a changed lock file.
- `examples/python-oidc`: `pip install -r requirements.txt`, then `python3 -m unittest discover -s tests`.
- `.github/workflows/advisories.yml` checks the lock files for known vulnerabilities (`cargo deny`, `npm audit`, `pip-audit`): weekly, and
  on a pull request that changes dependencies. An ignore goes in `deny.toml` with its reason.
- `packages/signin/web/` is a copy of `crates/vta-kit-signin/web/`: change the crate's file, copy it, and `npm test` in the package
  fails until they match. Sign-in flow cases go once in `spec/signin/cases.json` (a Node test fails if a Rust flow test has no case).

## Releasing

`.github/workflows/release.yml`, with `scripts/release.mjs`. Set `version` in `examples/python-connect/pyproject.toml`
(it is the release's version, for the npm tarballs too) and `V=` in the READMEs of `examples/python-connect` and
`examples/typescript` (a test holds them equal), merge, then tag that commit of `main` `kit-v<version>` and push the tag.
The workflow builds the wheels on both architectures and the TypeScript tarballs, checks each installs and runs, and
publishes a pre-release with them, the example programs, `SHA256SUMS` and a provenance attestation. A manual run from a
branch builds and publishes nothing. The `package.json` files stay at `0.0.0` and private: only the packed copies differ
(`scripts/release.mjs`, `packedManifest`).

## Heavy runs

A full Rust build of the VTI-dependent crates is large (several hundred crates). Check free memory and disk first, and
run it niced (`nice -n 10 cargo test`); point `CARGO_TARGET_DIR` at a directory you can delete afterwards.

## Layout rules

`crates/` Rust crates (workspace members), `packages/` npm workspaces, `examples/` apps that use the interface,
`spec/` the language-neutral specification and its tests, `modules/` optional legacy support, `docs/` notes.
