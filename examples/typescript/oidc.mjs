// "Sign in with your VTA" with a standard OpenID Connect library (openid-client), through the VTI OIDC provider.
// Authorization code with PKCE. Nothing here knows about wallets or DIDs, and it uses no kit package.
//   OIDC_ISSUER=https://signin.example.org OIDC_CLIENT_ID=app-1 OIDC_CLIENT_SECRET=... \
//   OIDC_REDIRECT_URI=https://app.example.org/callback node oidc.mjs      # behind a TLS front for that address
//
//   OIDC_ID_TOKEN_ALG  ES256 (default), EdDSA or Ed25519: the client's `id_token_signed_response_alg` at the provider.
//                      The provider never signs RS256.
//   LISTEN_HOST, PORT  default 127.0.0.1:8000
import { randomBytes } from "node:crypto";
import { createServer } from "node:http";
import * as oidc from "openid-client";

const need = (name) => process.env[name] ?? (console.error(`set ${name}`), process.exit(2));
const issuer = new URL(need("OIDC_ISSUER"));
const redirectUri = new URL(need("OIDC_REDIRECT_URI"));
const clientId = need("OIDC_CLIENT_ID");
const secret = need("OIDC_CLIENT_SECRET");
const alg = process.env.OIDC_ID_TOKEN_ALG ?? "ES256";

let config;
const provider = async () =>
  (config ??= await oidc.discovery(issuer, clientId, { id_token_signed_response_alg: alg }, oidc.ClientSecretBasic(secret), {
    // Without this, openid-client takes the ID token from the token endpoint on TLS alone, its signature unchecked.
    execute: [oidc.enableNonRepudiationChecks],
  }));

// In memory: one process, gone on restart. A real application uses its framework's session store.
const sessions = new Map();
const sessionOf = (req) => {
  const id = /(?:^|;\s*)__Host-app_session=([\w-]+)/.exec(req.headers.cookie ?? "")?.[1];
  const s = sessions.get(id);
  return s && s.endsAt > Date.now() ? [id, s] : [undefined, {}];
};
const startSession = (res, data, seconds) => {
  const id = randomBytes(32).toString("base64url");
  sessions.set(id, { ...data, endsAt: Date.now() + seconds * 1000 });
  res.setHeader("set-cookie", `__Host-app_session=${id}; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=${seconds}`);
};

const escape = (s) => String(s).replace(/[&<>"]/g, (c) => `&#${c.charCodeAt(0)};`);
const page = (res, status, body) => {
  res.writeHead(status, {
    "content-type": "text/html; charset=utf-8",
    "cache-control": "no-store",
    "content-security-policy": "default-src 'none'; img-src data:; frame-ancestors 'none'",
    "referrer-policy": "same-origin",
  });
  res.end(`<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Example app</title><link rel="icon" href="data:,"></head><body><main><h1>Example app</h1>${body}</main></body></html>`);
};
const redirect = (res, to) => res.writeHead(303, { location: to, "cache-control": "no-store" }).end();

createServer(async (req, res) => {
  const url = new URL(req.url, redirectUri);
  const [id, session] = sessionOf(req);
  try {
    if (url.pathname === "/" && req.method === "GET") {
      return page(res, 200, session.sub
        ? `<p>Signed in.</p><p>Your identifier in this app: <code id="sub">${escape(session.sub)}</code></p>
           <form method="post" action="/logout"><button type="submit">Log out</button></form>`
        : `<p><a id="signin" href="/login">Sign in with your VTA</a></p>`);
    }
    if (url.pathname === "/login" && req.method === "GET") {
      const verifier = oidc.randomPKCECodeVerifier();
      const state = oidc.randomState();
      const nonce = oidc.randomNonce();
      const to = oidc.buildAuthorizationUrl(await provider(), {
        redirect_uri: redirectUri.href,
        scope: "openid",
        code_challenge: await oidc.calculatePKCECodeChallenge(verifier),
        code_challenge_method: "S256",
        state,
        nonce,
      });
      startSession(res, { pending: { verifier, state, nonce } }, 600);
      return redirect(res, to.href);
    }
    if (url.pathname === redirectUri.pathname && req.method === "GET") {
      const pending = session.pending;
      if (!pending) throw new Error("no sign-in was started in this browser");
      sessions.delete(id);
      // Checks `state` and `iss`, sends the PKCE verifier, and verifies the ID token's signature, claims and `nonce`.
      const tokens = await oidc.authorizationCodeGrant(await provider(), url, {
        pkceCodeVerifier: pending.verifier, expectedState: pending.state, expectedNonce: pending.nonce, idTokenExpected: true,
      });
      // Identify a person by (`iss`, `sub`). Keep no token.
      startSession(res, { sub: tokens.claims().sub }, 3600);
      return redirect(res, "/");
    }
    if (url.pathname === "/logout" && req.method === "POST") {
      if (req.headers.origin !== redirectUri.origin) return page(res, 403, `<p role="alert">Refused.</p>`);
      // Ends this application's session only: the provider has no end-session endpoint.
      sessions.delete(id);
      return redirect(res, "/");
    }
    return page(res, 404, "<p>Not found.</p>");
  } catch (e) {
    console.warn(`sign-in refused: ${e.error ?? e.code ?? e.message}`);
    return page(res, 403, `<p role="alert" id="message">Sign-in did not complete.</p><p><a href="/">Start again</a></p>`);
  }
}).listen(Number(process.env.PORT ?? 8000), process.env.LISTEN_HOST ?? "127.0.0.1", () => console.log("listening"));
