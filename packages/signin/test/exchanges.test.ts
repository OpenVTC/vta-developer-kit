/** Who can sign in with which wallet (docs/assumptions.md, S9-1a), with real proofs, and what each exchange refuses. */
import assert from "node:assert/strict";
import { test } from "node:test";
import { DidKeyDocumentResolver, type DidDocument } from "@openvtc/rp-sdk";
import { requireApproverMethod } from "../src/approver.js";
import { MemoryAcceptedIds, MemoryRequestStore, MemoryStore, OobHost, RealCrypto, newBindSecret, publicKeyMultibase, type Json, type OobRequest, type Policy } from "../src/index.js";
import { verifyProofs } from "../src/proof.js";
import { DocBuilder, keyFromSeed, type TestKey } from "../src/testing.js";
import { EXCHANGES, OPERATIONAL_TYPES, TYPES, type Exchange } from "../src/wire.js";
import { ORIGIN, SERVICE, bindHeader, send, type Rig } from "./rig.js";

const PERSONA = "did:webvh:scidalice:alice.example.org";
const SERVICE_SEED = new Uint8Array(32).fill(7);
const now = (): number => Math.floor(Date.now() / 1000);

const key = (seed: number, fragment: string): TestKey => ({ ...keyFromSeed(seed), did: PERSONA, vm: `${PERSONA}#${fragment}` });
const KEY_0 = key(20, "key-0");
const OPERATIONAL = key(21, "op-0");
const ATTESTATION = key(22, "att-0");
const method = (k: TestKey): Json => ({ id: k.vm, type: "Multikey", controller: PERSONA, publicKeyMultibase: publicKeyMultibase(k.seed) });

const LEVEL_1: Json = { id: PERSONA, verificationMethod: [method(KEY_0)], authentication: [KEY_0.vm], assertionMethod: [KEY_0.vm] };
const separated = (keyAssurance: Json): Json => ({
  id: PERSONA,
  verificationMethod: [method(OPERATIONAL), method(ATTESTATION)],
  authentication: ["#op-0"],
  assertionMethod: ["#att-0"],
  keyAssurance,
  keyRoles: { operational: ["#op-0"], attestation: ["#att-0"] },
});
const LEVEL_2 = separated({ level: 2 });
const LEVEL_3 = separated({ level: 3, recoveryCommitment: "zQmCommitment" });

const SERVICE_DOCUMENT: Json = {
  id: SERVICE,
  verificationMethod: [{ id: `${SERVICE}#key-0`, type: "Multikey", controller: SERVICE, publicKeyMultibase: publicKeyMultibase(SERVICE_SEED) }],
  authentication: [`${SERVICE}#key-0`],
  assertionMethod: [`${SERVICE}#key-0`],
};
const serviceResolver = { resolveDidDocument: async () => SERVICE_DOCUMENT as DidDocument };

/** A sign-in of the persona whose DID document is `document`. */
class SignIn {
  readonly rig: Rig;
  readonly wallet = keyFromSeed(31);
  readonly browser = keyFromSeed(30);
  readonly cookie = bindHeader(newBindSecret());
  readonly audit: string[] = [];
  id = "";

  constructor(document: Json, policy?: Policy) {
    const requests = new MemoryRequestStore();
    const store = new MemoryStore();
    const accepted = new MemoryAcceptedIds();
    const didKey = new DidKeyDocumentResolver();
    const resolver = { resolveDidDocument: async (did: string) => (did === PERSONA ? (document as DidDocument) : didKey.resolveDidDocument(did)) };
    const host = new OobHost({
      settings: { serviceDid: SERVICE, serviceName: "Example Service", publicUrl: ORIGIN },
      requests,
      accepted,
      store,
      crypto: new RealCrypto({ serviceDid: SERVICE, seed: SERVICE_SEED, resolver }),
      redeemHoldMs: 50,
      ...(policy ? { policy } : {}),
      onAudit: (e) => void this.audit.push(e.reason ?? e.stage),
    });
    this.rig = { host, requests, store, accepted, build: new DocBuilder(SERVICE) };
  }

