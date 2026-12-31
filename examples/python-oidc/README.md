# Sign in from a Python site with a VTA

A Python web site signs people in through the VTI OIDC provider (`vti-oidc-provider`, in
verifiable-trust-infrastructure). To the site it is ordinary OpenID Connect: authorization code with PKCE (`S256`),
on [Flask](https://flask.palletsprojects.com/) and [Authlib](https://docs.authlib.org/). The person approves on their
phone, at the provider; the site receives an ID token. There is no wallet or DID code here.

This is sign-in only. To read what a person has shared (HCP), see `examples/python-connect`.

## Set up

At the provider, add a client (its operator guide, section 3):

```toml
[[clients]]
client_id = "app-1"
client_secret_sha256 = "…"                       # vti-oidc-provider clients new-secret --client-id app-1
redirect_uris = ["https://app.example.org/callback"]
id_token_signed_response_alg = "ES256"           # or "EdDSA" / "Ed25519"; match OIDC_ID_TOKEN_ALG
# groups = true                                  # send the allow list's groups, which the site then shows
```

and put the person's DID on its allow list. Then run the site behind TLS:

```sh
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

`app.py` runs Flask's own server, which is for trying the example. In production call `create_app(…)` from a WSGI server.

## What to know before using it

- **RS256 is never signed.** A library or product that accepts only RS256 cannot use this provider; put an identity
  provider that signs RS256 between them.
- **Identify a person by (`iss`, `sub`)**, never by email. `sub` differs between sites.
- **The provider has no end-session endpoint.** "Log out" ends this site's session only. The provider's own session stays
  (one hour by default), so the next person at the same browser can sign in again with one click.
- **Removing a person at the provider does not end a session this site already made.** The site's session here lasts one
  hour. The provider can also send a back-channel logout token, which this example does not receive.

## Tests

```sh
python3 -m unittest discover -s tests            # against a stand-in provider in the test process
```

`lab/python-oidc` runs the site against a real VTA and provider in a real browser, with a scripted wallet.
