# Lab findings (2026-12-20)

No bug in the kit's packages was found by the cases that ran (first round: 9 pass, 0 fail; second round, see RESULTS.md), so nothing was fixed in
`packages/`. VTI `hcp-14` and `hcp-int` were not modified. Findings below are about the stack, the starter and gaps in what
the library provides. F-L8 is a real kit gap found by the second round (the scan cases).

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

**F-L5. Library gaps that blocked the scan cases: closed in the lab driver, not in the package.** The library has no
mediator inbox for the site's `did:peer` and no TSP carrier over a mediator. `lab/node/site.mjs` now provides both, on
`@openvtc/vti-didcomm-js` `MediatorSession` (it already has `onTspFrame` and `sendBinary`) and `@openvtc/vti-tsp-js`
(`packRouted`, `packInvite`, `packAccept`): `SiteSession` logs in to the mediator as the did:peer (`<did>#key-1`), gives an
`AnswerInbox` (connect scan) and an `OfferInbox` (one scan), a `DidcommLink`, and a `TspCarrier` that routes frames through
the mediator and accepts the VTA's relationship invite. With them 2a, 2c-didcomm, 2c-tsp and Q1 to Q3 ran and passed
(RESULTS.md). Proposed next step: move `SiteSession` into `packages/hcp` behind the `AnswerInbox`/`OfferInbox`/`TspCarrier`
interfaces once F-L8 is decided. It was not moved here: it is about 150 lines and ties the package to `vti-tsp-js` directly.

**F-L8. A DIDComm reply from the site cannot carry the request's thread (kit gap, real).** For leg B the VTA sends the
fetch over DIDComm and waits for a reply on that DIDComm thread (`thid`, the message id, not the Trust Task `threadId`);
the VTA's log: "a site's grant request was not fetched ... request timed out after 30s (thid ...)". The kit's
`DidcommWire.send(document)` calls `DidcommLink.sendAndWait(type, body)`, which has no way to set `thid`, so a host that
implements the link as the library's client does (a fresh message id, waiting for a reply) never answers the VTA. The lab's
link maps the Trust Task thread to the inbound DIDComm `thid` and sends replies (`...#response` documents) on it without waiting;
with that, the DIDComm pass of 10b passes. Proposed fix (test-first, in `packages/hcp`): add `DidcommLink.reply(type, body, inReplyTo)`;
`DidcommWire.onInbound` and `send` of a `#response` document use it with the inbound message's thid; a contract case in
`test/openOffer.test.ts` whose loopback VTA waits on the DIDComm thread. Not done here: it changes a package interface.
The TSP leg has no such need (the reply is a frame addressed to the VTA).

**F-L9. The connect scan in this run used Keyring's unsigned legacy answer** (`keyring/hcp/vta-answer/1.0`, accepted by
default). The signed `hcp/grants/vta-answer/0.1` is not in the 0.100.0 image and was not exercised.

**F-L6. Rootless Docker cannot publish port 443** (`ip_unprivileged_port_start` is 1024), and a did:webvh host may carry
no port. The driver therefore remaps `*.hcplab.test:443` to `127.0.0.1:18443` in a preload (`lab/node/hook.mjs`, a
`tls.connect` wrapper that keeps the SNI and certificate name). A Rust process cannot be given that, so the connect service
(case 6) needs to run inside the lab network or on a host with the sysctl set.

**F-L7. No clock hook for persistent renewal.** The VTA image has no clock override; `[hcp]` has `renewal_horizon_days`
(whole days) and `election_window_secs` only. The 24-hour token life cannot be waited out or shortened, so renewal is not
run (case 5b).
