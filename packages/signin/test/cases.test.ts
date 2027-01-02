/** Runs spec/signin/cases.json (the language-neutral sign-in cases) against the TypeScript host. */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import {
  BIND_COOKIE,
  SESSION_COOKIE,
  cookieValueOf,
  digest,
  isSessionId,
  newBindSecret,
  newSessionId,
  type Json,
  type Policy,
} from "../src/index.js";
import { keyFromSeed, type TestKey } from "../src/testing.js";
import type { Exchange } from "../src/wire.js";
import { ALICE, ORIGIN, SERVICE, bindHeader, makeRig, send, type Rig } from "./rig.js";

const spec = JSON.parse(readFileSync(new URL("../../../../spec/signin/cases.json", import.meta.url), "utf8")) as {
  constants: Record<string, string>;
  cases: { id: string; policy?: string; steps: Json[] }[];
};

const BROWSER_IP = "192.0.2.10";
const WALLET_IP = "192.0.2.11";
const now = (): number => Math.floor(Date.now() / 1000);

function policyFor(name: string | undefined): Policy | undefined {
  if (name === "denyAlice") return { admits: async (did) => did !== ALICE };
  if (name === "removedMidway") {
    let n = 0;
    return { admits: async () => n++ === 0 };
  }
  return undefined;
}

function key(name: string): TestKey {
  const m = /^k(\d+)$/.exec(name);
  assert.ok(m, `key name ${name}`);
  return keyFromSeed(Number(m[1]));
}

class Runner {
  rig: Rig;
  results: Record<string, any> = {};
  cookies = new Map<string, string>();

  constructor(policy: string | undefined, exchange: Exchange) {
    this.rig = makeRig({ exchange, ...(policyFor(policy) ? { policy: policyFor(policy)! } : {}) });
  }

  secret(name: string): string {
    if (!this.cookies.has(name)) this.cookies.set(name, newBindSecret());
    return this.cookies.get(name)!;
  }

  header(cookie: string | null | undefined, planted?: string): string | null {
    const parts: string[] = [];
    if (cookie && cookie !== "none") parts.push(bindHeader(this.secret(cookie)));
    if (planted) parts.push(`${SESSION_COOKIE}=${this.resolve(`$${planted}.id`)}`);
    return parts.length ? parts.join("; ") : null;
  }