  build = (exchange: Exchange): DocBuilder => new DocBuilder(SERVICE, now, exchange);
  post = async (doc: Json): Promise<Json> => (await send(this.rig, doc, "192.0.2.11", null, null)).body;
  page = async (task: "request" | "redeem", payload: Json) =>
    send(this.rig, await this.rig.build.doc(this.browser, task, payload, { real: true }), "192.0.2.10", ORIGIN, this.cookie);
  row = async (): Promise<OobRequest> => (await this.rig.requests.get(this.id))!;

  async start(): Promise<this> {
    this.id = (await this.page("request", { purpose: "login", mode: "scan" })).body.payload.requestId;
    return this;
  }
  async claim(exchange: Exchange): Promise<Json> {
    return this.post(await this.build(exchange).doc(this.wallet, "claim", { requestId: this.id }, { parent: this.id, real: true }));
  }
  async prove(exchange: Exchange, persona: TestKey): Promise<Json> {
    const b = this.build(exchange);
    const identify = await b.identify(persona, this.id, this.wallet.did, (await this.row()).matchNumber!, true);
    return this.post(await b.doc(this.wallet, "prove", { identify }, { real: true }));
  }
  grant(exchange: Exchange, persona: TestKey, step2: Json): Promise<Json> {
    return this.build(exchange).grant(persona, { requestId: this.id, sessionKey: this.browser.did, approverKey: this.wallet.did, origin: ORIGIN, step2, sessionEndsAt: now() + 600 }, true);
  }
  async respond(exchange: Exchange, grant: Json): Promise<Json> {
    return this.post(await this.build(exchange).doc(this.wallet, "respond", { grant }, { real: true }));
  }
  /** A request identified in `exchange`, and its step 2. */
  async identified(exchange: Exchange, persona: TestKey): Promise<Json> {
    await this.start();
    await this.claim(exchange);
    const step2 = await this.prove(exchange, persona);
    assert.equal(step2.payload.identifiedAs, PERSONA, JSON.stringify(step2));
    return step2;
  }
}

/** The grant `g` with another payload or purpose, signed again by `persona`. */
const resigned = (exchange: Exchange, persona: TestKey, payload: Json, purpose: "authentication" | "assertionMethod" = EXCHANGES[exchange].proofPurpose) =>
  new DocBuilder(SERVICE, now, exchange).doc(persona, "grant", payload, { purpose, real: true });

for (const [wallet, document, exchange, persona] of [
  ["0.2.0, and 0.3.0 and 0.3.1 at key level 1", LEVEL_1, "attested", KEY_0],
  ["0.3.0 and 0.3.1, key level 1, after a service that refused the first claim", LEVEL_1, "operational", KEY_0],
  ["0.3.0 and 0.3.1, key level 2", LEVEL_2, "operational", OPERATIONAL],
  ["0.3.0 and 0.3.1, key level 3", LEVEL_3, "operational", OPERATIONAL],
] as const) {
  test(`wallet ${wallet}: signs in, ${exchange}`, async () => {
    const s = await new SignIn(document).start();
    const { types, proofPurpose } = EXCHANGES[exchange];
    const step1 = await s.claim(exchange);
    const step2 = await s.prove(exchange, persona);
    const done = await s.respond(exchange, await s.grant(exchange, persona, step2));
    assert.equal(done.payload.status, "approved", JSON.stringify([done, s.audit]));
    for (const [answer, type] of [[step1, types.claim], [step2, types.prove], [done, types.respond]] as const) {
      assert.equal(answer.type, `${type}#response`);
      assert.equal(answer.recipient, s.wallet.did);
      assert.equal(await verifyProofs(answer, proofPurpose, serviceResolver, Date.now()), SERVICE, "the wallet's check of the service's proof");
    }
    const redeemed = await s.page("redeem", { requestId: s.id });
    assert.equal(redeemed.body.payload.subject, PERSONA, JSON.stringify(redeemed.body));
    assert.equal(redeemed.cookies.length, 1);
  });
}

