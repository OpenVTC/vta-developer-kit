/** The door end to end: the page sets the binding cookie, the real browser half signs in against the real server half. */
import assert from "node:assert/strict";
import { test } from "node:test";
import { ed25519 } from "@noble/curves/ed25519.js";
import {
  BIND_COOKIE,
  Door,
  MemoryAcceptedIds,
  MemoryRequestStore,
  MemoryStore,
  OobHost,
  RealCrypto,
  SESSION_COOKIE,
  TYPES,
  cookieValueOf,
  publicKeyMultibase,
  type DoorResponse,
  type Json,
} from "../src/index.js";
import { DocBuilder, keyFromSeed } from "../src/testing.js";
// The browser half, as served to the page.
// @ts-expect-error plain JavaScript, no declarations
import { runSignIn } from "../../web/signin.js";

const SERVICE = "did:webvh:scidsvc:signin.example.org";
const ORIGIN = "https://signin.example.org";
const SERVICE_SEED = new Uint8Array(32).fill(7);
const now = (): number => Math.floor(Date.now() / 1000);

function app(opts: { sessionMaxSecs?: number } = {}): { door: Door; host: OobHost; build: DocBuilder } {
  const host = new OobHost({
    settings: { serviceDid: SERVICE, serviceName: "Example Service", publicUrl: ORIGIN, ...opts },
    requests: new MemoryRequestStore(),
    accepted: new MemoryAcceptedIds(),
    store: new MemoryStore(),
    crypto: new RealCrypto({ serviceDid: SERVICE, seed: SERVICE_SEED }),
    redeemHoldMs: 300,
  });
  return { door: new Door(host), host, build: new DocBuilder(SERVICE) };
}

/** A browser's cookies, applying the rules a browser applies to `__Host-` cookies. */
class Jar {
  cookies = new Map<string, string>();
  store(setCookies: string[] | string | undefined): void {
    for (const sc of [setCookies ?? []].flat()) {
      const [pair = "", ...attrs] = sc.split(";").map((s) => s.trim());
      const eq = pair.indexOf("=");
      const name = pair.slice(0, eq);
      const value = pair.slice(eq + 1);
      if (name.startsWith("__Host-")) {
        assert.ok(attrs.includes("Secure") && attrs.includes("Path=/") && !attrs.some((a) => a.startsWith("Domain")), `a browser would refuse ${sc}`);
      }
      if (attrs.includes("Max-Age=0")) this.cookies.delete(name);
      else this.cookies.set(name, value);
    }
  }
  header(): string[] {
    return this.cookies.size ? [[...this.cookies].map(([k, v]) => `${k}=${v}`).join("; ")] : [];
  }
}

async function call(
  door: Door,
  method: string,
  path: string,
  jar: Jar | null,
  body?: Json,
  extra: Record<string, string> = {},
): Promise<DoorResponse> {
  const headers: Record<string, string | string[]> = { host: "signin.example.org", origin: ORIGIN, "user-agent": "Mozilla/5.0 (X11; Linux) Firefox/140.0", ...extra };
  if (jar?.cookies.size) headers.cookie = jar.header();
  const r = await door.handle({
    method,
    path,
    headers,
    body: body ? new TextEncoder().encode(JSON.stringify(body)) : new Uint8Array(),
    peerIp: "192.0.2.10",
  });
  jar?.store(r.headers["set-cookie"]);
  return r;
}
const json = (r: DoorResponse): Json => JSON.parse(r.body as string);

