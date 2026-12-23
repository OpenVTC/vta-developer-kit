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
pinned in their `Cargo.toml` files (`docs/VTI-DEPENDENCIES.md`). That is a different, older commit than the one the lab ran
on. Treat the lab versions above as the tested combination for a real stack.

At level 1 and level 2 key assurance the lab passed 15 cases, failed 0 and did not run 5 on the versions above (same result
as the first level-2 run on mediator 0.57.0). The one exception is the F-L2-8 item below.

## Mediator version

- The openvti-starter pins mediator 0.57.0. After a VTA's own DID is raised to level 2, that mediator answers the VTA with
  HTTP 403 for about 5 minutes (it still holds the old DID document), then recovers by itself. During that time `pnm` waits
  (bounded, 450 s) for the VTA's reply.
- Mediator v0.71.1 does not show this: it re-resolves the DID when it sees an unknown sender key. If you can, run v0.71.1.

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

## F-L2-8: TSP timeout after the VTA's own DID is raised to level 2

In the lab, after the VTA's own DID is raised to level 2 (with or without `posture hybrid`), the kit's TSP leg to a did:peer
site times out ("mediator-transport: timeout waiting for response"), so the cases 2c-tsp and Q1 to Q3 fail. DIDComm, REST
and `pnm` over TSP and DIDComm, and VTA to VTC over TSP, all work after the raise. The cause was not found. It may be in the
kit or in the VTA. Do not raise the VTA's own DID to level 2 on a stack where the kit's TSP connect matters until this is understood.

## Never run

- A real phone (camera, the owner check, the election screen). The wallet side was a stand-in.
- Lab cases 2c-v02 (`fetch-request` 0.2), 2b (known-VTA scan), 5b (token renewal at the horizon), 6 (connect service and
  Python against a real VTA) and 7 (Rust end to end).
- The connect service and the Python example against a real VTA (they ran against a fake VTA only).
- CI on GitHub for this repository.

Full lists: `lab/RESULTS.md`, `docs/assumptions.md` ("Not run" in each section).
