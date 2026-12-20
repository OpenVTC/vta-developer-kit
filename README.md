# vta-developer-kit

A developer kit for native Human Context Protocol (HCP) and wallet sign-in on a person's VTA. A person on a website or
app presses one button, scans one code with their phone and decides there what the app may read about them; the kit gives
the developer that flow from a library in their own language, without the protocol.

Status: **steps 1 and 4 of the plan** (interface and demo; the TypeScript HCP library). `packages/hcp` is the real client
over TSP and DIDComm; it passes the contract and vectors against a local fake VTA. It has not been run against a real VTA,
mediator or phone (see `docs/assumptions.md`, "Not run"). Design and plan:
`native-hcp-developer.md` and `native-hcp-developer-plan.md` in the VTI repository (`docs/05-design-notes/`); the note
wins over the plan, and over this repository when they disagree.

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
| `docs/` | `assumptions.md`: what was assumed, why, and the same-tier fallback |
| `scripts/` | `test-native.sh` runs what CI runs |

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

`crates/vta-kit-signin` depends by path on a checkout of the VTI repository that has the inbound-cookie change
(`docs/assumptions.md`, S7-1), so it is not part of the root workspace and `cargo test --workspace` does not run it:

```sh
cd crates/vta-kit-signin
cargo test                  # flow, door and unit tests
node --test web/signin.test.js   # the browser half
cargo run --example serve   # http://127.0.0.1:8080/
```

Heavy runs on the shared machine go through the queue described in `CONTRIBUTING.md`.

## Licence

Apache-2.0 (`LICENSE`). Commits are signed and signed off (DCO).