test("the page sets a fresh binding cookie with the note's attributes and strict headers", async () => {
  const { door } = app();
  const a = await call(door, "GET", "/signin", null);
  const b = await call(door, "GET", "/signin", null);
  const set = (a.headers["set-cookie"] as string[])[0]!;
  assert.ok(set.startsWith(`${BIND_COOKIE}=`), set);
  for (const attr of ["Secure", "HttpOnly", "SameSite=Lax", "Path=/", "Max-Age=1800"]) assert.ok(set.includes(attr), `${attr} in ${set}`);
  assert.ok(!set.includes("Domain"));
  assert.notEqual(cookieValueOf(set), cookieValueOf((b.headers["set-cookie"] as string[])[0]!), "fresh on every load");
  assert.equal(a.headers["cache-control"], "no-store");
  assert.equal(a.headers["x-frame-options"], "DENY");
  assert.equal(a.headers["referrer-policy"], "no-referrer");
  assert.match(String(a.headers["content-security-policy"]), /frame-ancestors 'none'/);
  const html = a.body as string;
  assert.ok(!html.includes("{{") && !html.includes("<script>") && !html.includes(" style="));
  assert.ok(html.includes(`data-service-did="${SERVICE}"`));
});

test("a request not started from the page is refused, and one page starts one sign-in", async () => {
  const { door, build } = app();
  const k = keyFromSeed(61);
  const req = (): Promise<Json> => build.doc(k, "request", { purpose: "login", mode: "scan" }, { real: true });
  const none = await call(door, "POST", "/v1/trust-tasks", null, await req());
  assert.equal(none.status, 403);
  assert.equal(json(none).payload.code, "permissionDenied");
  assert.equal(none.headers["cache-control"], "no-store");
  assert.equal(none.headers["set-cookie"], undefined);

  const jar = new Jar();
  await call(door, "GET", "/signin", jar);
  const first = await call(door, "POST", "/v1/trust-tasks", jar, await req());
  assert.equal(first.status, 200, String(first.body));
  assert.equal(json(first).payload.requestId.length, 22);
  const second = await call(door, "POST", "/v1/trust-tasks", jar, await build.doc(keyFromSeed(62), "request", { purpose: "login", mode: "scan" }, { real: true }));
  assert.equal(json(second).payload.code, "permissionDenied");
  assert.match(json(second).payload.message, /already started/);
});

test("two cookies of one name are refused without a guess", async () => {
  const { door, build } = app();
  const doc = await build.doc(keyFromSeed(63), "request", { purpose: "login", mode: "scan" }, { real: true });
  const r = await door.handle({
    method: "POST",
    path: "/v1/trust-tasks",
    headers: { host: "signin.example.org", origin: ORIGIN, cookie: [`${BIND_COOKIE}=a`, `${BIND_COOKIE}=b`] },
    body: new TextEncoder().encode(JSON.stringify(doc)),
    peerIp: "192.0.2.10",
  });
  assert.equal(r.status, 400);
  assert.equal(json(r).payload.code, "malformedRequest");
});

/** The wallet's side of a sign-in, with real proofs: `claim` after the scan, then `finish` with the number the page shows. */
class Wallet {
  constructor(
    readonly door: Door,
    readonly build: DocBuilder,
    readonly aKey: ReturnType<typeof keyFromSeed>,
    readonly persona: ReturnType<typeof keyFromSeed>,
    readonly bDid: string,
    readonly id: string,
  ) {}
  post = async (d: Json): Promise<Json> => json(await call(this.door, "POST", "/v1/trust-tasks", null, d, { origin: "" }));
  claim = async (): Promise<Json> => this.post(await this.build.doc(this.aKey, "claim", { requestId: this.id }, { parent: this.id, real: true }));
  async finish(number: string, decision: "approve" | "decline" = "approve"): Promise<Json[]> {
    const identify = await this.build.identify(this.persona, this.id, this.aKey.did, number, true);
    const s2 = await this.post(await this.build.doc(this.aKey, "prove", { identify }, { real: true }));
    if (s2.payload.identifiedAs === undefined) return [s2];
    const grant = await this.build.grant(
      this.persona,
      { requestId: this.id, decision, sessionKey: this.bDid, approverKey: this.aKey.did, origin: ORIGIN, step2: s2, sessionEndsAt: now() + 600 },
      true,
    );
    return [s2, await this.post(await this.build.doc(this.aKey, "respond", { grant }, { real: true }))];
  }
}

