import assert from "node:assert/strict";
import test from "node:test";
import { inspect } from "node:util";

import { signTrustTask } from "@openvtc/trust-tasks-proof";

import { HcpKitClient, VirtualClock, createIdentity, type Doc, type HcpWire } from "../src/index.js";
import { FakeVta, PURPOSE, createKit, tspLoopback } from "../src/testing/index.js";

const REQUEST = { label: "Trip planner", categories: ["travel_preferences"], purposes: [PURPOSE], actions: ["read" as const, "write" as const] };
const QUERY = { purpose: PURPOSE };
const START = Date.parse("2026-11-25T10:00:00Z");

async function granted(kit = createKit()) {
  const c = await kit.client.requestAccess({ ...REQUEST, target: { vta: kit.vta.did } });
  await kit.provider.decide(c.id, "approve");
  await kit.client.waitForGrant(c.id);
  kit.client.confirm(c.id);
  return { kit, id: c.id };
}

test("no log, error, event or listing holds a token, over every failure the contract names", async () => {
  const logged: string[] = [];
  const saved = { ...console };
  for (const m of ["log", "info", "warn", "error", "debug", "trace"] as const) console[m] = (...a: unknown[]) => void logged.push(a.map((x) => inspect(x, { depth: 8, showHidden: true })).join(" "));
  const outputs: string[] = [];
  let tokens: string[] = [];
  try {
    const { kit, id } = await granted();
    kit.client.onEvent((e) => outputs.push(JSON.stringify(e)));
    const attempts: (() => Promise<unknown>)[] = [
      () => kit.client.query(id, { category: "health_context", purpose: PURPOSE }),
      () => kit.client.query(id, { purpose: "https://purposes.example/marketing" }),
      () => kit.client.getEntry(id, { ref: "hcp-ref-9999", purpose: PURPOSE }),
      () => kit.client.reviseEntry(id, { ref: "hcp-ref-0001", value: "x", purpose: PURPOSE, expectedVersion: 7 }),
      () => kit.client.createEntry(id, { category: "travel_preferences", value: "x", purpose: PURPOSE, idempotencyKey: "k" }).then(() => kit.client.createEntry(id, { category: "travel_preferences", value: "y", purpose: PURPOSE, idempotencyKey: "k" })),
      async () => (kit.provider.failNext("rate-limited"), kit.client.query(id, QUERY)),
      async () => (kit.provider.failNext("credential-invalid"), kit.client.query(id, QUERY)),
      async () => (kit.provider.setReachable(false), kit.client.query(id, QUERY)),
    ];
    for (const a of attempts) {
      try {
        outputs.push(JSON.stringify(await a()));
      } catch (e) {
        const err = e as Error;
        outputs.push(JSON.stringify(err), err.message, String(err.stack), inspect(err, { depth: 8, showHidden: true }));
      }
      kit.provider.setReachable(true);
    }
    outputs.push(JSON.stringify(kit.client.connections()), inspect(kit.client, { depth: 10, showHidden: true }));
    await kit.provider.revoke(id);
    try {
      await kit.client.query(id, QUERY);
    } catch (e) {
      outputs.push(JSON.stringify(e), String((e as Error).stack));
    }
    outputs.push(JSON.stringify(kit.client.connections()), inspect(kit.client, { depth: 10, showHidden: true }));
    tokens = kit.provider.issuedTokens();
  } finally {
    Object.assign(console, saved);
  }
  assert.equal(tokens.length, 1);
  assert.ok(outputs.length > 20);
  for (const t of tokens) {
    for (const o of [...outputs, ...logged]) assert.ok(!o.includes(t), "a token is in an output");
  }
});

test("a VTA that puts the token in an error's text does not get it into the caller's error", async () => {
  const { kit, id } = await granted();
  const token = kit.vta.issuedTokens()[0] as string;
  const real = kit.vta.handle.bind(kit.vta);
  kit.vta.handle = async (doc: Doc) => {
    const r = await real(doc);
    if (r.type.includes("/trust-task-error/")) {
      const { proof: _proof, ...rest } = r;
      const payload = { ...(r.payload as object), message: `bad token ${token}`, details: { echoed: token } };
      return signTrustTask({ ...rest, payload } as Doc, kit.vta.signer, { created: new Date(kit.clock.now()) }) as Doc;
    }
    return r;
  };
  try {
    await kit.client.query(id, { category: "health_context", purpose: PURPOSE });
    assert.fail();
  } catch (e) {
    const err = e as Error & { code?: string };
    assert.equal(err.code, "scope-denied");
    assert.ok(!JSON.stringify(err).includes(token) && !err.message.includes(token) && !String(err.stack).includes(token));
  }
});

