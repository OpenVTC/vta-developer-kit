"""The example against a small stand-in provider in this process: what it accepts and what it refuses.

It is not the VTI provider; `lab/python-oidc` runs the example against that.
"""

import base64
import hashlib
import json
import logging
import sys
import threading
import time
import unittest
import warnings
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, urlencode, urlsplit

import requests
from joserfc import jwt
from joserfc.jwk import ECKey, OKPKey, RSAKey
from joserfc.jws import JWSRegistry

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from app import create_app  # noqa: E402

warnings.simplefilter("ignore")
logging.disable(logging.CRITICAL)
KEYS = {
    "ES256": ECKey.generate_key("P-256", {"kid": "es"}),
    "EdDSA": OKPKey.generate_key("Ed25519", {"kid": "ed"}),
    "RS256": RSAKey.generate_key(2048, {"kid": "rs"}),
}


class Provider:
    """Enough of an OpenID provider for the relying party: discovery, JWKS, authorize, token."""

    def __init__(self):
        self.alg = "ES256"
        self.claims = {}
        self.deny = None
        self.sign_with = None
        self.omit_id_token = False
        self.codes = {}
        outer = self

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *args):
                pass

            def reply(self, status, body=None, headers=()):
                data = json.dumps(body).encode() if body is not None else b""
                self.send_response(status)
                for k, v in headers:
                    self.send_header(k, v)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(data)))
                self.end_headers()
                self.wfile.write(data)

            def do_GET(self):
                url = urlsplit(self.path)
                query = {k: v[0] for k, v in parse_qs(url.query).items()}
                if url.path == "/.well-known/openid-configuration":
                    self.reply(200, outer.metadata())
                elif url.path == "/jwks.json":
                    self.reply(200, {"keys": [k.as_dict(private=False) for k in KEYS.values()]})
                elif url.path == "/authorize":
                    if outer.deny:
                        answer = {"error": "access_denied", "error_description": outer.deny, "state": query["state"]}
                    else:
                        code = f"code-{len(outer.codes)}"
                        outer.codes[code] = query
                        answer = {"code": code, "state": query["state"]}
                    self.reply(302, headers=[("Location", query["redirect_uri"] + "?" + urlencode(answer))])
                else:
                    self.reply(404)

            def do_POST(self):
                form = parse_qs(self.rfile.read(int(self.headers["Content-Length"])).decode())
                asked = outer.codes.pop(form["code"][0], None)
                basic = "Basic " + base64.b64encode(b"app-1:s3cret").decode()
                verifier = form.get("code_verifier", [""])[0]
                challenge = base64.urlsafe_b64encode(hashlib.sha256(verifier.encode()).digest()).rstrip(b"=").decode()
                if (not asked or self.headers.get("Authorization") != basic
                        or asked.get("code_challenge_method") != "S256" or asked.get("code_challenge") != challenge):
                    self.reply(400, {"error": "invalid_grant"})
                    return
                answer = {"access_token": "at", "token_type": "Bearer", "expires_in": 600}
                if not outer.omit_id_token:
                    answer["id_token"] = outer.id_token(asked)
                self.reply(200, answer)

        self.server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.issuer = f"http://127.0.0.1:{self.server.server_port}"
        threading.Thread(target=self.server.serve_forever, daemon=True).start()

    def metadata(self):
        return {"issuer": self.issuer, "authorization_endpoint": self.issuer + "/authorize",
                "token_endpoint": self.issuer + "/token", "jwks_uri": self.issuer + "/jwks.json",
                "id_token_signing_alg_values_supported": ["ES256", "EdDSA"]}

    def id_token(self, asked):
        now = int(time.time())
        claims = {"iss": self.issuer, "sub": "sub-1", "aud": asked["client_id"], "iat": now, "exp": now + 300,
                  "nonce": asked["nonce"], "groups": ["editors"], **self.claims}
        key = self.sign_with or KEYS[self.alg]
        return jwt.encode({"alg": self.alg, "kid": KEYS[self.alg].kid}, claims, key,
                          registry=JWSRegistry(algorithms=[self.alg]))