function browserCtx(door: Door, jar: Jar, ui: Json): Json {
  return {
    serviceDid: SERVICE,
    linkHost: "link.trustoverip.org",
    ui,
    navigate: () => {},
    fetch: async (path: string, init: { method?: string; body?: string } = {}) => {
      const r = await call(door, init.method ?? "GET", path, jar, init.body ? JSON.parse(init.body) : undefined);
      return {
        ok: r.status >= 200 && r.status < 300,
        status: r.status,
        headers: { get: () => null },
        json: async () => JSON.parse(r.body as string),
      };
    },
  };
}

test("the real browser half signs in with a real wallet's proofs, and the session is the persona's", async () => {
  const { door, host, build } = app();
  const jar = new Jar();
  await call(door, "GET", "/signin", jar);
  const persona = keyFromSeed(70);
  const aKey = keyFromSeed(71);
  let confirmedDid: string | null = null;
  let finished: Promise<Json[]> | null = null;
  let wal: Wallet | null = null;
  const ui = {
    status: () => {},
    showRequest: (r: { requestId: string; link: string; qrPath: string }) => {
      assert.ok(r.link.startsWith("https://link.trustoverip.org/t#_from="), r.link);
      wal = new Wallet(door, build, aKey, persona, ctx.key.did, r.requestId);
      // The wallet scans the code the service draws, then claims the request.
      void call(door, "GET", r.qrPath, null).then(async (qr) => {
        assert.equal(qr.status, 200);
        assert.match(qr.body as string, /<svg/);
        assert.equal((await wal!.claim()).payload.service.did, SERVICE);
      });
    },
    showNumber: (number: string) => {
      // The person types the number the page shows into the wallet, once.
      finished ??= wal!.finish(number);
    },
    confirm: async (did: string) => {
      confirmedDid = did;
      return true;
    },
  };
  const ctx = browserCtx(door, jar, ui);
  const outcome = await runSignIn(ctx);
  assert.equal(outcome, "signed-in");
  assert.equal(confirmedDid, persona.did, "the page confirms the identity the service holds");
  const steps = await finished!;
  assert.equal(steps[1]!.payload.status, "approved", JSON.stringify(steps));
  // The session cookie is the fresh one, and it names the persona.
  const sid = jar.cookies.get(SESSION_COOKIE)!;
  assert.equal((await host.session(sid))?.did, persona.did);
  // Signing out ends it.
  await call(door, "POST", "/signin/logout", jar);
  assert.equal(await host.session(sid), null);
  assert.equal(jar.cookies.has(SESSION_COOKIE), false);
});

test("a sign-in started in one browser cannot set a session in another, even with the same key", async () => {
  const { door, build } = app();
  const jarA = new Jar();
  const jarB = new Jar();
  await call(door, "GET", "/signin", jarA);
  await call(door, "GET", "/signin", jarB);
  const kb = keyFromSeed(72);
  const aKey = keyFromSeed(73);
  const persona = keyFromSeed(74);
  const started = json(await call(door, "POST", "/v1/trust-tasks", jarA, await build.doc(kb, "request", { purpose: "login", mode: "scan" }, { real: true })));
  const id = started.payload.requestId as string;
  const wal = new Wallet(door, build, aKey, persona, kb.did, id);
  await wal.claim();
  const number = json(await call(door, "POST", "/v1/trust-tasks", jarA, await build.doc(kb, "redeem", { requestId: id }, { real: true }))).payload.details.matchNumber as string;
  const [, rs] = await wal.finish(number);
  assert.equal(rs!.payload.status, "approved");
  // The attacker's browser B redeems with B's cookie.
  const stolen = await call(door, "POST", "/v1/trust-tasks", jarB, await build.doc(kb, "redeem", { requestId: id }, { real: true }));
  const body = json(stolen);
  assert.equal(body.payload.subject, undefined, JSON.stringify(body));
  assert.equal(stolen.headers["set-cookie"], undefined);
  assert.ok(!jarB.cookies.has(SESSION_COOKIE));
});

