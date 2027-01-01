# Lab case 6: the connect service and the Python example

On Linux the build needs the libdbus headers (`libdbus-1-dev pkg-config`).

```sh
(cd modules/connect-service && cargo build --locked)          # the real build: no fake-vta feature
npm ci && npm run build
STARTER=<openvti-starter checkout> VTA_KIT_BIN=<…>/vta-kit-connect lab/python-connect/run.sh
```

For each request it also checks that the number the program showed is the one a wallet computes from the consent request it
received (the thread and the requester), as Tessero Keyring does.

A fresh stack per transport (TSP, then DIDComm with the VTA's TSP service off), the service and the Python programs in
containers that share one network namespace (the service listens on loopback only), and the lab's stand-in wallet. It
checks: request and approve, which transport carried it, confirm, query, restart of the service, revoke, decline,
create (twice with one idempotency key) and revise, a revocation made while the service was down, and a grant to keep
(approve, elect, a restart after which the service renews the token with the client's key, revoke).

To check the wheel instead (`examples/python-connect/build-wheel.sh`), set `VTA_KIT_WHEEL=<wheel>` in place of
`VTA_KIT_BIN`: the service and the client are then the ones `pip install` puts in a Python image with no Rust.

`lab/run.sh` runs it as case 6 when `VTA_KIT_BIN` is set.

To try the service by hand against a lab, with your terminal as the phone, see
`examples/python-connect/README.md`, "Try it with no phone".

The containers default to `ubuntu:24.04` for the service (`SERVICE_IMAGE`; its glibc must be at least the build host's)
and `python:3.11-slim` (`PYTHON_IMAGE`). The result of the last run is in `lab/RESULTS.md`; a container log of the
service per transport is left under `LAB_DIR`.
