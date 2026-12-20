# Lab findings (2026-12-20)

No bug in the kit's packages was found by the cases that ran (9 pass, 0 fail on a fresh stack), so nothing was fixed in
`packages/`. VTI `hcp-14` and `hcp-int` were not modified. Findings below are about the stack, the starter and gaps in what
the library provides.

**F-L1. The mediator refuses a did:webvh whose host resolves to a private address.** Mediator 0.57.0 (`f00e34d5`) answered
the VTA's DIDComm authentication with 403: "did:webvh resolution refused by host policy: BlockedHost: vta.hcplab.test
resolves to a non-public address (HostPolicy::PublicOnly)". `VTA_ALLOW_PRIVATE_ENDPOINTS=1` set on the mediator did not
change it (it reaches the did:web resolver only; the VTA's own log shows the AllowPrivate warning for did:webs). Workaround
in `lab/stack/docker-compose.yml`: the lab network uses an isolated routable-looking subnet (11.77.0.0/24) inside the Docker
bridge, so the traffic never leaves the host. Proposed upstream fix (mediator repo): honour the same variable for did:webvh,
or add a config key for the host policy.

**F-L2. How the starter's local mode names hosts, and the switch.** Local mode (`MODE=local`) is REST only: the VTA's
`public_url` is `http://localhost:8100`, `[messaging] kind = "skip"`, `didcomm = false`, `tsp = false`, no mediator
(`vta-entrypoint.sh`). So the kit cannot use it: the kit's client speaks DIDComm or TSP through a mediator, and its host
rules (VTI-LNK-060, `packages/hcp/src/hostRules.ts`) refuse `localhost`, IPs, ports and one-label names. The starter's
other route is tunnel mode, which needs public Cloudflare quick tunnels (not local; not used). The lab keeps the starter's
images and entrypoint scripts and does what tunnel mode does with names of its own: `PUBLIC_HOST=vta.hcplab.test` and
`MEDIATOR_DID` (read from the mediator's `mediator.toml`) with a Caddy front giving both names TLS from its own CA. `.test`
passes the kit's rules (only `localhost`, `local`, `home.arpa` are special-cased). There is no `HCP_SITE_ALLOW_INSECURE`
in the kit's packages (that variable is the school sites' switch in openvti-starter's `examples/hcp-schools`). The
kit's equivalent is the `netPolicy` option of `didcommConnector` (`{ allowInsecure, allowPrivate, allowHosts }`, from
`@openvtc/vti-didcomm-js`); the lab passes `{ allowPrivate: true }`. Not tested: whether the run works without it.

**F-L3. The starter's VTA entrypoint is older than the 0.100.0 image.** `vta setup --from` refuses a plaintext seed with
"hardened.enabled = true needs a secret-store backend ...; for local development only set
`VTA_HARDENED_ALLOW_INSECURE_SEED_BACKEND=1`". The lab sets it in its own compose file; the starter was not edited. Also:
the starter checkout's `pins.json` names VTA 0.97.0 (`6d37d169`) while `/srv/dev/CLAUDE.md` and the local images say
0.100.0 (`0faeda7d`); the lab uses `vta:0.100.0-0faeda7d` and `mediator:0.57.0-f00e34d5`, both already local.

**F-L4. The pinned VTA image predates part of what the kit sends.** The 0.100.0 binary serves
`hcp/grants/fetch-request/0.1` only; `fetch-request/0.2` came with VTI #3261 (after `0faeda7d`). The kit's `OpenOffer`
accepts both, but plan steps 10c/10d (Keyring sending 0.2) cannot be shown on this image. Every task the number, entry,
restart, revoke and persistent cases use (`grants/request` 0.3, `entries/create` 0.2, `elect`, `revoke`, `read-own`) is
served and worked. Advancing the pin is the starter's job (docs/PINS.md); not done.

**F-L5. Library gaps that block the scan cases (not bugs).** The real client has no mediator inbox for the site's
`did:peer` and no TSP carrier over a mediator (`docs/assumptions.md` S4-3, A10d-4; `connector.ts` header). The three open
live questions (TSP sign-in from a did:peer; the VTA's relationship invite to a did:peer; the VTA resolving did:peer:2)
all need those. Proposed next piece: an `AnswerInbox` on `@openvtc/vti-didcomm-js`'s `MediatorSession` that accepts the
authcrypt frames the VTA sends, plus a `TspCarrier` on the mediator's TSP endpoint, written first in this lab driver, then
moved into the package once shown against the real mediator.

**F-L6. Rootless Docker cannot publish port 443** (`ip_unprivileged_port_start` is 1024), and a did:webvh host may carry
no port. The driver therefore remaps `*.hcplab.test:443` to `127.0.0.1:18443` in a preload (`lab/node/hook.mjs`, a
`tls.connect` wrapper that keeps the SNI and certificate name). A Rust process cannot be given that, so the connect service
(case 6) needs to run inside the lab network or on a host with the sysctl set.

**F-L7. No clock hook for persistent renewal.** The VTA image has no clock override; `[hcp]` has `renewal_horizon_days`
(whole days) and `election_window_secs` only. The 24-hour token life cannot be waited out or shortened, so renewal is not
run (case 5b).