test("an identity at key level 2 cannot approve in the older exchange, with either key", async () => {
  for (const signer of [ATTESTATION, OPERATIONAL]) {
    const s = new SignIn(LEVEL_2);
    const step2 = await s.identified("attested", OPERATIONAL);
    const out = await s.respond("attested", await s.grant("attested", signer, step2));
    assert.equal(out.payload.code, "auth/oob:notAuthorized");
    assert.equal((await s.row()).state, "declined");
  }
});

test("a grant/0.5 is signed for `authentication`, by an operational key", async () => {
  for (const [what, document, signer, purpose] of [
    ["the older purpose", LEVEL_1, KEY_0, "assertionMethod"],
    ["an attestation key", LEVEL_2, ATTESTATION, "authentication"],
    ["an attestation key that is listed for authentication too", { ...LEVEL_2, authentication: ["#op-0", "#att-0"] }, ATTESTATION, "authentication"],
  ] as const) {
    const s = new SignIn(document);
    const step2 = await s.identified("operational", document === LEVEL_1 ? KEY_0 : OPERATIONAL);
    const { payload } = await s.grant("operational", signer, step2);
    const out = await s.respond("operational", await resigned("operational", signer, payload, purpose));
    assert.equal(out.payload.code, "auth/oob:notAuthorized", what);
    assert.equal((await s.row()).state, "declined", what);
  }
});

test("a grant/0.5 is for this request's purpose, and complete", async () => {
  for (const [what, change, code] of [
    ["no purpose", { purpose: undefined }, "auth/oob:notAuthorized"],
    ["an unknown purpose", { purpose: "other" }, "auth/oob:notAuthorized"],
    ["no end", { sessionEndsAt: undefined }, "auth/oob:notAuthorized"],
    ["the scope of a device", { aclScope: {} }, "auth/oob:notAuthorized"],
    ["to enrol a device", { purpose: "deviceEnrol", sessionEndsAt: undefined, aclScope: {} }, "auth/oob/respond:contextMismatch"],
    ["a signing scope that was not offered", { signingScope: ["vtc/groups"] }, "auth/oob/respond:contextMismatch"],
    ["another step 2", { contextDigest: `z${"1".repeat(46)}` }, "auth/oob/respond:contextMismatch"],
  ] as const) {
    const s = new SignIn(LEVEL_2);
    const step2 = await s.identified("operational", OPERATIONAL);
    const payload = JSON.parse(JSON.stringify({ ...(await s.grant("operational", OPERATIONAL, step2)).payload, ...change }));
    const out = await s.respond("operational", await resigned("operational", OPERATIONAL, payload));
    assert.equal(out.payload.code, code, what);
    assert.equal((await s.row()).state, "declined", what);
  }
});

test("the exchange is fixed at the claim", async () => {
  for (const [claimed, other] of [["attested", "operational"], ["operational", "attested"]] as const) {
    const s = await new SignIn(LEVEL_1).start();
    await s.claim(claimed);
    assert.equal((await s.claim(other)).payload.code, "auth/oob/claim:alreadyClaimed");
    assert.equal((await s.prove(other, KEY_0)).payload.code, "auth/oob:notAuthorized");
    assert.equal((await s.row()).state, "declined");
  }
});

test("respond/0.5 does not answer prove/0.3, and no `respond` carries a grant of the other version", async () => {
  const s = new SignIn(LEVEL_1);
  const step2 = await s.identified("attested", KEY_0);
  assert.equal((await s.respond("operational", await s.grant("operational", KEY_0, step2))).payload.code, "auth/oob:notAuthorized");
  assert.equal((await s.row()).state, "declined");
  for (const [exchange, other] of [["attested", "operational"], ["operational", "attested"]] as const) {
    const t = new SignIn(LEVEL_1);
    const shown = await t.identified(exchange, KEY_0);
    assert.equal((await t.respond(exchange, await t.grant(other, KEY_0, shown))).payload.code, "auth/oob:notAuthorized");
    assert.equal((await t.row()).state, "declined");
  }
});

