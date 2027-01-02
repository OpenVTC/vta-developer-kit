# Known limits and supported versions

Read this before you try the kit. It lists what does not work yet, what was verified and on which versions, and what was never
run. Each item names where the evidence is. The kit is pre-release.

## Supported (lab-verified) versions

The kit was exercised against a real VTA, VTC and mediator in `lab/` (docker, no phone) at:

| Component | Version |
|---|---|
| VTA (`vta-service`) | 0.111.0 |
| VTC (`vtc-service`) | 0.58.0 |
| Mediator | v0.71.1 (affinidi-messaging-mediator tag) |
| VTI source | `main` at `62fbf618` |

The Rust crates in this repository (`crates/vta-kit-signin`, `modules/connect-service`) build on VTI `main` at the commit
pinned in their `Cargo.toml` files (`docs/VTI-DEPENDENCIES.md`). That is a newer commit than the one the lab ran
on (116 commits later), and the kit has not been run against a live VTA built from it. Treat the lab versions above as the
tested combination for a real stack.

At level 1 and level 2 key assurance the lab passed 15 cases, failed 0 and did not run 5 on the versions above (same result
as the first level-2 run on mediator 0.57.0).

## Mediator version

- The openvti-starter pins mediator 0.57.0. After a VTA's own DID is raised to level 2, that mediator answers the VTA with
  HTTP 403 for about 5 minutes (it still holds the old DID document), then recovers by itself. During that time `pnm` waits
  (bounded, 450 s) for the VTA's reply.
- Mediator v0.71.1 does not show this: it re-resolves the DID when it sees an unknown sender key. If you can, run v0.71.1.

## Sign-in with the wallet (`packages/signin`)

- **An identity at key level 2 or 3 needs wallet 0.3.0 or later.** Wallet 0.2.0 knows only the older of the two sign-in exchanges
  (`docs/assumptions.md`, S9-1a), in which such an identity has no key that may sign.
- **A resolver you pass to `RealCrypto` must return the DID document whole**, with `keyRoles` and `keyAssurance`. Without them
  the host cannot tell that an identity separates its keys by role.

## Sign-in (OIDC provider in VTI, `vti-oidc-provider`)

- **No logout endpoint.** The provider has no `end_session_endpoint`. RP-initiated logout (OIDC RP-Initiated Logout 1.0) is a
  follow-up. Back-channel logout is configurable on a client, but we have not exercised it. (The kit's own sign-in door has its own `POST /signin/logout`; that ends the
  kit's session, not a provider session.)
- **Two tabs clash on the confirmation page.** If you start a sign-in in two tabs of one browser and approve both, the
  first approval can show a message that blames the wallet, and the other tab shows "not started in this browser, or it was
  already completed" with no link back. The second message is not true for that tab. Seen in a real browser (Chrome); not
  fixed.
- **The "expired" page cannot be reached.** The authorisation cookie lives as long as the request (300 s), so the browser
  drops the cookie first and you see "not started in this browser" instead of "expired". The unit test passes only because it
  sends the cookie by hand. The server still checks the request's own expiry, so this is a wrong message, not a security gap.
- **Level 2 is compatibility, not post-quantum signing.** ID tokens are signed ES256 (default) or EdDSA. There are no
  ML-DSA tokens. ML-DSA-44 proof-set verification belongs in VTI's `vtc-client` (OpenVTC/verifiable-trust-infrastructure#3488, in review), not in this kit.

## VTC admission over HTTPS

Do not use VTC admission over HTTPS for a real community until
[OpenVTC/verifiable-trust-infrastructure#3488](https://github.com/OpenVTC/verifiable-trust-infrastructure/pull/3488) lands.
Until then the client does not check the proof on an HTTPS reply from the community.

## Choosing a key from a level-2 document

A level-2 VTA document has two ed25519 keys: an attestation key (`assertionMethod` only) and an operational key
(`authentication`). Code that picks "the first ed25519 key" gets the attestation key and will reject the VTA's TSP frames.
The lab's stand-in site did exactly that (it was the cause of what the lab notes call F-L2-8, a TSP timeout after the raise
to level 2, now fixed in the lab). If you write your own client, choose the key by verification relationship:
`authentication` for signing and checking, `keyAgreement` for key agreement.

## Never run

- A real phone (camera, the owner check, the election screen). The wallet side was a stand-in.
- Lab cases 2c-v02 (`fetch-request` 0.2), 2b (known-VTA scan), 5b (token renewal at the horizon) and 7 (Rust end to end)
  against the lab stack.

## The match number

- A pending connection carries `matchNumber` and the application must show it; Tessero Keyring asks for it.
  Run on 2026-12-31 (UTC) with Keyring (build 589822828) on an Android emulator, against a lab VTA and a lab DIDComm
  mediator: the printed number approves the request and a wrong one refuses it. Approvals used the device PIN, not a
  fingerprint.
- When linking Keyring to a VTA with HCP, set the Management Client to the identifier in Keyring's access-list entry
  after it connects, not the owner code it showed first: Keyring changes identifier on connect, and until the setting
  follows, `requestAccess` fails with `subject-unavailable`.
- A wrong number typed in the wallet ends the request and reads as `declined`, not `denied`: a VTI VTA does not send why
  it refused.
- Grants to keep (`requestAccessPersistent`): Keyring's memory-access screen can approve one (the VTA sends it as
  `temporary`, with `persistenceOffered` and `electBy`) but has no way to elect to keep it, so it becomes a temporary
  grant once `electBy` passes (10 minutes after the request by default). Run with Keyring on the emulator, as above.

## Python

- There is no native Python HCP client. Python uses the connect service (`modules/connect-service`), where proof stops at
  the service.
- Run against a real VTA and mediator (lab case 6, 2026-12-30, a stand-in wallet, TSP and DIDComm): request, approve,
  confirm, query, a restart of the service, revoke (also while the service was down), decline, create with a repeated
  idempotency key, and revise. **Not** run against a real VTA: withdraw, sharing reports, events, relinquish on its own,
  a grant's expiry and a rate-limited refusal. That run used a debug build of the service.
- The wheel (`examples/python-connect/build-wheel.sh`; released by `.github/workflows/release.yml`, never to PyPI)
  is for Linux x86_64 and arm64. x86_64: lab case 6 passed from an installed wheel (a release build) on 2026-12-30, over
  TSP and DIDComm, at VTI pin `ffca43e06` (last at commit `1dc23bf`; `lab/RESULTS.md` has the binaries' sha256). arm64:
  cross-built on an x86_64 machine, installed and started under emulation only; never run against a VTA, and not on arm64
  hardware. Not built or run: macOS, Windows. The release workflow has not yet run on GitHub.
- Grants to keep (`requestAccessPersistent`): lab case 6 runs the election, a restart that renews the token with the
  client's key, and a revocation, against a real VTA. **Not** run against a real VTA: the renewal of a token at its
  24-hour end, a refused renewal, and a kept grant with an end of its own (fake VTA only). An approval left unelected
  until `electBy`, which the VTA issues temporary, was run with Keyring on the emulator.
- Run against a fake VTA only: the Python client's contract cases.
- What a Python application cannot do today is listed in `examples/python-connect/README.md`, "Current limitations".
- Sign-in from Python is `examples/python-oidc`, through `vti-oidc-provider` (`lab/python-oidc`). The provider signs
  ES256 or EdDSA and never RS256, so a library that accepts only RS256 cannot use it. It has no end-session endpoint, and
  removing a person at the provider does not end a session an app already holds.

Full lists: `lab/RESULTS.md`, `docs/assumptions.md` ("Not run" in each section).
