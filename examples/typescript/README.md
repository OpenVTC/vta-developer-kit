# TypeScript and JavaScript

For a Node application that asks a person, through their VTA, to share part of what it knows about them (HCP), or that
signs people in. You install ready-made packages; you do not build the kit, and you need **no Rust**.

| You want | Use | Example |
|---|---|---|
| To read what a person shares (HCP) | `@vta-developer-kit/hcp` | [`try.mjs`](try.mjs) (no VTA), [`hcp.mjs`](hcp.mjs) |
| "Sign in with your VTA" by OpenID Connect | any OIDC library, no kit package | [`oidc.mjs`](oidc.mjs) |
| Wallet sign-in served by your own Node service | `@vta-developer-kit/signin` | [`signin.mjs`](signin.mjs) (wiring only) |

Read [Current limitations](#current-limitations) first.

## What you need

- **Node 22 or newer** with npm. Server side: the libraries use `node:crypto` and do not run in a browser.
- For HCP with a real VTA: its DID. The VTA must serve HCP, which is **off unless its operator builds and runs it with
  HCP** (VTI's `hcp` feature), and it needs a mediator. The person needs a wallet linked to that VTA (Tessero Keyring).
  If you have none of this, [try it with a local lab](#against-a-local-lab-with-no-phone).
- If the VTA is yours to run: with **two or more** unrestricted admins, name who is asked to approve
  (`pnm hcp management-client set <did>`), or requests fail; and name the person's HCP context, or writes are refused
  (`pnm hcp context-sources set --context <id> --default-category general_preferences`).

## Install

The packages are **not on npm** (`npm install @vta-developer-kit/hcp` does not work). Each release on the
[releases page](https://github.com/OpenVTC/vta-developer-kit/releases), tagged `kit-v…`, carries them as tarballs.
The latest is [kit-v0.1.1](https://github.com/OpenVTC/vta-developer-kit/releases/tag/kit-v0.1.1), a pre-release. To use code that no release
has yet, [build the tarballs](#build-the-tarballs-yourself) instead.

```sh
mkdir my-app && cd my-app && npm init -y && npm pkg set type=module
V=0.1.1                                    # the release you want
BASE=https://github.com/OpenVTC/vta-developer-kit/releases/download/kit-v$V
npm install $BASE/vta-developer-kit-interface-$V.tgz $BASE/vta-developer-kit-hcp-$V.tgz \
  $BASE/vta-developer-kit-signin-$V.tgz @openvtc/vti-didcomm-js@0.19.1 openid-client@6.9.1
for f in try.mjs hcp.mjs signin.mjs oidc.mjs; do curl -fLO $BASE/$f; done
```

Leave out what you do not use: `signin` for HCP only, `openid-client` without OIDC. The hcp package takes the interface
package from the same release by itself; name the interface too when your code imports it (types, `HcpError`).
`package-lock.json` records each tarball's checksum. `SHA256SUMS` and a build provenance attestation are on the release
(`gh attestation verify <file> --repo OpenVTC/vta-developer-kit`).

## HCP

With no VTA at all, the fake one shows the flow and the calls:

```sh
node try.mjs
```

```
asked: pending, the person would see the number ….
arrived (display only until confirmed): [ 'Prefers aisle seats and early-morning flights.', 'Avoids overnight layovers.' ]
after the person revokes: invalid-token
after the person revokes: revoked
```

With a real VTA:

```sh
node hcp.mjs <vta-did>     # shows a four-digit number, waits for the person to approve, prints what arrived
node hcp.mjs               # later: reads again under the connection kept in ./hcp-state, until revoked or expired
```

- **Show the number** (`connection.matchNumber`) only to the person who started the request: some wallets ask for it
  before approving, and a wrong one ends the request.
- What arrives is **display only** until the person confirms it and you call `client.confirm(id)`.
- `HCP_CATEGORY` chooses what to ask for. An empty list is normal when the VTA holds nothing under it; Tessero Keyring
  files a person's notes under `general_preferences`.
- `hcp-state/` holds your application's key and the sealed grants. Keep it private and keep it.
- `waitForGrant` can fail with errors that pass (`subject-unavailable`, `rate-limited`, `unreachable`): wait and call
  again. The operations and error codes are in [`spec/interface.md`](../../spec/interface.md) and
  [`spec/errors.md`](../../spec/errors.md).

### Against a local lab, with no phone

A local VTA and mediator in Docker, from [openvti-starter](https://github.com/bmiller59/openvti-starter), where **your
terminal stands in for the phone**. You need Linux, Docker with Compose, Node 22 or newer with npm 10 or newer, `git`,
and ports 8788, 8789, 18100 and 18443 free on 127.0.0.1.

In a first terminal, from an empty folder:

```sh
git clone https://github.com/OpenVTC/vta-developer-kit
git clone https://github.com/bmiller59/openvti-starter
cd openvti-starter && npm ci && npm run start:hcp
```

It ends by printing **the lab's VTA address** and then waits. (It also starts two demo school sites; ignore them.) Each
time an application asks for access, a consent request appears there: `y` and Enter approves, `n` declines, `r` revokes,
`q` stops the lab.

The lab's names resolve only inside its Docker network, so run your application in a container on it. In a second
terminal, in your `my-app` folder (install first):

```sh
export LAB_CA=<the folder above>/openvti-starter/.vta/hcp-lab/ca
docker run --rm -it --network hcplab_lab -v "$PWD:/app" -w /app -v "$LAB_CA:/lab-ca:ro" \
  -e NODE_EXTRA_CA_CERTS=/lab-ca/root.crt -e HCP_ALLOW_PRIVATE=1 -e HCP_CATEGORY=general_preferences \
  --user "$(id -u):$(id -g)" node:22-bookworm-slim node hcp.mjs <the lab's VTA address>
```

Type `y` in the first terminal. It prints five made-up lines about "Sam Rivera". Run it again without the address to
read under the kept connection; type `r` in the first terminal and run it once more to see it end.

## Sign in with OpenID Connect

`oidc.mjs` is an ordinary relying party. It needs a running **VTI OIDC provider** (`vti-oidc-provider`) that someone
operates, with your application registered as a client and the person on its allow list
([operator guide](https://github.com/OpenVTC/verifiable-trust-infrastructure/blob/main/vti-oidc-provider/README.md#operator-guide),
sections 2 and 3), and a public `https://` address for your site (a reverse proxy to `127.0.0.1:8000`).

```sh
OIDC_ISSUER=https://signin.example.org OIDC_CLIENT_ID=app-1 OIDC_CLIENT_SECRET=… \
OIDC_REDIRECT_URI=https://app.example.org/callback node oidc.mjs
```

Open your site, press **Sign in with your VTA** and approve on your phone.

**With no provider or phone:** the kit's lab runs `oidc.mjs` against a real provider and VTA in Docker, with a scripted
wallet and a headless Chrome, and takes screenshots. It needs Linux, Docker with Compose, Node 22 or newer with npm, `git`,
Chrome or Chromium (`CHROME=<path>` if it is not found), ports 8100, 8200, 18443 and 19443 free, and a clone of the kit and
of [openvti-starter](https://github.com/bmiller59/openvti-starter):

```sh
STARTER=$PWD/openvti-starter EXAMPLE=typescript vta-developer-kit/lab/python-oidc/run.sh
```

It ends with a count of passed checks and the folder of screenshots. (openvti-starter's own `npm run start:oidc` shows
the same sign-in with its demo site, not this program.)

- **The provider never signs RS256.** A library that accepts only RS256 cannot use it. `OIDC_ID_TOKEN_ALG` must match the
  client's registration (ES256 by default).
- **It has no end-session endpoint.** Logging out ends your application's session only; the provider's own stays for an
  hour, so the next person at that browser can sign in again with one click. Removing a person at the provider does not
  end a session your application already made.
- Identify a person by (`iss`, `sub`), never by email. `sub` differs between applications.

## Wallet sign-in in your own service

`@vta-developer-kit/signin` serves the sign-in page and checks what the wallet signs, with no provider and no Rust
process. It is the kit's own flow (`auth/oob`), **not** OpenID Connect.

```sh
node signin.mjs            # http://127.0.0.1:8080/signin shows the page and its code
```

No wallet can complete a sign-in against that: a wallet must resolve your service's DID, so a real service needs a
`did:webvh` published over HTTPS (`didDocument(...)` gives the document), its signing key kept, `publicUrl` set to its
address and stores that survive a restart. `@vta-developer-kit/signin/testing` has a simulated browser and wallet for
your tests.

## Build the tarballs yourself

Only if the release does not have what you need. Needs Node 22 or newer with npm and `git`; no Rust.

```sh
git clone https://github.com/OpenVTC/vta-developer-kit && cd vta-developer-kit
npm ci && npm run build
node scripts/release.mjs local kit-packages
```

Then, in your application, install them from that folder (they refer to each other by its path, so keep it where it is):

```sh
K=<the clone>/kit-packages
npm install $K/*.tgz @openvtc/vti-didcomm-js@0.19.1 openid-client@6.9.1
cp <the clone>/examples/typescript/*.mjs .
```

## Current limitations

- **Pre-release**, not on npm, and interfaces may change between releases.
- **Node only, server side.** No browser build of the HCP client, nothing for React Native.
- **A real VTA is reached over DIDComm only**, through its mediator. (The library's TSP leg runs against its fake VTA
  only; this is separate from the VTA's own TSP support.)
- **The VTA must have HCP enabled**, which is off by default.
- **With two or more unrestricted admins**, the Management Client (who is asked to approve) must be named, today with
  `pnm` or in the VTA's configuration. After linking Keyring, name the identifier in Keyring's access-list entry once it
  has connected, not the owner code it showed first.
- **Keeping a connection** (`requestAccessPersistent`) needs a wallet with a screen for that choice; Tessero Keyring has
  none yet.
- **Connecting by QR code** is in the library (`connect`, one-scan) but has no example here and was never run with a real
  phone.
- **OIDC:** never RS256, no end-session endpoint, and the provider is a separate, pre-release service you or someone else
  must operate.
- **Little has been run for real**: a local VTA and mediator with a scripted wallet. Details:
  [`docs/KNOWN-LIMITS.md`](../../docs/KNOWN-LIMITS.md).