class RelyingPartyTests(unittest.TestCase):
    def setUp(self):
        self.op = Provider()
        self.addCleanup(self.op.server.server_close)
        self.addCleanup(self.op.server.shutdown)

    def client(self, algorithm="ES256"):
        app = create_app(self.op.issuer, "app-1", "s3cret", "https://app.test/callback", "x" * 32, algorithm)
        return app.test_client()

    def get(self, client, path):
        return client.get(path, base_url="https://app.test")

    def sign_in(self, client, tamper=lambda url: url):
        to_provider = self.get(client, "/login")
        self.assertEqual(to_provider.status_code, 302)
        back = requests.get(to_provider.headers["Location"], allow_redirects=False, timeout=5)
        url = urlsplit(tamper(back.headers["Location"]))
        return self.get(client, f"{url.path}?{url.query}")

    def assert_refused(self, client, response):
        self.assertEqual(response.status_code, 403)
        self.assertIn("Sign-in did not complete", response.text)
        self.assertNotIn('id="sub"', self.get(client, "/").text)

    def assert_signed_in(self, client, response):
        self.assertEqual(response.status_code, 302, response.text)
        home = self.get(client, "/").text
        self.assertIn('<code id="sub">sub-1</code>', home)
        self.assertIn("editors", home)

    def test_signs_in_with_es256(self):
        client = self.client()
        self.assert_signed_in(client, self.sign_in(client))

    def test_signs_in_with_eddsa(self):
        self.op.alg = "EdDSA"
        client = self.client("EdDSA")
        self.assert_signed_in(client, self.sign_in(client))

    def test_refuses_an_algorithm_the_client_is_not_registered_with(self):
        self.op.alg = "EdDSA"
        client = self.client("ES256")
        self.assert_refused(client, self.sign_in(client))

    def test_refuses_rs256(self):
        self.op.alg = "RS256"
        client = self.client()
        self.assert_refused(client, self.sign_in(client))
        with self.assertRaises(ValueError):
            self.client("RS256")

    def test_refuses_access_denied_and_does_not_echo_its_description(self):
        self.op.deny = "<script>declined</script>"
        client = self.client()
        response = self.sign_in(client)
        self.assert_refused(client, response)
        self.assertNotIn("declined", response.text)

    def test_refuses_a_state_it_did_not_send(self):
        client = self.client()
        self.assert_refused(client, self.sign_in(client, lambda url: url.replace("state=", "state=x")))

    def test_refuses_a_callback_nobody_started(self):
        client = self.client()
        self.assert_refused(client, self.get(client, "/callback?code=c&state=s"))

    def test_refuses_a_bad_id_token(self):
        for name, claims in {
            "nonce": {"nonce": "other"},
            "audience": {"aud": "someone-else"},
            "issuer": {"iss": "https://other.example"},
            "expired": {"exp": int(time.time()) - 600},
        }.items():
            with self.subTest(name):
                self.op.claims = claims
                client = self.client()
                self.assert_refused(client, self.sign_in(client))

    def test_refuses_a_signature_from_another_key(self):
        self.op.sign_with = ECKey.generate_key("P-256", {"kid": "es"})
        client = self.client()
        self.assert_refused(client, self.sign_in(client))

    def test_refuses_an_answer_without_an_id_token(self):
        self.op.omit_id_token = True
        client = self.client()
        self.assert_refused(client, self.sign_in(client))

    def test_keeps_no_token_in_the_session_and_logs_out(self):
        client = self.client()
        self.sign_in(client)
        with client.session_transaction(base_url="https://app.test") as session:
            self.assertEqual(dict(session["user"]), {"sub": "sub-1", "groups": ["editors"]})
            self.assertNotIn("id_token", json.dumps(dict(session)))
            self.assertNotIn("access_token", json.dumps(dict(session)))
        self.assertEqual(client.post("/logout", base_url="https://app.test").status_code, 302)
        self.assertNotIn('id="sub"', self.get(client, "/").text)

    def test_a_link_from_elsewhere_does_not_sign_a_person_out(self):
        client = self.client()
        self.sign_in(client)
        self.assertEqual(self.get(client, "/login").status_code, 302)
        self.assertEqual(self.get(client, "/callback?code=c&state=s").status_code, 403)
        self.assertIn('<code id="sub">sub-1</code>', self.get(client, "/").text)

    def test_session_cookie_is_locked_down(self):
        client = self.client()
        cookie = self.get(client, "/login").headers["Set-Cookie"]
        for attribute in ("__Host-app_session=", "Secure", "HttpOnly", "SameSite=Lax"):
            self.assertIn(attribute, cookie)


if __name__ == "__main__":
    unittest.main()
