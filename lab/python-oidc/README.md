# The Python sign-in example against a real provider

`run.sh` starts a VTA and `vti-oidc-provider` from an openvti-starter checkout (its pinned images), a TLS front with its
own CA, and `examples/python-oidc` twice (a client registered for ES256 and one for EdDSA), then drives a headless
Chrome or Chromium through sign-in and the refusals. It tears everything down at the end.

```sh
STARTER=<openvti-starter checkout> lab/python-oidc/run.sh
```

`EXAMPLE=typescript` runs the same checks against [`examples/typescript/oidc.mjs`](../../examples/typescript/oidc.mjs),
in a Node container with `openid-client` and no kit package.

It needs docker, Node 22 or newer, npm, git, a Chrome or Chromium (`CHROME=`), network access for `pip` and `npm`, and
the ports 8100, 8200, 18443 and 19443 free. Screenshots and logs go to `LAB_DIR` (default `/tmp/kit-pyoidc-<date>`).

**Stand-ins:** the wallet is the starter's scripted one (no phone, no camera: it reads the request id and number from the
page); DNS is a browser and docker-network mapping; TLS is Caddy's own CA, which the Python site trusts and the throwaway
browser does not check.

## Result, 2026-12-30

VTA 0.111.0 (34414d8f), provider e9d91767, Chrome 157: **14 of 14 pass.** For each of ES256 and EdDSA: sign in and
confirm; log out and sign in again without the wallet; "Not me"; declined in the wallet; a DID not on the allow list;
a person removed from the allow list (their provider session is not offered "Continue", and a new browser is refused).
Also: a forged callback is refused, and the pages at 390 px were looked at.

Browser errors seen: on the site's own pages only the `403` of each refusal. The **provider's** sign-in page logs a
`422` for each long poll while it waits and one `404` on first load; both are the provider's, not the example's.

Not covered: a real phone and wallet, the QR scan, a public DNS name and certificate, Safari and Firefox, expiry of the
code, the site's one-hour session running out.
