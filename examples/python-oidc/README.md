# Sign in from a Python site with a VTA

A Python web site signs people in through the VTI OIDC provider (`vti-oidc-provider`, in
verifiable-trust-infrastructure). To the site it is ordinary OpenID Connect: authorization code with PKCE (`S256`),
on [Flask](https://flask.palletsprojects.com/) and [Authlib](https://docs.authlib.org/). The person approves on their
phone, at the provider; the site receives an ID token. There is no wallet or DID code here.

This is sign-in only. To read what a person has shared (HCP), see [`../python-connect`](../python-connect/README.md).
Neither needs Rust.

## What you need

- Python 3.11 or newer with `venv` (Authlib 1.10 needs it; on an older Python, `pip install` fails with "No matching
  distribution found for Authlib").
- **A provider**: a running `vti-oidc-provider` with a public `https://` address, which you or your organisation operates.
  Its [operator guide](https://github.com/OpenVTC/verifiable-trust-infrastructure/blob/main/vti-oidc-provider/README.md#operator-guide)
  says how to set one up beside a VTA. With none, [try it locally](#try-it-with-no-phone) first.
- A public `https://` address for your own site: the provider redirects the browser back to it, and the session cookie is
  sent over `https` only.

## Set up

At the provider, add a client to `provider.toml` (operator guide, section 3):

```toml
[[clients]]
client_id = "app-1"
client_secret_sha256 = "…"                       # vti-oidc-provider clients new-secret --client-id app-1
redirect_uris = ["https://app.example.org/callback"]
id_token_signed_response_alg = "ES256"           # or "EdDSA" / "Ed25519"; match OIDC_ID_TOKEN_ALG
# groups = true                                  # send the allow list's groups, which the site then shows
```

and put the person's DID on its allow list (section 2). Restart the provider. Then run the site behind a TLS front (a
reverse proxy that serves your site's `https://` address and forwards to `127.0.0.1:8000`):

```sh
git clone https://github.com/OpenVTC/vta-developer-kit && cd vta-developer-kit/examples/python-oidc
python3 -m venv .venv && . .venv/bin/activate
pip install -r requirements.txt
OIDC_ISSUER=https://signin.example.org OIDC_CLIENT_ID=app-1 OIDC_CLIENT_SECRET=… \
OIDC_REDIRECT_URI=https://app.example.org/callback SESSION_SECRET="$(openssl rand -base64 32)" \
python3 app.py                                   # 127.0.0.1:8000
```

| Variable | Meaning |
|---|---|
| `OIDC_ISSUER` | The provider's `public_url` |
| `OIDC_CLIENT_ID`, `OIDC_CLIENT_SECRET` | The client above |
| `OIDC_REDIRECT_URI` | One of the client's `redirect_uris` |
| `SESSION_SECRET` | At least 32 characters; signs the session cookie |
| `OIDC_ID_TOKEN_ALG` | `ES256` (default), `EdDSA` or `Ed25519` |
| `OIDC_PROMPT` | `login` asks for the phone every time (shared computers) |
| `LISTEN_HOST`, `LISTEN_PORT` | Default `127.0.0.1:8000` |
| `REQUESTS_CA_BUNDLE` | The CA of a provider with a private certificate |

Open your site's `https://` address, press **Sign in with your VTA**, approve on your phone, and the page shows your
identifier in this app. If the button answers "Sign-in did not complete", the log says why (`sign-in refused: …`): check
that `OIDC_ISSUER` is reachable from the site.

`app.py` runs Flask's own server, which is for trying the example. In production call `create_app(…)` from a WSGI server.

## What to know before using it

- **RS256 is never signed.** A library or product that accepts only RS256 cannot use this provider; put an identity
  provider that signs RS256 between them.
- **Identify a person by (`iss`, `sub`)**, never by email. `sub` differs between sites.
- **The provider has no end-session endpoint.** "Log out" ends this site's session only. The provider's own session stays
  (one hour by default), so the next person at the same browser can sign in again with one click.
- **Removing a person at the provider does not end a session this site already made.** The site's session here lasts one
  hour. The provider can also send a back-channel logout token, which this example does not receive.

## Current limitations

- **Sign-in only.** It does not read or write anything the person holds.
- **Only the VTI OIDC provider was run.** It is not part of the VTA: someone has to operate it, and it is pre-release.
- ES256 or EdDSA only, no logout at the provider, and see the list above.
- There is no native Python library for Trust Tasks yet; a full one with DIDComm and TSP bindings is planned by the VTI
  team (said on [OpenVTC/verifiable-trust-infrastructure#3390](https://github.com/OpenVTC/verifiable-trust-infrastructure/pull/3390)),
  with no date. This example does not need it.
- Never run with a real phone, a public certificate, Safari or Firefox.

## Try it with no phone

`lab/python-oidc` runs this site against a real VTA and provider on your machine, in a real (headless) Chrome or Chromium,
with a scripted wallet in place of the phone. It is an automated run, not a site to click through: it signs in and tries
the refusals, saves screenshots and logs, and removes everything. It needs Linux, Docker with Compose, Node 22 or newer
with npm 10 or newer, `git`, `python3`, Chrome or Chromium, and ports 8100, 8200, 18443 and 19443 free. From an empty
folder:

```sh
git clone https://github.com/OpenVTC/vta-developer-kit
git clone https://github.com/bmiller59/openvti-starter
cd vta-developer-kit
STARTER=../openvti-starter lab/python-oidc/run.sh     # CHROME=<path> if it is not found
```

It ends with a line per check (`PASS` or `FAIL`), the refusals the site logged and the folder with the screenshots.

## Tests

With the `venv` above:

```sh
python3 -m unittest discover -s tests            # against a stand-in provider in the test process
```
