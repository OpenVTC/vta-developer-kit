# Python on the connect service

`vta_connect` (standard library only) and `example.py`, for a Python application that reaches a person's VTA through
[the connect service](../../modules/connect-service/README.md). This is support for a language with no native library.

## The number to show the person

While a request is pending the connection has `matchNumber`, four digits. **Show it to the person**: Tessero Keyring asks
for it before they can approve, and gives one try. `example.py` prints it before it waits:

```
Approve the request in your wallet.
If it asks for a number, type: 4821
```

A wrong number ends the request; through a VTI VTA it reads as `declined`. Ask again for a new request and number.

## Without Rust: the wheel

The wheel carries the service binary (`vta-kit-connect`, on `PATH` after install) and the client. It is **not
published**: build it once on a machine with Rust and [uv](https://docs.astral.sh/uv/), then copy it where it is wanted.

```sh
examples/python-connect/build-wheel.sh                 # writes examples/python-connect/dist/*.whl (Linux, glibc 2.28+)
pip install vta_kit_connect-0.0.0-*.whl                # on the target: Python 3.9+, no Rust
VTA_KIT_CONNECT_SECRET=... vta-kit-connect --app-name "Trip planner" --state-dir ./connect-state
VTA_CONNECT_URL=http://127.0.0.1:7878 VTA_CONNECT_SECRET=... python3 example.py connect <vta-did>
```

It is built for the architecture of the machine that builds it. The script has been run for Linux only.

## In containers

The service listens on loopback only. An application in another container shares its network namespace with the
service (`network_mode: "service:<app>"`): [`compose/compose.yaml`](compose/compose.yaml) is the recipe, with the
secret as a file both read and the service's state in a volume. When you change the application, run
`docker compose up -d` without a service name: `up -d app` alone leaves the service in the old network namespace.

## Tests

The tests drive the service built with its `fake-vta` feature, which the wheel never contains: see
[the service's README](../../modules/connect-service/README.md#tests).
