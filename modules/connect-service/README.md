# vta-kit-connect-service

The connect service (design note section 3.6, plan step 13): the kit's HCP interface as JSON on loopback, one
`POST /v1/<operation>` each, for an application in a language that has **no native library**. Python is the first. It is
legacy support, not the product: the product is the native libraries (`packages/hcp`, the Rust library), and a language
with a native library does not use this.

Written in Rust, on `vta-hcp-client` (the VTI team's HCP client), so it speaks TSP and DIDComm to the person's VTA, holds
the client identity, the grant handles and the access tokens, and keeps granted connections across a restart in a sealed
store. The kit's native code does not depend on it: CI deletes `modules/` and the native tests still pass
(`scripts/test-native.sh --delete-modules`).

## Where proof stops

**Proof stops at the service.** The service talks to the VTA, verifies what the VTA signed (the library does) and tells the
application what it concluded. The application trusts the service and the loopback socket between them. It cannot check
that a grant is real, that a revocation is genuine, or that an entry came from the person: it sees JSON from a process it
configured. A person's keys stay in their VTA; the service holds only its own: the client identities it minted per VTA
(did:key, sealed), grant handles and the tokens (sealed, never returned). Anything that can read the service's state
directory and seal key, or call its socket with its secret, can act as the application.

The discovery answer (`POST /v1/discover`, with the secret like every call) says the same in its `proofStopsAt` and `proof`
members.

## What it refuses

- A listen address that is not loopback (`0.0.0.0`, a LAN address, `::`), at start-up, and a request whose `Host` is not a
  loopback name or address (a rebinding page).
- A caller with no secret or a wrong one (`401`, the same answer for both, compared in constant time), and a secret under
  24 characters at start-up.
- Bodies over 64 KiB, and any method but `POST`.

No response and no log line holds an access token, a client key or the secret. The service logs the operation name and the
outcome, never a body.

## Run it

```sh
cargo build --release                       # the real service: no fake VTA in it
VTA_KIT_CONNECT_SECRET=$(head -c 32 /dev/urandom | base64) \
  target/release/vta-kit-connect --app-name "Trip planner" --state-dir /var/lib/trip-planner/connect
# listening on 127.0.0.1:7878
```

Flags: `--listen` (default `127.0.0.1:7878`), `--secret-file FILE` (or the environment variable), `--hold-seconds`
(300), `--election-window-seconds` (3600: how much longer a request for a grant to keep may stay pending), `--state-dir` (sealed identities and kept grants; a `seal.key` of mode 0600 is made there on first start; back it up
with the directory or the kept connections are lost).

## Tests

The tests need the build with the `fake-vta` feature, which adds a fake VTA process and turns on the library's `test-support`
hooks. **A build with that feature is never for a real VTA.** Heavy: run them through the queue (`CONTRIBUTING.md`).

```sh
cargo test --features fake-vta                         # contract cases over the API, API cases, safety, units
cargo clippy --features fake-vta --all-targets -- -D warnings
cargo clippy --all-targets -- -D warnings              # the real build too
cargo fmt --check
VTA_KIT_BIN_DIR=$CARGO_TARGET_DIR/debug python3 -m unittest discover -s ../../examples/python-connect/tests
```

- `tests/contract.rs` runs every case of `spec/contract/cases.json` through the API (all but those named in
  `spec/connect-service/contract-map.json`, with the reason).
- `tests/api_cases.rs` runs `spec/connect-service/cases.json`: authentication, error shape, events as a cursor, what a
  restart keeps.
- `tests/refusals.rs`: what a caller reads when the VTA refuses a request for a grant, the first one and a held one.
- `tests/safety.rs`: non-loopback and weak-secret refusals, wrong `Host`, no token in a response, a log or a file.
- `examples/python-connect/tests` runs the same cases and the example through a Python client.

## Dependency on the VTI tree

`Cargo.toml` takes `vta-hcp-client` as a git dependency on the VTI repository at a pinned commit on its `main`
(`docs/VTI-DEPENDENCIES.md`). See `docs/assumptions.md`, step 13.
