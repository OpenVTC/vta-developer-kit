# vta-developer-kit

A developer kit for native Human Context Protocol (HCP) and wallet sign-in on a person's VTA. A person on a website or
app presses one button, scans one code with their phone and decides there what the app may read about them; the kit gives
the developer that flow from a library in their own language, without the protocol.

**Status: pre-release, built and tested locally only.** Steps 1, 4, 7, 9, 10d, 12 (fallback only), 13 and 14 (TypeScript half)
of the plan exist. The TypeScript and the interface-crate tests run without any other repository. The Rust sign-in crate and
the connect service build on unreleased code from the VTI repository (`docs/VTI-DEPENDENCIES.md`). A lab run against a real
VTA and mediator (`lab/RESULTS.md`) passed 16 checks, and 4 are not run; **nothing has been run with a real phone**
(`docs/assumptions.md`, "Not run" in each section, and "Phone-only checks left for a person"). Design and plan:
`native-hcp-developer.md` and `native-hcp-developer-plan.md` in the VTI repository (`docs/05-design-notes/`, under review in
[OpenVTC/verifiable-trust-infrastructure#3390](https://github.com/OpenVTC/verifiable-trust-infrastructure/pull/3390)); the
note wins over the plan, and over this repository when they disagree.

## Layout

| Path | What |
|---|---|
| `spec/` | The interface (`interface.md`), error codes (`errors.md`, `errors.json`), operation list, language-neutral contract cases (`contract/cases.json`) and link and number vectors (`vectors/`) |
| `crates/vta-kit-interface` | Rust binding: traits, types, errors, link and number helpers, `FakeHcp`, the contract runner |
| `packages/interface` | TypeScript binding (`@vta-developer-kit/interface`): the same, in an npm workspace |
| `packages/hcp` | The real TypeScript HCP client (`@vta-developer-kit/hcp`): Trust Tasks on TSP and DIDComm, the connect scan, the sealed grant store, and (under `./testing`) a local fake VTA |
| `crates/vta-kit-signin` | Rust sign-in (step 7): `OobHost` over `vti-oob-server` with a pluggable record store, the service's DID document, the browser half (`web/`), and `examples/serve.rs`. Its own workspace, built on a local VTI checkout (see below) |
| `packages/signin` | TypeScript sign-in (step 9, `@vta-developer-kit/signin`): the same host, door, cookies and DID document with no Rust process, over `@openvtc/rp-sdk`, and the browser half (a copy of the crate's `web/`, kept identical by a test). `spec/signin/cases.json` holds the shared flow cases |
| `examples/demo-site` | A demo site on the interface. Its source holds no task URI, key or token. `setup.js` runs it on the fake; `setup.real.js` on the real client (headless) |
| `modules/connect-service` | The connect service (step 13): the interface as JSON on loopback for a language with no native library, in Rust on `vta-hcp-client`. Its own workspace, built on a local VTI checkout (see `modules/connect-service/README.md`). **Proof stops at the service.** Nothing native may depend on `modules/`; CI deletes it |
| `spec/connect-service/` | The service's API (`api.md`), its language-neutral cases (`cases.json`) and which contract cases run through it (`contract-map.json`) |
| `examples/python-connect` | Step 12's fallback: a Python client of the connect service (standard library only), an example and tests. The native Python client waits on the upstream Python Trust Tasks library |
| `docs/` | `assumptions.md`: what was assumed, why, and the same-tier fallback, per step, with each step's "Not run"; `VTI-DEPENDENCIES.md`: which VTI branches the Rust sign-in and the connect service need |
| `lab/` | A lab with a real VTA and mediator (docker, the images from openvti-starter) and a stand-in wallet, no phone: `run.sh`, `RESULTS.md` (what ran and what did not), `FINDINGS.md`. Needs docker, an openvti-starter checkout (`STARTER=`) and the images; not part of CI |
| `scripts/` | `test-native.sh` runs what CI runs; `link-vti.sh` and `pin-vti.sh` set up the VTI dependencies (local path, or git at a pinned commit) |

Later steps slot in beside these: step 12 `packages/python` (blocked on the upstream Python library; until then Python uses
`examples/python-connect` on the connect service of step 13). Each passes the same contract cases by supplying a provider
control (see `spec/interface.md`).

## Native first

The core is the interface and its native implementations. It never imports, calls or configures a module. Native tests
pass with `modules/` deleted; CI does exactly that.

## Try it

```sh
npm install
npm test                    # TypeScript: build, contract cases, vectors, demo checks
cargo test --workspace      # Rust: the same contract cases and vectors
npm start --workspace @vta-developer-kit/demo-site   # the demo at http://127.0.0.1:8080/ (runs on the fake)
```

### Rust sign-in

`crates/vta-kit-signin` depends on a checkout of the VTI repository that has the inbound-cookie change
(`docs/assumptions.md`, S7-1; `docs/VTI-DEPENDENCIES.md`), so it is not part of the root workspace and `cargo test --workspace`
does not run it. Link a checkout first (the connect service in `modules/` is set up the same way):

```sh
scripts/link-vti.sh /path/to/vti-checkout
cd crates/vta-kit-signin
cargo test -- --test-threads=1   # flow, door and unit tests (parallel runs can trip VTI's rate limiter, docs/VTI-DEPENDENCIES.md)
node --test web/signin.test.js   # the browser half
cargo run --example serve   # http://127.0.0.1:8080/
```



## Licence

Apache-2.0 (`LICENSE`). Commits are signed and signed off (DCO).

## Reviewing, in order

1. `spec/interface.md`, `spec/errors.md` and `spec/contract/cases.json`: the interface and its acceptance cases.
2. `crates/vta-kit-interface` and `packages/interface`: the two bindings and the fake; both run the same cases.
3. `packages/hcp`: the real TypeScript client (Trust Tasks on TSP and DIDComm, connect scan, sealed grant store, one scan).
4. `crates/vta-kit-signin` and `packages/signin` (with `spec/signin/cases.json`): sign-in, Rust and TypeScript.
5. `modules/connect-service` and `spec/connect-service/`: the JSON-on-loopback service; `examples/python-connect`.
6. `docs/assumptions.md` (every **Assumption:** with its fallback), then `lab/RESULTS.md` and `lab/FINDINGS.md`.

## Status against the plan

| Step | What | State |
|---|---|---|
| 1 | Interface, fake, contract runner, vectors, demo | built; passes against the fake |
| 4 | TypeScript HCP client | built; fake VTA only, plus the lab (DIDComm through a real mediator) |
| 5 | School sites | not in this repository (openvti-starter) |
| 7 | Rust sign-in | built; needs unpushed VTI code; a real wallet signing a real grant not run |
| 9 | TypeScript sign-in | built; carries its own `auth/oob` host (the served rp-sdk versions are not available); not run in a browser against a wallet |
| 10d | TypeScript one scan (open offer) | built; lab: open one scan over DIDComm and TSP passes against a real VTA and mediator; 0.2 requests and the known-VTA variant not run |
| 12 | Python client | native client blocked on the upstream Python Trust Tasks library; the stdlib client of the connect service is built, not run against a real VTA |
| 13 | Connect service | built; run only against its fake VTA |
| 14 | Keep a connection (TypeScript) | built; lab: restart on the sealed store, revoke while down, persistent grant pass; renewal at the 24-hour horizon not run |
| 2, 3, 6, 8, 10a-c, 11 | VTI library, the wallet, the design note | not in this repository |

**Not run, honestly** (full lists in `docs/assumptions.md` and `lab/RESULTS.md`): a real phone (camera, owner check, the
election screen); the signed `vta-answer` from a real wallet; `fetch-request` 0.2 (the lab image serves 0.1); the known-VTA
one scan in TypeScript; token renewal at the horizon (no clock hook); the connect service and the Python example against a
real VTA; the browser half in a real browser against a wallet; the Rust sign-in crate and the connect service against the
newer VTI branches; CI itself on GitHub (the workflow is written, not yet run there).

## Contributing, security, licence

`CONTRIBUTING.md` (DCO sign-off required, how to add a contract case), `SECURITY.md`, `LICENSE` (Apache-2.0).
