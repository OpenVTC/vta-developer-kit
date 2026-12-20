import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { HcpError } from "@vta-developer-kit/interface";

import { FetchCode, didPeer2Document, verifyProofFor } from "./helpers.js";
import { HANDED_OVER_LIFETIME_SECONDS } from "../src/index.js";
import { URI } from "../src/tasks.js";
import { GRANT_ID, OpenVta, TOKEN, createOfferRig, tspVia, SITE_MEDIATOR, VTA_MEDIATOR } from "../src/testing/index.js";

const VECTORS = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "..", "spec", "vectors");
const vector = JSON.parse(readFileSync(join(VECTORS, "hcp-fetch.json"), "utf8")) as {
  code: { createdAt: number; exp: number; label: string; link: string; linkFromSite: string; requestId: string; sitePeerDid: string };
  legB: Record<string, any>;
  handOver: Record<string, any>;
  ack: Record<string, any>;
};

test("the code is the Rust client's: the shared vector parses, and the same parts write the same link", () => {
  const v = vector.code;
  for (const [link, fromSite] of [[v.link, false], [v.linkFromSite, true]] as const) {
    const code = FetchCode.parse(link);
    assert.equal(code.siteDid, v.sitePeerDid);
    assert.equal(code.requestId, v.requestId);
    assert.equal(code.expiresAt, v.exp);
    assert.equal(code.label, v.label);
    assert.equal(code.fromSite, fromSite);
    const mine = FetchCode.create(v.sitePeerDid, v.label, v.createdAt * 1000, 600, fromSite, v.requestId);
    assert.equal(mine.link, link);
  }
  for (const bad of [
    v.link + "&_id=" + v.requestId, // a member twice
    v.link + "&_x=1", // an unknown member
    v.link.replace("/vti/flow/hcp-fetch/0.1", "/vti/flow/vta-ask/0.1"),
    v.link.replace("_from=did:peer", "_from=did:key"),
    v.link.replace(v.requestId, "short"),
    v.linkFromSite.replace("_c=site", "_c=app"),
    v.link.replace("https://link.trustoverip.org/t#", "https://example.org/t#"),
  ]) assert.throws(() => FetchCode.parse(bad), HcpError, bad);
  assert.throws(() => FetchCode.create("did:key:z6Mk", "x", 0, 60), HcpError);
});

test("the shared vector's request id is canonical base64url of 32 bytes, 43 characters", () => {
  const id = vector.code.requestId;
  assert.equal(id.length, 43);
  assert.equal(Buffer.from(id, "base64url").toString("base64url"), id, "decoding and encoding again gives the same text");
  assert.equal(FetchCode.parse(vector.code.link).requestId, id);
});

test("a request id is canonical base64url of 16 to 32 bytes: one spelling, 22 to 43 characters (VTI-LNK-033)", () => {
  const SITE = vector.code.sitePeerDid;
  const make = (id: string) => FetchCode.create(SITE, "", 0, 60, true, id);
  const parse = (id: string) => FetchCode.parse(vector.code.link.replace(vector.code.requestId, id));
  const stem = vector.code.requestId.slice(0, 42);
  // 43 characters: 2 unused bits, so the last character ends in 00 (A E I M Q U Y c g k o s w 0 4 8).
  for (const last of ["A", "E", "w", "8"]) {
    assert.equal(make(stem + last).requestId, stem + last);
    assert.equal(parse(stem + last).requestId, stem + last);
  }
  for (const last of ["B", "F", "G", "H", "_", "-"]) {
    assert.throws(() => make(stem + last), HcpError, stem + last);
    assert.throws(() => parse(stem + last), HcpError, stem + last);
  }
  // The old fixture's id: 42 characters, 4 unused bits, the last one set.
  assert.throws(() => make(stem.slice(0, 41) + "e"), HcpError);
  assert.throws(() => parse(stem.slice(0, 41) + "e"), HcpError);
  // 22 characters (16 bytes, 4 unused bits): the last is A, Q, g or w.
  const short = "u3Zq7Xb1Kc9VmT2pNw4Lr8".slice(0, 21);
  for (const [last, ok] of [["A", true], ["Q", true], ["g", true], ["w", true], ["B", false], ["R", false], ["h", false], ["-", false]] as const) {
    if (ok) assert.equal(make(short + last).requestId, short + last);
    else assert.throws(() => make(short + last), HcpError, short + last);
  }
  // 24 characters (18 bytes): no unused bits. 23 characters (17 bytes): 2 unused bits.
  assert.ok(make("u3Zq7Xb1Kc9VmT2pNw4Lr8H_"));
  assert.ok(make("u3Zq7Xb1Kc9VmT2pNw4Lr8A"));
  assert.throws(() => make("u3Zq7Xb1Kc9VmT2pNw4Lr8B"), HcpError);
  // Lengths no whole number of bytes produces, and anything over 32 bytes (44 characters and up).
  for (const n of [21, 25, 29, 33, 37, 41]) assert.throws(() => make("A".repeat(n)), HcpError, String(n));
  assert.ok(make("A".repeat(43)));
  for (const n of [44, 48, 64, 256]) {
    assert.throws(() => make("A".repeat(n)), HcpError, String(n));
    assert.throws(() => parse("A".repeat(n)), HcpError, String(n));
  }
});

