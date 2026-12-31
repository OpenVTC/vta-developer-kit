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

Show it only in the session that started the request (the page or terminal the person is using): never by email, push or
chat, and never one visitor's number to another.

A wrong number ends the request; through a VTI VTA it reads as `declined`. It also counts toward Keyring's lockout, which
stops it approving for a while. Ask again for a new request and number.

## Without Rust: the wheel

The wheel carries the service binary (`vta-kit-connect`, on `PATH` after install) and the client. It is **not
published**: build it once on a machine with Rust, [uv](https://docs.astral.sh/uv/) and, on Linux, the libdbus headers
(`apt-get install libdbus-1-dev pkg-config` on Debian and Ubuntu; the built wheel needs neither), then copy it where it
is wanted.

```sh
examples/python-connect/build-wheel.sh                 # writes examples/python-connect/dist/*.whl (Linux, glibc 2.28+)
pip install vta_kit_connect-0.0.0-*.whl                # on the target: Python 3.9+, no Rust
                                                       # copy example.py there too: the wheel does not hold it
VTA_KIT_CONNECT_SECRET=... vta-kit-connect --app-name "Trip planner" --state-dir ./connect-state
VTA_CONNECT_URL=http://127.0.0.1:7878 VTA_CONNECT_SECRET=... python3 example.py connect <vta-did>
```

It is built for the architecture of the machine that builds it. The script has been run for Linux only.

## In containers

The service listens on loopback only, so an application in another container has to share a network namespace with it.
[`compose/compose.yaml`](compose/compose.yaml) is the recipe: a small `net` container owns the namespace and the
published ports, and both the application and the service join it (`network_mode: "service:net"`), so either can be
restarted or recreated without stranding the other. The secret is a file both read; the service's state and the
application's (the example's `connection.json`) are in volumes. If `net` itself is recreated, run
`docker compose up -d` with no service name.

## Tests

The tests drive the service built with its `fake-vta` feature, which the wheel never contains: see
[the service's README](../../modules/connect-service/README.md#tests).
