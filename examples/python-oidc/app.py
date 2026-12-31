#!/usr/bin/env python3
"""A Python web site that signs people in with their VTA, through the VTI OIDC provider (`vti-oidc-provider`).

It is an ordinary OpenID Connect relying party (authorization code with PKCE S256) on Flask and Authlib. Nothing in it
knows about wallets or DIDs: the person approves on their phone at the provider, and the site receives an ID token.

    OIDC_ISSUER=https://signin.example.org OIDC_CLIENT_ID=app-1 OIDC_CLIENT_SECRET=... \\
    OIDC_REDIRECT_URI=https://app.example.org/callback SESSION_SECRET=... python3 app.py
"""

from __future__ import annotations

import base64
import datetime
import json
import logging
import os

import requests
from authlib.common.errors import AuthlibBaseError
from authlib.integrations.flask_client import OAuth
from flask import Flask, redirect, render_template_string, request, session, url_for
from joserfc.errors import JoseError

# The provider signs ES256 (its default) or EdDSA (`Ed25519` is the same key under its RFC 9864 name). It never signs
# RS256, so a client set to RS256, or a library that accepts nothing else, cannot sign in.
ALGORITHMS = ("ES256", "EdDSA", "Ed25519")

PAGE = """<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Example app</title><link rel="icon" href="data:,"></head><body>
<main><h1>Example app</h1>
{% if message %}<p role="alert" id="message">{{ message }}</p>{% endif %}
{% if user %}
<p>Signed in.</p>
<p>Your identifier in this app: <code id="sub">{{ user.sub }}</code></p>
{% if user.groups %}<p>Groups: <span id="groups">{{ user.groups | join(", ") }}</span></p>{% endif %}
<form method="post" action="{{ url_for('logout') }}"><button type="submit">Log out</button></form>
{% else %}
<p><a id="signin" href="{{ url_for('login') }}">Sign in with your VTA</a></p>
{% endif %}
</main></body></html>
"""


def _token_algorithm(id_token: str) -> str:
    head = id_token.split(".", 1)[0]
    return json.loads(base64.urlsafe_b64decode(head + "=" * (-len(head) % 4))).get("alg", "")


def create_app(issuer: str, client_id: str, client_secret: str, redirect_uri: str, session_secret: str,
               algorithm: str = "ES256", prompt: str | None = None) -> Flask:
    """The site. `algorithm` must be the client's `id_token_signed_response_alg` at the provider."""
    if algorithm not in ALGORITHMS:
        raise ValueError(f"the provider signs {', '.join(ALGORITHMS)}, not {algorithm}")
    if len(session_secret) < 32:
        raise ValueError("SESSION_SECRET must be at least 32 characters")
    app = Flask(__name__)
    app.config.update(
        SECRET_KEY=session_secret,
        SESSION_COOKIE_NAME="__Host-app_session",
        SESSION_COOKIE_SECURE=True,
        SESSION_COOKIE_HTTPONLY=True,
        SESSION_COOKIE_SAMESITE="Lax",
        # Removing a person at the provider does not end the session this app made. Keep it short.
        PERMANENT_SESSION_LIFETIME=datetime.timedelta(hours=1),
        SESSION_REFRESH_EACH_REQUEST=False,
    )
    oauth = OAuth(app)
    provider = oauth.register(
        "vta",
        server_metadata_url=issuer.rstrip("/") + "/.well-known/openid-configuration",
        client_id=client_id,
        client_secret=client_secret,
        client_kwargs={"scope": "openid", "code_challenge_method": "S256", "timeout": 10},
    )

    def page(message: str | None = None, status: int = 200):
        return render_template_string(PAGE, user=session.get("user"), message=message), status

    def refused(reason: str, status: int = 403):
        # The reason goes to the log; the page says nothing the request could have put there.
        # A session the person already has is left alone: any site can send a browser to `/callback`.
        app.logger.warning("sign-in refused: %s", reason)
        return page("Sign-in did not complete.", status)

    @app.after_request
    def headers(response):
        response.headers["Cache-Control"] = "no-store"
        response.headers["Content-Security-Policy"] = "default-src 'none'; img-src data:; frame-ancestors 'none'"
        response.headers["Referrer-Policy"] = "no-referrer"
        return response

    @app.get("/")
    def home():
        return page()

    @app.get("/login")
    def login():
        extra = {"prompt": prompt} if prompt else {}
        try:
            return provider.authorize_redirect(redirect_uri, **extra)
        except (requests.RequestException, AuthlibBaseError, RuntimeError, ValueError) as e:
            return refused(f"the provider could not be reached: {type(e).__name__}", 502)

    @app.get("/callback")
    def callback():
        try:
            # Checks `state`, sends the PKCE verifier, verifies the ID token's signature, `iss`, `aud`, `exp` and `nonce`.
            token = provider.authorize_access_token()
        except (AuthlibBaseError, JoseError, ValueError, KeyError) as e:
            return refused(f"{type(e).__name__}: {getattr(e, 'error', '')}")
        except requests.RequestException as e:
            return refused(f"the provider could not be reached: {type(e).__name__}", 502)
        claims = token.get("userinfo")
        if not claims or not claims.get("sub"):
            return refused("no ID token")
        # Authlib accepts any algorithm the provider advertises; hold it to the one this client is registered with.
        if _token_algorithm(token["id_token"]) != algorithm:
            return refused(f"the ID token is not signed {algorithm}")
        session.clear()
        session.permanent = True
        # Keep what the app needs and no token.
        session["user"] = {"sub": claims["sub"], "groups": list(claims.get("groups", []))}
        return redirect(url_for("home"))

    @app.post("/logout")
    def logout():
        # Ends this app's session only: the provider has no end-session endpoint.
        session.clear()
        return redirect(url_for("home"))

    return app


def main() -> None:
    logging.basicConfig(level=logging.INFO)
    env = os.environ
    app = create_app(env["OIDC_ISSUER"], env["OIDC_CLIENT_ID"], env["OIDC_CLIENT_SECRET"], env["OIDC_REDIRECT_URI"],
                     env["SESSION_SECRET"], env.get("OIDC_ID_TOKEN_ALG", "ES256"), env.get("OIDC_PROMPT") or None)
    # Flask's own server, for trying the example. In production use a WSGI server behind TLS.
    app.run(host=env.get("LISTEN_HOST", "127.0.0.1"), port=int(env.get("LISTEN_PORT", "8000")))


if __name__ == "__main__":
    main()