  resolve(v: any): any {
    if (typeof v === "string" && v.startsWith("$")) {
      const [head, ...path] = v.slice(1).split(".");
      let cur: any = head! in spec.constants ? spec.constants[head!] : this.results[head!];
      assert.ok(cur !== undefined, `unknown variable ${v}`);
      for (const p of path) cur = cur?.[p];
      return cur;
    }
    if (Array.isArray(v)) return v.map((x) => this.resolve(x));
    if (v && typeof v === "object") return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, this.resolve(x)]));
    return v;
  }

  wire(r: { body: Json; cookies: string[] }): Json {
    const session = r.cookies.length === 1 && r.cookies[0]!.startsWith(`${SESSION_COOKIE}=`) ? cookieValueOf(r.cookies[0]!) : undefined;
    return { ...r, sessionId: session };
  }

  async request(browser: TestKey, cookie: string | null | undefined): Promise<Json> {
    const doc = await this.rig.build.doc(browser, "request", { purpose: "login", mode: "scan" });
    const r = await send(this.rig, doc, BROWSER_IP, ORIGIN, this.header(cookie));
    return { ...this.wire(r), req: r.body.payload?.requestId, browser, cookie: cookie ?? null };
  }
  async claim(wallet: TestKey, req: string): Promise<Json> {
    const doc = await this.rig.build.doc(wallet, "claim", { requestId: req }, { parent: req });
    return this.wire(await send(this.rig, doc, WALLET_IP, null, null));
  }
  async redeem(browser: TestKey, req: string, cookie: string | null | undefined, planted?: string): Promise<Json> {
    const doc = await this.rig.build.doc(browser, "redeem", { requestId: req });
    return this.wire(await send(this.rig, doc, BROWSER_IP, ORIGIN, this.header(cookie, planted)));
  }
  async identify(s: Json, who: string, number: string): Promise<Json> {
    return this.rig.build.identify(who, s.req, s.wallet.did, number);
  }
  async proveDoc(s: Json, identify: Json): Promise<Json> {
    const doc = await this.rig.build.doc(s.wallet, "prove", { identify });
    const r = this.wire(await send(this.rig, doc, WALLET_IP, null, null));
    return { ...r, identifyDoc: identify };
  }

  async step(st: Json): Promise<void> {
    let result: any;
    switch (st.op) {
      case "request": {
        result = await this.request(key(st.key), st.cookie);
        break;
      }
      case "claim": {
        result = await this.claim(key(st.key), this.resolve(`$${st.req}.req`));
        break;
      }
      case "start": {
        const browser = key(st.browser);
        const wallet = key(st.wallet);
        const r = await this.request(browser, st.cookie);
        assert.ok(r.req, `a request id: ${JSON.stringify(r.body)}`);
        const s1 = await this.claim(wallet, r.req);
        assert.ok(s1.body.payload.service, `step 1: ${JSON.stringify(s1.body)}`);
        const p = await this.redeem(browser, r.req, st.cookie);
        assert.equal(p.body.payload.code, "auth/oob/redeem:pending", JSON.stringify(p.body));
        result = { req: r.req, number: p.body.payload.details.matchNumber, browser, wallet, cookie: st.cookie ?? null };
        break;
      }
      case "prove": {
        const s = this.results[st.start];
        const number = st.number === "right" ? s.number : s.number === "00" ? "01" : "00";
        result = await this.proveDoc(s, await this.identify(s, this.resolve(st.who), number));
        break;
      }
      case "proveReplay": {
        const s = this.results[st.start];
        const doc = structuredClone(this.results[st.of].identifyDoc);
        doc.payload.requestId = s.req;
        doc.payload.approverKey = s.wallet.did;
        result = await this.proveDoc(s, doc);
        break;
      }
      case "approve": {
        const s = this.results[st.start];
        const who = this.resolve(st.who);
        const p = await this.proveDoc(s, await this.identify(s, who, s.number));
        assert.equal(p.body.payload.identifiedAs, who, JSON.stringify(p.body));
        const grant = await this.rig.build.grant(who, {
          requestId: s.req,
          sessionKey: s.browser.did,
          approverKey: s.wallet.did,
          origin: ORIGIN,
          step2: p.body,
          sessionEndsAt: now() + 600,
        });
        const doc = await this.rig.build.doc(s.wallet, "respond", { grant });
        const rs = await send(this.rig, doc, WALLET_IP, null, null);
        assert.equal(rs.body.payload.status, "approved", JSON.stringify(rs.body));
        result = { step2: p.body };
        break;
      }
      case "redeem": {
        const s = st.start ? this.results[st.start] : this.results[st.req];
        const browser = st.key ? key(st.key) : s.browser;
        const cookie = st.cookie ?? (st.start ? s.cookie : undefined);
        result = await this.redeem(browser, s.req, cookie, st.plantedSession);
        break;
      }
      case "expire": {
        const s = this.results[st.start ?? st.req];
        const cur = await this.rig.requests.get(s.req);
        assert.ok(cur);
        const next = { ...cur, [st.field]: now() - 1, rev: cur.rev + 1 };
        assert.ok(await this.rig.requests.replace(s.req, cur.rev, next));
        return;
      }
      case "plantSession": {
        const id = newSessionId();
        await this.rig.store.putSession(digest(id), { did: st.did, authTime: now(), endsAt: now() + 600 });
        this.results[st.as] = { id };
        return;
      }
      case "session": {
        const id = st.cookieOf ? this.results[st.cookieOf].sessionId : this.resolve(st.id);
        result = await this.rig.host.session(id);
        break;
      }
      case "bound": {
        const s = this.results[st.req];
        const d = await this.rig.store.bound(s.req, now());
        result = d === digest(this.secret(st.cookie));
        break;
      }
      case "assert":
        break;
      default:
        assert.fail(`unknown op ${st.op}`);
    }
    if (st.as) this.results[st.as] = result;
    this.check(st, result);
  }

  check(st: Json, result: any): void {
    if (st.op === "assert") return this.expectGeneric(st, result);
    if (!st.expect) return;
    this.expectGeneric(st.expect, result);
  }

  expectGeneric(e: Json, result: any): void {
    const body = result?.body;
    if (e.code !== undefined) assert.equal(body?.payload?.code, e.code, JSON.stringify(body));
    if (e.codeOneOf) assert.ok(e.codeOneOf.includes(body?.payload?.code), JSON.stringify(body));
    if (e.payload) {
      const want = this.resolve(e.payload);
      for (const [k, v] of Object.entries(want)) assert.deepEqual(body?.payload?.[k], v, `payload.${k}: ${JSON.stringify(body)}`);
    }
    for (const k of e.payloadAbsent ?? []) assert.equal(body?.payload?.[k], undefined, `payload.${k} present: ${JSON.stringify(body)}`);
    for (const k of e.detailsAbsent ?? []) assert.equal(body?.payload?.details?.[k], undefined, JSON.stringify(body));
    if (e.detailsEq) {
      for (const [k, v] of Object.entries(e.detailsEq)) assert.deepEqual(body?.payload?.details?.[k], v, JSON.stringify(body));
    }
    if (e.cookies?.none) assert.deepEqual(result.cookies, [], "no Set-Cookie");
    if (e.cookies?.count !== undefined) assert.equal(result.cookies.length, e.cookies.count, JSON.stringify(result.cookies));
    if (e.cookieAttrs) {
      const set: string = result.cookies[0];
      if (e.cookieAttrs.startsWith) assert.ok(set.startsWith(e.cookieAttrs.startsWith), set);
      for (const a of e.cookieAttrs.has ?? []) assert.ok(set.includes(a), `${a} missing from ${set}`);
      for (const a of e.cookieAttrs.hasNot ?? []) assert.ok(!set.includes(a), `${a} present in ${set}`);
    }
    if (e.did !== undefined) assert.equal(result?.did, this.resolve(e.did));
    if (e.null) assert.equal(result, null);
    if (e.equals) {
      const [a, b] = this.resolve(e.equals);
      assert.deepEqual(a, b);
    }
    if (e.notEquals) {
      const [a, b] = this.resolve(e.notEquals);
      assert.notDeepEqual(a, b);
    }
    if (e.isSessionId) assert.ok(isSessionId(this.resolve(e.isSessionId)));
    if (e.startsWith) {
      const [a, b] = this.resolve(e.startsWith);
      assert.ok(String(a).startsWith(b), `${a} ${b}`);
    }
  }
}

for (const exchange of ["attested", "operational"] as const) {
  for (const c of spec.cases) {
    test(`cases, ${exchange}: ${c.id}`, async () => {
      const runner = new Runner(c.policy, exchange);
      for (const st of c.steps) await runner.step(st);
    });
  }
}

test("cases: the binding cookie name is the one the spec names", () => {
  assert.equal(spec.constants.bindCookie, BIND_COOKIE);
  assert.equal(spec.constants.sessionCookie, SESSION_COOKIE);
  assert.equal(spec.constants.service, SERVICE);
});

test("every flow test of the Rust crate has a case here (S9-4)", () => {
  const rust = readFileSync(new URL("../../../../crates/vta-kit-signin/tests/flow.rs", import.meta.url), "utf8");
  const names = [...rust.matchAll(/#\[tokio::test\]\s*async fn (\w+)\(/g)].map((m) => m[1]!.replaceAll("_", "-"));
  assert.ok(names.length >= 13, `found ${names.length} Rust flow tests`);
  const ids = new Set(spec.cases.map((c) => c.id));
  for (const n of names) assert.ok(ids.has(n), `no case for the Rust test ${n}`);
});