test("a site's did:peer is read as the Rust client's signatures need: the vector's own signatures verify against its DID text", async () => {
  const site = vector.code.sitePeerDid;
  const resolve = async (d: string) => didPeer2Document(d) ?? assert.fail(`not a did:peer: ${d}`);
  assert.ok(await verifyProofFor(vector.ack as never, site, resolve), "the site's acknowledgement verifies as the site");
  const tampered = { ...vector.ack, payload: { grantId: "urn:uuid:00000000-0000-4000-8000-000000000000" } };
  assert.ok(!(await verifyProofFor(tampered as never, site, resolve)));
});

test("the hand-over is the site's signed request inside the site's signed response, for the VTA that fetched", async () => {
  const rig = await createOfferRig();
  const vta = new OpenVta(0x41);
  rig.reachable(vta, tspVia(VTA_MEDIATOR));
  const fetch = rig.fetch(vta);
  await rig.offer.handleInbound(fetch);
  const [answer] = rig.wire.sent as any[];
  const site = rig.offer.siteDid;
  const resolve = async (d: string) => didPeer2Document(d) ?? assert.fail("not a did:peer");
  assert.equal(answer.issuer, site);
  assert.equal(answer.threadId, fetch.threadId, "on the fetch's thread");
  assert.ok(await verifyProofFor(answer, site, resolve));
  assert.equal(answer.payload.request.issuer, site);
  assert.equal(answer.payload.request.recipient, vta.did);
  assert.ok(await verifyProofFor(answer.payload.request, site, resolve));
  assert.deepEqual(Object.keys(answer.payload), ["request"]);
  assert.equal(answer.payload.request.payload.access[0].categories[0], "travel_preferences");
  assert.equal(rig.connected.length, 1);
  assert.deepEqual(rig.connected[0], { vtaDid: vta.did, leg: "tsp", mediator: VTA_MEDIATOR });
  // The site's did:peer names the site's own mediator, not any VTA's.
  assert.equal((didPeer2Document(site)?.service?.[0] as { serviceEndpoint?: string }).serviceEndpoint, SITE_MEDIATOR);
  rig.offer.close();
});

test("a re-fetch by the VTA while the code is valid is answered again; after the code expires it is not; another id is refused", async () => {
  const rig = await createOfferRig({ lifetimeSeconds: 100 });
  const vta = new OpenVta(0x42);
  rig.reachable(vta, tspVia(VTA_MEDIATOR));
  await rig.offer.handleInbound(rig.fetch(vta));
  await rig.offer.handleInbound(rig.fetch(vta));
  assert.equal(rig.wire.sent.length, 2, "an answer may have been lost");
  assert.equal(rig.wire.sent[1]!.payload.request.threadId, rig.wire.sent[0]!.payload.request.threadId, "one thread for the offer");
  await rig.offer.handleInbound(rig.fetch(vta, { requestId: "AAAAAAAAAAAAAAAAAAAAAAAA" }));
  const refusal = rig.wire.sent[2]!;
  assert.equal(refusal.type, URI.error);
  assert.equal((refusal.payload as { code: string }).code, "permissionDenied");
  rig.clock.advance(101);
  const sent = rig.wire.sent.length;
  await rig.offer.handleInbound(rig.fetch(vta));
  assert.equal(rig.wire.sent.length, sent, "not answered once the code expired");
  assert.equal(rig.offer.status().state, "bound");
});