test("respond/0.3 after prove/0.6 is told the version to use, and the request stays", async () => {
  const s = new SignIn(LEVEL_1);
  const step2 = await s.identified("operational", KEY_0);
  const out = await s.respond("attested", await s.grant("attested", KEY_0, step2));
  assert.equal(out.payload.code, "unsupportedVersion");
  assert.ok(out.payload.message.includes(OPERATIONAL_TYPES.respond));
  assert.equal((await s.row()).state, "identified");
  assert.equal((await s.respond("operational", await s.grant("operational", KEY_0, step2))).payload.status, "approved");
});

test("a request claimed by an earlier release, whose row names no exchange, is finished in the older one", async () => {
  const s = await new SignIn(LEVEL_1).start();
  await s.claim("attested");
  const { exchange, ...row } = await s.row();
  assert.equal(exchange, "attested");
  assert.ok(await s.rig.requests.replace(s.id, row.rev, { ...row, rev: row.rev + 1 }));
  const step2 = await s.prove("attested", KEY_0);
  assert.equal((await s.respond("attested", await s.grant("attested", KEY_0, step2))).payload.status, "approved");
});

test("a cancel is answered with the proof of the request's exchange", async () => {
  for (const exchange of ["attested", "operational"] as const) {
    const s = await new SignIn(LEVEL_1).start();
    await s.claim(exchange);
    const out = await s.post(await s.build(exchange).doc(s.wallet, "cancel", { requestId: s.id }, { real: true }));
    assert.equal(out.type, `${TYPES.cancel}#response`);
    assert.equal(out.proof.proofPurpose, EXCHANGES[exchange].proofPurpose);
  }
});

test("a persona refused after it approved: the page is told why, the wallet is not", async () => {
  for (const exchange of ["attested", "operational"] as const) {
    let asked = 0;
    const s = new SignIn(LEVEL_1, { admits: async () => ++asked < 3 });
    const step2 = await s.identified(exchange, KEY_0);
    const out = await s.respond(exchange, await s.grant(exchange, KEY_0, step2));
    assert.equal(out.payload.code, "auth/oob:notAuthorized");
    assert.equal(out.payload.details, undefined);
    assert.equal((await s.page("redeem", { requestId: s.id })).body.payload.details.reason, "notAdmitted");
  }
});

test("which of an approver's keys may sign its decision", () => {
  const ok = (document: Json, id: string) => requireApproverMethod(document as DidDocument, `${PERSONA}#${id}`);
  const no = (document: Json, id: string, why: RegExp) => assert.throws(() => ok(document, id), why, JSON.stringify(document));
  const roles = (keyRoles: unknown, rest: Json = {}): Json => ({ id: PERSONA, keyRoles, ...rest });
  ok(LEVEL_1, "key-0");
  ok(LEVEL_2, "op-0");
  ok(LEVEL_3, "op-0");
  ok(roles({ operational: [{ id: "#op-0" }] }), "op-0");
  ok(roles({ authenticator: ["#passkey"] }), "key-0");
  ok(roles({ unknownRole: ["#x"] }), "key-0");
  ok(roles({}, { keyAssurance: { level: 3, recoveryCommitment: { threshold: 1, commitments: ["z1"] } }, keyRoles: { operational: ["#op-0"] } }), "op-0");
  no(LEVEL_2, "att-0", /operational/);
  no({ id: PERSONA, keyAssurance: { level: 2 } }, "key-0", /operational/);
  for (const role of ["attestation", "messaging", "update"]) no(roles({ [role]: ["#x"] }), "key-0", /operational/);
  no(roles({ authenticator: ["#passkey"] }), "passkey", /passkey/);
  no(roles({ authenticator: ["#op-0"], operational: ["#op-0"] }), "op-0", /passkey/);
  for (const bad of [null, [], "x", { operational: "#op-0" }, { operational: [1] }, { authenticator: {} }]) no(roles(bad), "op-0", /malformed keyRoles/);
  for (const bad of [null, 2, {}, { level: 0 }, { level: 4 }, { level: "2" }, { level: 2, other: 1 }, { level: 2, recoveryCommitment: "z" }, { level: 3, recoveryCommitment: 1 }, { level: 3, recoveryCommitment: { threshold: 1 } }]) {
    no({ id: PERSONA, keyAssurance: bad }, "key-0", /malformed keyAssurance/);
  }
});
