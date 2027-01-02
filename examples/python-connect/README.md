# Python on the connect service

For a Python application that asks a person, through their VTA, to share part of what it knows about them (HCP). You
install one wheel and you need **no Rust**: it holds the [connect service](../../modules/connect-service/README.md)
(`vta-kit-connect`, a small program that talks to the VTA) and its Python client, `vta_connect` (standard library only).
Your program talks to the service over loopback. [`example.py`](example.py) is a complete application on it.

This is support for Python until there is a native Python library (see [Current limitations](#current-limitations)).
To sign people in to a Python web site instead, see [`../python-oidc`](../python-oidc/README.md).

## What you need

- **Linux**, x86_64 or arm64, with glibc 2.28 or newer (any current Debian, Ubuntu, Fedora or `python:*-slim` image; not
  Alpine).
- **Python 3.9** or newer, with `venv`.
- **A VTA to ask**, and its DID. The VTA must serve HCP, which is **off unless its operator builds and runs it with HCP**
  (VTI's `hcp` feature), and it needs a mediator: the service speaks TSP or DIDComm to it, never REST. The person needs a
  wallet linked to that VTA (Tessero Keyring) to approve. If you have none of this,
  [try it with no phone](#try-it-with-no-phone) on a local lab.

If the VTA is yours to run, the person's side needs this once (with `pnm`, VTI's command-line tool):

- With one unrestricted admin on the VTA, that admin's wallet is asked to approve. **With two or more, name the one to
  ask**: `pnm hcp management-client set <did>`. With none named, `requestAccess` fails.
- Name the person's HCP context, or the VTA refuses every write with `scope-denied`:
  `pnm hcp context-sources set --context <context-id> --default-category general_preferences`.

## Install

Releases are on the [releases page](https://github.com/OpenVTC/vta-developer-kit/releases), tagged `kit-v…`.
The latest is [kit-v0.1.1](https://github.com/OpenVTC/vta-developer-kit/releases/tag/kit-v0.1.1), a pre-release. To use code that no release
has yet, [build the wheel](#build-the-wheel-yourself) instead.

```sh
mkdir vta-python && cd vta-python          # any folder of your own
V=0.1.1                                    # the release you want
BASE=https://github.com/OpenVTC/vta-developer-kit/releases/download/kit-v$V
WHEEL=vta_kit_connect-$V-py3-none-manylinux_2_28_$(uname -m).whl
curl -fLO $BASE/$WHEEL && curl -fLO $BASE/example.py && curl -fLO $BASE/SHA256SUMS
sha256sum --ignore-missing -c SHA256SUMS   # must say OK for both files
python3 -m venv .venv && . .venv/bin/activate
pip install ./$WHEEL
```

The release files carry a build provenance attestation; with GitHub's `gh` you can check that this repository's workflow
built the wheel: `gh attestation verify $WHEEL --repo OpenVTC/vta-developer-kit`. The `python:*-slim` images have no
`curl`: add it, or download on the host and copy the files in. Nothing is on PyPI: `pip install vta-kit-connect` does not
work.

## Run it

The service and your program share one secret (at least 24 characters). The service keeps the identity it connects with,
and the connections the person let it keep, sealed in its state directory. (Its
log starts with a note that sessions are stored as plaintext: the records in that file are sealed, under `seal.key`
beside it, so whoever can read the directory can open them. Keep it private.)

```sh
export VTA_KIT_CONNECT_SECRET=$(head -c 32 /dev/urandom | base64)    # the service reads this
export VTA_CONNECT_SECRET=$VTA_KIT_CONNECT_SECRET                    # your program reads this
export VTA_CONNECT_URL=http://127.0.0.1:7878
vta-kit-connect --app-name "Trip planner" --state-dir ./connect-state > connect.log 2>&1 &
until grep -q '^listening on' connect.log; do sleep 1; done          # if this does not end, read connect.log

python3 example.py connect <vta-did>       # waits for the person to approve, then shows what arrived
python3 example.py confirm                 # the person said what arrived is theirs: the application may use it
python3 example.py show                    # works again after a restart of the program or of the service
kill %1                                    # stop the service
```

`connect` prints a four-digit number: see [below](#the-number-to-show-the-person). What `show` prints is
`{"entries": […], "displayOnly": …}`. **An empty list is normal** when the VTA holds nothing under the category asked for,
`travel_preferences`: set `VTA_EXAMPLE_CATEGORY` before `connect` to ask for another, for example `general_preferences`,
where Tessero Keyring files a person's notes.

A granted connection survives restarts of the service, as long as its state directory is kept and the grant has not ended:
the person can revoke it, and a temporary one (what `example.py` asks for) expires.

In your own code:

```python
from vta_connect import ConnectClient, ConnectError

client = ConnectClient.from_env()                       # VTA_CONNECT_URL, VTA_CONNECT_SECRET (or _SECRET_FILE)
conn = client.request_access(vta_did, "Trip planner", ["travel_preferences"], ["https://purposes.example/travel-booking"])
# show conn["matchNumber"] to the person, then:
while conn["state"] == "pending":
    conn = client.wait_for_grant(conn["id"], 60)
```

`example.py` also shows what to do with errors that pass and with a connection that has ended. The operations, their
arguments and the error codes are in [`spec/connect-service/api.md`](../../spec/connect-service/api.md).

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

## Try it with no phone

A local VTA and mediator in Docker, from [openvti-starter](https://github.com/bmiller59/openvti-starter), where **your
terminal stands in for the phone**. You need Docker with Compose, Node 22 or newer with npm 10 or newer, `git`, and ports
8788, 8789, 18100 and 18443 free on 127.0.0.1. It downloads prebuilt images; nothing compiles Rust.

In a first terminal:

```sh
git clone https://github.com/OpenVTC/vta-developer-kit
git clone https://github.com/bmiller59/openvti-starter      # side by side with the kit
cd openvti-starter && npm ci && npm run start:hcp
```

It ends by printing **the lab's VTA address** (a `did:webvh:…`) and then waits. (It also starts two demo school sites,
which you can ignore.) Leave it running: each time an application asks for access, a consent request appears here; type
`y` and Enter to approve, `n` to decline, `r` to revoke, `q` to stop the lab.

The lab's names (`vta.hcplab.test`) resolve only inside its Docker network, so run the application in containers on that
network, with the [compose recipe](#in-containers) and one extra file. In a second terminal, after putting a wheel in
`vta-developer-kit/examples/python-connect/dist/` ([download](#install) or [build](#build-the-wheel-yourself) it):

```sh
cd vta-developer-kit/examples/python-connect/compose
mkdir -m 700 secret && head -c 32 /dev/urandom | base64 > secret/connect && chmod 444 secret/connect
export LAB_CA=$(realpath ../../../../openvti-starter/.vta/hcp-lab/ca)
export VTA_EXAMPLE_CATEGORY=general_preferences      # where the lab's made-up profile is
docker compose -f compose.yaml -f lab.yaml up -d --build
docker compose exec app python3 /app/example.py connect <the lab's VTA address>   # then type y in the first terminal
docker compose exec app python3 /app/example.py confirm
docker compose exec app python3 /app/example.py show
```

`connect` shows five made-up lines about "Sam Rivera" with `"displayOnly": true`; after `confirm`, `show` says
`"displayOnly": false`. Type `r` in the first terminal and `show` answers `not connected: revoked`. The stand-in does not
ask for the number. To remove the containers and what they kept: `docker compose down -v` (with `LAB_CA` still set, add
`-f compose.yaml -f lab.yaml`); then `q` in the first terminal.

## In containers

The service listens on loopback only, so an application in another container has to share a network namespace with it.
[`compose/compose.yaml`](compose/compose.yaml) is the recipe: a small `net` container owns the namespace and the
published ports, and both the application and the service join it (`network_mode: "service:net"`), so either can be
restarted or recreated without stranding the other. The secret is a file both read; the service's state and the
application's (the example's `connection.json`) are in volumes. If `net` itself is recreated, run
`docker compose up -d` with no service name.

The image is built from the wheel in `examples/python-connect/dist/`: clone this repository, put the wheel there, then

```sh
cd examples/python-connect/compose
mkdir -m 700 secret && head -c 32 /dev/urandom | base64 > secret/connect && chmod 444 secret/connect
docker compose up -d --build
docker compose exec app python3 /app/example.py connect <vta-did>
```

(`lab.yaml` is only for the local lab above.)

## Build the wheel yourself

Only if the release does not have what you need. It needs Rust (the toolchain in the repository's `rust-toolchain.toml`, through
`rustup`), [uv](https://docs.astral.sh/uv/) and the libdbus headers (`apt-get install libdbus-1-dev pkg-config` on Debian
and Ubuntu; the built wheel needs neither). It compiles the VTI crates: expect several minutes and several GB of disk. It
runs one compiler per core and some crates take several GB of memory each: on a machine with 32 GB or less, set
`CARGO_BUILD_JOBS=2`.

```sh
git clone https://github.com/OpenVTC/vta-developer-kit && cd vta-developer-kit
examples/python-connect/build-wheel.sh                 # writes examples/python-connect/dist/*.whl
```

The wheel is for the architecture of the machine that builds it. Copy it and `examples/python-connect/example.py` to where
they run, and `pip install` the wheel there in a `venv`.

## Current limitations

- **Linux only.** Wheels are built for x86_64 and arm64 with glibc 2.28 or newer. macOS is not built or tested; the
  service does not build on Windows; musl (Alpine) is not supported.
- **Only the connect service's HCP operations** ([the list](../../spec/connect-service/api.md#operations)): ask for
  access, read, write, revise and withdraw entries, report sharing, and give access back. You cannot send other Trust
  Tasks from Python with this. **A full native Python Trust Tasks library with DIDComm and TSP bindings is planned by the
  VTI team** (said on [OpenVTC/verifiable-trust-infrastructure#3390](https://github.com/OpenVTC/verifiable-trust-infrastructure/pull/3390));
  there is no date yet. This service is what to use until then.
- **The VTA must have HCP enabled**, which is off by default, and must be reachable through a mediator.
- **With two or more unrestricted admins** on the VTA, the Management Client (who is asked to approve) must be named,
  today with `pnm` (or in the VTA's configuration). After linking Keyring, name the identifier in Keyring's access-list
  entry once it has connected, not the owner code it showed first; until then requests fail with `subject-unavailable`.
- **No connecting by QR code.** Your program must already have the person's VTA DID, for example typed in.
- **A rate-limited request carries no retry time** (`retry_after` is `None`); wait and try again.
- A wrong match number reads as `declined`, the same as a "no".
- **Keeping a connection** (`request_access_persistent`) needs a wallet with a screen for that choice. Tessero Keyring has
  none yet: its approval becomes a temporary connection, after about 10 minutes of `pending`.
- A request still pending when the service stops is lost: ask again.
- **Your program trusts the service**: it cannot check the VTA's signatures itself. Anything that can read the state
  directory, or reach the port with the secret, can act as your application. One secret covers every connection; keep one
  visitor's connection id from another in your application.
- **Pre-release, and little has been run for real.** Against a real VTA and mediator, with a scripted wallet: connect,
  read, write, restart, revoke, decline. Never with a real phone camera; some paths only against a fake VTA
  ([`docs/KNOWN-LIMITS.md`](../../docs/KNOWN-LIMITS.md), "Python").

## Tests

For people changing the kit (needs Rust). The tests drive the service built with its `fake-vta` feature, which the wheel
never contains: see [the service's README](../../modules/connect-service/README.md#tests). `smoke_wheel.py` checks an
installed wheel with no VTA, as the release workflow does.