test("a failed fetch does not use the code up: a wire that cannot be opened leaves it open for the next VTA", async () => {
  let fail = true;
  const rig = await createOfferRig({
    override: {
      connect: () => {
        if (fail) throw new Error("no wire");
        return rig.wire;
      },
    },
  });
  const a = new OpenVta(0x43);
  const b = new OpenVta(0x44);
  rig.reachable(a, tspVia(VTA_MEDIATOR));
  rig.reachable(b, tspVia(VTA_MEDIATOR));
  await rig.offer.handleInbound(rig.fetch(a));
  assert.equal(rig.offer.boundVta, undefined);
  assert.equal(rig.wire.sent.length, 0);
  fail = false;
  await rig.offer.handleInbound(rig.fetch(b));
  assert.equal(rig.offer.boundVta, b.did);
});

test("a pushed grant is held unconfirmed, acknowledged once recorded, and repeated pushes are acknowledged again", async () => {
  const rig = await createOfferRig();
  const vta = new OpenVta(0x45);
  rig.reachable(vta, tspVia(VTA_MEDIATOR));
  await rig.offer.handleInbound(rig.fetch(vta));
  const push = rig.push(vta);
  await rig.offer.handleInbound(push);
  const arrived = rig.offer.arrived();
  assert.ok(arrived);
  assert.equal(arrived.vta, vta.did);
  assert.equal(arrived.confirmed, false);
  assert.equal(arrived.connection.state, "granted");
  assert.ok(!JSON.stringify(arrived).includes(TOKEN));
  assert.equal((rig.wire.sent.at(-1)!.payload as { grantId: string }).grantId, GRANT_ID);
  assert.equal(rig.wire.sent.at(-1)!.threadId, push.threadId, "the acknowledgement is on the push's thread");
  // The VTA pushes it again (a lost acknowledgement): acknowledged again; still one grant.
  await rig.offer.handleInbound(rig.push(vta));
  assert.equal(rig.wire.sent.at(-1)!.type, `${URI.issued}#response`);
  assert.equal(rig.offer.connections().length, 1);
  // A push for another thread answers no request of the site's: refused with a signed error, no grant taken.
  await rig.offer.handleInbound(vta.push(rig.offer.siteDid, "urn:uuid:other", rig.clock.now()));
  const refusal = rig.wire.sent.at(-1)!;
  assert.equal(refusal.type, URI.error);
  assert.equal(rig.offer.connections().length, 1);
  rig.offer.close();
});

test("the VTA's revocation notice ends the grant and is acknowledged", async () => {
  const rig = await createOfferRig();
  const vta = new OpenVta(0x46);
  rig.reachable(vta, tspVia(VTA_MEDIATOR));
  await rig.offer.handleInbound(rig.fetch(vta));
  await rig.offer.handleInbound(rig.push(vta));
  rig.offer.confirm();
  await rig.offer.handleInbound(vta.revocation(rig.offer.siteDid, rig.clock.now()));
  assert.deepEqual(rig.offer.status(), { state: "bound", vta: vta.did, grant: "ended", endedReason: "revoked" });
  assert.equal(rig.wire.sent.at(-1)!.type, `${URI.revoked}#response`);
  assert.throws(() => rig.offer.confirmed(), HcpError);
});

test("wait: returns the state when its time runs out, and wakes when a fetch and a push arrive", async () => {
  const rig = await createOfferRig();
  const vta = new OpenVta(0x47);
  rig.reachable(vta, tspVia(VTA_MEDIATOR));
  assert.equal((await rig.offer.wait(3)).state, "unfetched");
  await rig.offer.handleInbound(rig.fetch(vta));
  assert.deepEqual(await rig.offer.wait(2), { state: "bound", vta: vta.did, grant: "offered" });
  const waiting = rig.offer.wait(30);
  await rig.offer.handleInbound(rig.push(vta));
  assert.deepEqual(await waiting, { state: "bound", vta: vta.did, grant: "granted" });
  assert.ok(HANDED_OVER_LIFETIME_SECONDS > 300 + 300);
});

test("the inbox feeds the offer, and close stops it", async () => {
  const rig = await createOfferRig();
  rig.offer.close();
  assert.equal(rig.inbox.closed, true);
});

test("a fetch of the earlier version (the Rust client's pin) is taken and answered in its own version", async () => {
  const rig = await createOfferRig();
  const vta = new OpenVta(0x48);
  rig.reachable(vta, tspVia(VTA_MEDIATOR));
  await rig.offer.handleInbound(rig.fetch(vta, { type: URI.fetchRequestV01 }));
  assert.equal(rig.offer.boundVta, vta.did);
  assert.equal(rig.wire.sent[0]!.type, `${URI.fetchRequestV01}#response`);
  assert.notEqual(URI.fetchRequestV01, URI.fetchRequest);
});
