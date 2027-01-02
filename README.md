# vta-developer-kit

A developer kit for native Human Context Protocol (HCP) and wallet sign-in on a person's VTA. A person on a website or
app presses one button, scans one code with their phone and decides there what the app may read about them; the kit gives
the developer that flow from a library in their own language, without the protocol.

**Status: pre-release, built and tested locally only.** Steps 1, 4, 7, 9, 10d, 12 (fallback only), 13 and 14 (TypeScript half)
of the plan exist. The TypeScript and the interface-crate tests run without any other repository. The Rust sign-in crate and
the connect service build on code from the VTI repository, pinned to a commit on its `main` (`docs/VTI-DEPENDENCIES.md`). A lab run against a real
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
| `crates/vta-kit-signin` | Rust sign-in (step 7): `OobHost` over `vti-oob-server` with a pluggable record store, the service's DID document, the browser half (`web/`), and `examples/serve.rs`. Its own workspace, built on the VTI repository at a pinned commit (git dependency, see below) |
| `packages/signin` | TypeScript sign-in (step 9, `@vta-developer-kit/signin`): the same host, door, cookies and DID document with no Rust process, over `@openvtc/rp-sdk`, and the browser half (a copy of the crate's `web/`, kept identical by a test). `spec/signin/cases.json` holds the shared flow cases |
| `examples/demo-site` | A demo site on the interface. Its source holds no task URI, key or token. `setup.js` runs it on the fake; `setup.real.js` on the real client (headless) |
| `modules/connect-service` | The connect service (step 13): the interface as JSON on loopback for a language with no native library, in Rust on `vta-hcp-client`. Its own workspace, built on the VTI repository at a pinned commit (see `modules/connect-service/README.md`). **Proof stops at the service.** Nothing native may depend on `modules/`; CI deletes it |
| `spec/connect-service/` | The service's API (`api.md`), its language-neutral cases (`cases.json`) and which contract cases run through it (`contract-map.json`) |
| `examples/python-connect` | Step 12's fallback: a Python client of the connect service (standard library only), an example and tests, shipped with the service as a wheel (`.github/workflows/release.yml` builds and releases it). The native Python client waits on the upstream Python Trust Tasks library |
| `examples/typescript` | Using the packages in your own Node application: install from a release, and four small programs |
| `examples/python-oidc` | A Python web site that signs people in with their VTA through the VTI OIDC provider (Flask and Authlib, ordinary OpenID Connect) |
| `docs/` | `KNOWN-LIMITS.md`: known limits and supported versions; `assumptions.md`: what was assumed, why, and the same-tier fallback, per step, with each step's "Not run"; `VTI-DEPENDENCIES.md`: the VTI commit the Rust sign-in and the connect service are pinned to |
| `lab/` | A lab with a real VTA and mediator (docker, the images from openvti-starter) and a stand-in wallet, no phone: `run.sh`, `RESULTS.md` (what ran and what did not), `FINDINGS.md`. Needs docker, an openvti-starter checkout (`STARTER=`) and the images; not part of CI |
| `scripts/` | `test-native.sh` runs what CI runs; `pin-vti.sh` moves the pinned VTI commit (`link-vti.sh` is the old local-path setup, see `docs/VTI-DEPENDENCIES.md`) |

Later steps slot in beside these: step 12 `packages/python` (blocked on the upstream Python library; until then Python uses
`examples/python-connect` on the connect service of step 13). Each passes the same contract cases by supplying a provider
control (see `spec/interface.md`).

## Native first

The core is the interface and its native implementations. It never imports, calls or configures a module. Native tests
pass with `modules/` deleted; CI does exactly that.

## Try it

Known limits and supported versions: read [`docs/KNOWN-LIMITS.md`](docs/KNOWN-LIMITS.md) first.

### Using the kit in your own application

You need no Rust and none of what follows:

- **TypeScript and JavaScript:** [`examples/typescript`](examples/typescript/README.md): install the packages as tarballs
  from a release, or build them (they are not on npm). HCP, OpenID Connect sign-in and wallet sign-in examples.
- **Python, read what a person shares (HCP):** [`examples/python-connect`](examples/python-connect/README.md): a wheel for Linux
  x86_64 and arm64 with the connect service and its client, and a local lab with no phone. Read its "Current limitations".
  Wheels and tarballs are attached to each [GitHub release](https://github.com/OpenVTC/vta-developer-kit/releases); the
  latest is [kit-v0.1.1](https://github.com/OpenVTC/vta-developer-kit/releases/tag/kit-v0.1.1), a pre-release. Each page also says how to build them.
- **Python, sign people in to a web site:** [`examples/python-oidc`](examples/python-oidc/README.md).

A full native Python Trust Tasks library with DIDComm and TSP bindings is planned by the VTI team
([said on #3390](https://github.com/OpenVTC/verifiable-trust-infrastructure/pull/3390)); there is no date yet.

### What you need

For working on the kit itself:

- `git`, and network access to GitHub (the Rust sign-in crate and the connect service fetch the VTI repository with cargo).
- Node.js 22 or newer with npm (the TypeScript packages and the demo).
- Rust 1.95 or newer (`rustup update stable`). The root workspace says 1.85, but the two VTI-dependent crates need 1.95.
- Python 3 (only for the connect-service example).
- Disk and time: the first Rust build of the sign-in crate or the connect service downloads and compiles the VTI crates;
  expect several GB of `target/` and a few minutes to tens of minutes.

### Quick start (nothing else to install, no VTA, no phone)

```sh
git clone https://github.com/OpenVTC/vta-developer-kit && cd vta-developer-kit
npm install
npm test                    # TypeScript: build, contract cases, vectors, demo checks
cargo test --workspace      # Rust: the same contract cases and vectors
npm start --workspace @vta-developer-kit/demo-site   # the demo at http://127.0.0.1:8080/ (runs on the fake)
```

The demo runs on an in-memory fake VTA: it shows the flow, and nothing leaves your machine. There is no phone step here.

### Rust sign-in

`crates/vta-kit-signin` builds on the VTI repository at the commit pinned in its `Cargo.toml`, so it is not part of the root
workspace and `cargo test --workspace` does not run it. Cargo fetches that commit by itself (`docs/VTI-DEPENDENCIES.md`).

```sh
cd crates/vta-kit-signin
cargo test -- --test-threads=1   # flow, door and unit tests (parallel runs can trip VTI's rate limiter, docs/VTI-DEPENDENCIES.md)
node --test web/signin.test.js   # the browser half
cargo run --example serve        # http://127.0.0.1:8080/ (the demo site also uses port 8080: stop it first, or set `SIGNIN_ADDR=127.0.0.1:8081`)
```

The example is not reachable by a wallet (a throwaway `did:key`, plain http): it shows the wiring only. A real service needs a
`did:webvh` behind TLS (see the comment at the top of `examples/serve.rs`).

### Connect service and the Python example (from source)

```sh
cd modules/connect-service
cargo test --features fake-vta       # against a fake VTA; a build with this feature is never for a real VTA
cd ../../examples/python-connect   # uses the binaries the line above built
python3 -m unittest discover -s tests
```

### Sign in from a Python site (OpenID Connect)

See `examples/python-oidc/README.md`. It needs no Rust.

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
| 7 | Rust sign-in | built; builds on VTI `main` at a pinned commit; a real wallet signing a real grant not run |
| 9 | TypeScript sign-in | built; carries its own `auth/oob` host (the served rp-sdk versions are not available); not run in a browser against a wallet |
| 10d | TypeScript one scan (open offer) | built; lab: open one scan over DIDComm and TSP passes against a real VTA and mediator; 0.2 requests and the known-VTA variant not run |
| 12 | Python client | native client blocked on the upstream Python Trust Tasks library; the stdlib client of the connect service is built; the connect service and its example have run against a real VTA in the lab |
| 13 | Connect service | built, with grants to keep (`requestAccessPersistent`); run against a real VTA and mediator in the lab (case 6, TSP and DIDComm, stand-in wallet) |
| 14 | Keep a connection (TypeScript) | built; lab: restart on the sealed store, revoke while down, persistent grant pass; renewal at the 24-hour horizon not run |
| 2, 3, 6, 8, 10a-c, 11 | VTI library, the wallet, the design note | not in this repository |

**Not run, honestly** (full lists in `docs/assumptions.md` and `lab/RESULTS.md`): a real phone (camera, owner check, the
election screen); the signed `vta-answer` from a real wallet; `fetch-request` 0.2 (the lab driver sends 0.1 only; the image serves 0.2, which was not exercised); the known-VTA
one scan in TypeScript; token renewal at the horizon (no clock hook); the browser half in a real browser against a wallet; the Rust sign-in crate and the connect service against the
newer VTI branches.

## Contributing, security, licence

`CONTRIBUTING.md` (DCO sign-off required, how to add a contract case), `SECURITY.md`, `LICENSE` (Apache-2.0).