test("a tampered, misaddressed, stale or replayed document is refused before the host sees it", async () => {
  const { door, build } = app();
  const jar = new Jar();
  await call(door, "GET", "/signin", jar);
  const k = keyFromSeed(75);
  const doc = await build.doc(k, "request", { purpose: "login", mode: "scan" }, { real: true });

  const tampered = structuredClone(doc);
  tampered.payload.mode = "scan ";
  assert.equal(json(await call(door, "POST", "/v1/trust-tasks", jar, tampered)).payload.code, "proofInvalid");

  const wrongTo = await build.doc(k, "request", { purpose: "login", mode: "scan" }, { real: true });
  wrongTo.recipient = "did:web:elsewhere.example";
  assert.equal(json(await call(door, "POST", "/v1/trust-tasks", jar, wrongTo)).payload.code, "wrongRecipient");

  const stale = new DocBuilder(SERVICE, () => now() - 3600);
  assert.equal(json(await call(door, "POST", "/v1/trust-tasks", jar, await stale.doc(k, "request", { purpose: "login", mode: "scan" }, { real: true }))).payload.code, "expired");

  const unsigned = await build.doc(k, "request", { purpose: "login", mode: "scan" });
  delete unsigned.proof;
  assert.equal(json(await call(door, "POST", "/v1/trust-tasks", jar, unsigned)).payload.code, "proofRequired");

  const notDidKey = await build.doc("did:web:example.org", "request", { purpose: "login", mode: "scan" });
  assert.equal(json(await call(door, "POST", "/v1/trust-tasks", jar, notDidKey)).payload.code, "auth/oob:keyUnsupported");

  assert.equal(json(await call(door, "POST", "/v1/trust-tasks", jar, { ...doc, type: "https://trusttasks.org/spec/other/1.0" })).payload.code, "unsupportedType");

  // Versions between the two exchanges are not served. `identify` and `grant` are only ever carried.
  for (const task of ["claim/0.3", "prove/0.5", "respond/0.4", "identify/0.2", "grant/0.5"]) {
    const other = { ...doc, type: `https://trusttasks.org/spec/auth/oob/${task}` };
    assert.equal(json(await call(door, "POST", "/v1/trust-tasks", jar, other)).payload.code, "unsupportedType", task);
  }

  const ok = await call(door, "POST", "/v1/trust-tasks", jar, doc);
  assert.equal(ok.status, 200, String(ok.body));
  // The same document again (a second page load for a fresh cookie): its id was claimed.
  await call(door, "GET", "/signin", jar);
  assert.equal(json(await call(door, "POST", "/v1/trust-tasks", jar, doc)).payload.code, "idConflict");
});

test("a grant signed for the wrong purpose, or by another DID, is not authorised", async () => {
  const { door, build } = app();
  const jar = new Jar();
  await call(door, "GET", "/signin", jar);
  const kb = keyFromSeed(76);
  const aKey = keyFromSeed(77);
  const persona = keyFromSeed(78);
  const id = json(await call(door, "POST", "/v1/trust-tasks", jar, await build.doc(kb, "request", { purpose: "login", mode: "scan" }, { real: true }))).payload.requestId as string;
  const post = async (d: Json): Promise<Json> => json(await call(door, "POST", "/v1/trust-tasks", null, d, { origin: "" }));
  await post(await build.doc(aKey, "claim", { requestId: id }, { parent: id, real: true }));
  const number = json(await call(door, "POST", "/v1/trust-tasks", jar, await build.doc(kb, "redeem", { requestId: id }, { real: true }))).payload.details.matchNumber as string;
  const s2 = await post(await build.doc(aKey, "prove", { identify: await build.identify(persona, id, aKey.did, number, true) }, { real: true }));
  assert.equal(s2.payload.identifiedAs, persona.did, JSON.stringify(s2));
  // The grant signed for `authentication` instead of `assertionMethod`.
  const grant = await build.grant(persona, { requestId: id, sessionKey: kb.did, approverKey: aKey.did, origin: ORIGIN, step2: s2, sessionEndsAt: now() + 600 }, true);
  const wrong = await build.doc(persona, "grant", grant.payload, { purpose: "authentication", real: true });
  const out = await post(await build.doc(aKey, "respond", { grant: wrong }, { real: true }));
  assert.equal(out.payload.code, "auth/oob:notAuthorized", JSON.stringify(out));
});