/** A client whose wire passes a VTA's replies through `tamper`. */
function tampered(tamper: (reply: Doc, vta: FakeVta) => Doc): { client: HcpKitClient; vta: FakeVta; clock: VirtualClock } {
  const clock = new VirtualClock(START);
  const vta = new FakeVta(clock);
  const identity = createIdentity(new Uint8Array(32).fill(0x21));
  const client = new HcpKitClient({
    identity,
    clock,
    legs: ["tsp"],
    resolveDid: async () => vta.didDocument(),
    connect: async () => {
      const inner = tspLoopback(vta, identity);
      const wire: HcpWire = {
        transport: "tsp",
        exchange: async (d) => tamper(await inner.exchange(d), vta),
        send: (d) => inner.send(d),
        onInbound: (h) => inner.onInbound(h),
        close: () => inner.close(),
      };
      return wire;
    },
  });
  return { client, vta, clock };
}

const clone = <T>(x: T): T => JSON.parse(JSON.stringify(x)) as T;
const strip = (r: Doc): Doc => {
  const { proof: _p, ...rest } = clone(r);
  return rest as Doc;
};

test("a reply that is altered, from another issuer, unsigned, on another thread or off its schema is not believed", async () => {
  const mutations: Record<string, (r: Doc, vta: FakeVta) => Doc> = {
    "altered after signing": (r) => ({ ...clone(r), issuedAt: "2026-11-25T10:00:09Z" }),
    "another issuer": (r) => ({ ...clone(r), issuer: "did:web:someone-else.example.com" }),
    "no proof": (r) => {
      const c = clone(r);
      delete c.proof;
      return c;
    },
    "another thread": (r) => ({ ...clone(r), threadId: "urn:uuid:00000000-0000-4000-8000-000000000999" }),
    "another recipient": (r) => ({ ...clone(r), recipient: "did:key:z6MkhaXgBZDvotDkL5257faiztiGiC2QtKLGpbnnEGta2doK" }),
    "off its schema (signed)": (r, vta) => signTrustTask({ ...strip(r), payload: { expects: [] } } as Doc, vta.signer) as Doc,
    "an unknown type (signed)": (r, vta) => signTrustTask({ ...strip(r), type: "https://trusttasks.org/spec/hcp/unknown/0.1" } as Doc, vta.signer) as Doc,
  };
  for (const [name, mutate] of Object.entries(mutations)) {
    const { client, vta } = tampered(mutate);
    await assert.rejects(client.requestAccess({ ...REQUEST, target: { vta: vta.did } }), (e: { code?: string }) => e.code === "unreachable", name);
    assert.equal(client.connections().length, 0, `${name}: no connection came of it`);
  }
});

test("a granted reply that is altered leaves no grant and no token behind", async () => {
  let n = 0;
  const { client, vta, clock } = tampered((r) => {
    n++;
    return n === 1 || !r.type.includes("grants/request") ? r : { ...clone(r), payload: { ...(r.payload as object), accessToken: "hcp_at_forged" } };
  });
  const c = await client.requestAccess({ ...REQUEST, target: { vta: vta.did } });
  vta.decide(client.threadOf(c.id) as string, "approve");
  await assert.rejects(client.waitForGrant(c.id, { timeoutSeconds: 3 }), (e: { code?: string }) => e.code === "unreachable");
  assert.equal(client.connections()[0]?.state, "pending", "not granted on a forged reply");
  assert.equal(client.connections()[0]?.access, undefined);
  void clock;
});

test("the reply's proof is checked against the key in the VTA's own document", async () => {
  // A VTA signing as its DID with a key its document does not list: a valid signature, by the wrong key.
  const clock = new VirtualClock(START);
  const real = new FakeVta(clock);
  const impostor = new FakeVta(clock, { seed: 0x66 });
  const identity = createIdentity(new Uint8Array(32).fill(0x21));
  const client = new HcpKitClient({
    identity,
    clock,
    legs: ["tsp"],
    resolveDid: async () => real.didDocument(),
    connect: async () => tspLoopback(impostor, identity),
  });
  // The impostor's TSP keys are used to carry the frame, so the transport opens; the proof then fails against the real key.
  await assert.rejects(client.requestAccess({ ...REQUEST, target: { vta: real.did } }), (e: { code?: string }) => e.code === "unreachable");
  assert.equal(client.connections().length, 0);
});

const ERROR = "https://trusttasks.org/spec/trust-task-error";

/** A granted connection whose VTA then answers every call with an error of `type` and `payload`. */
async function answeredWith(type: string, payload: (sent: Doc) => object): Promise<{ query: () => Promise<unknown>; token: string }> {
  const { kit, id } = await granted();
  const real = kit.vta.handle.bind(kit.vta);
  kit.vta.handle = async (doc: Doc) => {
    const { proof: _proof, ...rest } = await real(doc);
    return signTrustTask({ ...rest, type, payload: payload(doc) } as Doc, kit.vta.signer, { created: new Date(kit.clock.now()) }) as Doc;
  };
  return { query: () => kit.client.query(id, QUERY), token: kit.vta.issuedTokens()[0] as string };
}

for (const version of ["0.1", "0.6", "0.7", "0.8", "1.0", "12.34"]) {
  test(`a refusal in trust-task-error/${version} is read as the refusal it is`, async () => {
    const refusal = (code: string, extra: object = {}) => (sent: Doc) => ({ code, message: "No.", retryable: false, inResponseTo: { typeUri: sent.type, id: sent.id }, ...extra });
    const cases: [string, object, string][] = [
      ["permissionDenied", {}, "scope-denied"],
      ["hcp:versionConflict", {}, "version-conflict"],
      ["unavailable", { retryable: true, retryAfter: "2099-01-01T00:00:00Z" }, "rate-limited"],
      ["idempotencyKeyReused", {}, "idempotency-conflict"],
      ["idempotencyOutcomeUnknown", {}, "subject-unavailable"],
      ["aCodeOfALaterVersion", { aMemberOfALaterVersion: true }, "subject-unavailable"],
    ];
    for (const [wire, extra, code] of cases) {
      const { query } = await answeredWith(`${ERROR}/${version}`, refusal(wire, extra));
      await assert.rejects(query(), (e: { code?: string; message?: string }) => e.code === code && !!e.message, `${wire} reads as ${code}`);
    }
  });
}

test("a code the kit does not know is a refusal with the kit's text, and nothing the VTA wrote is in it", async () => {
  const { query, token } = await answeredWith(`${ERROR}/0.9`, () => ({ code: "later:unknown", message: "VTA text", retryable: false, details: { note: "VTA text" } }));
  await assert.rejects(query(), (e: Error & { code?: string }) => {
    assert.equal(e.code, "subject-unavailable");
    assert.equal(e.message, "The person's context is not available now.");
    const all = inspect(e, { depth: 8, showHidden: true }) + JSON.stringify(e);
    assert.ok(!all.includes("VTA text") && !all.includes(token));
    return true;
  });
});

test("a type that only resembles trust-task-error, or an error with no readable code, is not believed", async () => {
  const ok = { code: "permissionDenied", retryable: false };
  const cases: [string, object][] = [
    ["https://elsewhere.example/spec/trust-task-error/0.7", ok],
    ["https://trusttasks.org/spec/trust-task-error-extra/0.7", ok],
    [`${ERROR}/`, ok],
    [`${ERROR}/0.7/more`, ok],
    [`${ERROR}/0.7#response`, ok],
    [`${ERROR}/0.7`, { retryable: false }],
    [`${ERROR}/0.7`, { ...ok, code: 7 }],
    [`${ERROR}/0.7`, { ...ok, code: "" }],
    [`${ERROR}/0.7`, { ...ok, retryAfter: 5 }],
  ];
  for (const [type, payload] of cases) {
    const { query } = await answeredWith(type, () => payload);
    await assert.rejects(query(), (e: { code?: string }) => e.code === "unreachable", `${type} ${JSON.stringify(payload)}`);
  }
});