test("me and logout: only the live session answers, and no session means 401", async () => {
  const { door } = app();
  assert.equal((await call(door, "GET", "/signin/me", null)).status, 401);
  const jar = new Jar();
  jar.cookies.set(SESSION_COOKIE, "x".repeat(43));
  assert.equal((await call(door, "GET", "/signin/me", jar)).status, 401);
  const out = await call(door, "POST", "/signin/logout", jar);
  assert.equal(out.status, 204);
  assert.match((out.headers["set-cookie"] as string[])[0]!, /Max-Age=0/);
});

test("the QR route answers only for a request still waiting for a wallet", async () => {
  const { door, build } = app();
  const jar = new Jar();
  await call(door, "GET", "/signin", jar);
  const id = json(await call(door, "POST", "/v1/trust-tasks", jar, await build.doc(keyFromSeed(79), "request", { purpose: "login", mode: "scan" }, { real: true }))).payload.requestId as string;
  const qr = await call(door, "GET", `/signin/qr/${id}`, null);
  assert.equal(qr.status, 200);
  assert.equal(qr.headers["content-type"], "image/svg+xml");
  assert.equal(qr.headers["content-security-policy"], "default-src 'none'");
  assert.equal((await call(door, "GET", "/signin/qr/AAAAAAAAAAAAAAAAAAAAAA", null)).status, 404);
  assert.equal((await call(door, "GET", "/signin/qr/not-an-id", null)).status, 404);
});

test("sessionMaxSecs 0 issues no session: the persona DID is returned once", async () => {
  const { door, build } = app({ sessionMaxSecs: 0 });
  const jar = new Jar();
  await call(door, "GET", "/signin", jar);
  const kb = keyFromSeed(80);
  const aKey = keyFromSeed(81);
  const persona = keyFromSeed(82);
  const id = json(await call(door, "POST", "/v1/trust-tasks", jar, await build.doc(kb, "request", { purpose: "login", mode: "scan" }, { real: true }))).payload.requestId as string;
  await call(door, "POST", "/v1/trust-tasks", null, await build.doc(aKey, "claim", { requestId: id }, { parent: id, real: true }), { origin: "" });
  const number = json(await call(door, "POST", "/v1/trust-tasks", jar, await build.doc(kb, "redeem", { requestId: id }, { real: true }))).payload.details.matchNumber as string;
  await new Wallet(door, build, aKey, persona, kb.did, id).finish(number);
  const done = await call(door, "POST", "/v1/trust-tasks", jar, await build.doc(kb, "redeem", { requestId: id }, { real: true }));
  assert.equal(json(done).payload.subject, persona.did);
  assert.ok(!jar.cookies.has(SESSION_COOKIE));
  const again = await call(door, "POST", "/v1/trust-tasks", jar, await build.doc(kb, "redeem", { requestId: id }, { real: true }));
  assert.equal(json(again).payload.code, "auth/oob:alreadyDecided");
});

test("the service's DID document and key", async () => {
  const { didDocument } = await import("../src/index.js");
  const mk = publicKeyMultibase(SERVICE_SEED);
  assert.ok(mk.startsWith("z6Mk"));
  const doc = didDocument(SERVICE, "https://signin.example.org/ignored/path", mk);
  const by = (t: string) => doc.service.find((s: Json) => s.type === t);
  assert.equal(by("TrustTaskHTTPS").serviceEndpoint, "https://signin.example.org/v1");
  assert.equal(by("SignInPortal").serviceEndpoint, "https://signin.example.org/signin");
  assert.equal(by("SignInPortal").id, `${SERVICE}#sign-in-portal`);
  assert.deepEqual(doc.authentication, [`${SERVICE}#key-0`]);
  assert.deepEqual(doc.assertionMethod, [`${SERVICE}#key-0`]);
  assert.throws(() => didDocument(SERVICE, "http://signin.example.org", mk));
  assert.throws(() => didDocument("nope", "https://signin.example.org", mk));
  void ed25519;
  void TYPES;
});
