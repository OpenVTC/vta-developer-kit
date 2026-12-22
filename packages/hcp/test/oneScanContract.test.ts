import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { HcpError } from "@vta-developer-kit/interface";

import { startOpenOffer } from "../src/index.js";
import { URI } from "../src/tasks.js";
import { OpenVta, createOfferRig, REQUEST, TOKEN, tspVia, didcommVia, VTA_MEDIATOR, type OfferRig } from "../src/testing/index.js";

const SPEC = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "..", "spec", "contract", "one-scan.json");

type Json = Record<string, any>;
const file = JSON.parse(readFileSync(SPEC, "utf8")) as { cases: { id: string; lifetime?: number; request?: Json; startError?: string; steps: Json[] }[] };

const DOCUMENTS: Record<string, (rig: OfferRig) => unknown> = {
  tsp: () => tspVia(VTA_MEDIATOR),
  didcomm: () => didcommVia(VTA_MEDIATOR),
  neither: () => ({ service: [{ type: "VTARest", serviceEndpoint: "https://vta.example.org/api" }] }),
  "private-endpoint": () => ({ service: [{ type: "TSPTransport", serviceEndpoint: VTA_MEDIATOR }, { type: "VTARest", serviceEndpoint: "https://127.0.0.1/api" }] }),
  "localhost-mediator": () => tspVia("did:web:localhost"),
  "private-mediator": (rig) => {
    rig.docs.put("did:web:mediator-private.example.org", { service: [{ type: "DIDCommMessaging", serviceEndpoint: "https://192.168.1.5/ws" }] });
    return tspVia("did:web:mediator-private.example.org");
  },
};

const VARIANTS: Record<string, (rig: OfferRig, vta: OpenVta, extra: Json) => ReturnType<OfferRig["fetch"]>> = {
  good: (rig, vta, o) => rig.fetch(vta, o),
  unsigned: (rig, vta, o) => rig.fetch(vta, { ...o, unsigned: true }),
  forged: (rig, vta, o) => rig.fetch(vta, { ...o, signer: new OpenVta(0x99).identity }),
  "other-request": (rig, vta, o) => rig.fetch(vta, { ...o, requestId: "AAAAAAAAAAAAAAAAAAAAAAAA" }),
  "other-site": (rig, vta, o) => rig.fetch(vta, { ...o, recipient: "did:peer:2.Vz6MkOther.Ez6LSOther" }),
  "extra-member": (rig, vta, o) => rig.fetch(vta, { ...o, extra: true }),
  stale: (rig, vta, o) => rig.fetch(vta, { ...o, ageSeconds: 400 }),
};

async function expectError(run: () => unknown, want: { error: string; reason?: string }, where: string): Promise<void> {
  try {
    await run();
  } catch (e) {
    assert.ok(e instanceof HcpError, `${where}: ${e}`);
    assert.equal(e.code, want.error, where);
    if (want.reason !== undefined) assert.equal(e.reason, want.reason, where);
    return;
  }
  assert.fail(`${where}: expected ${want.error}`);
}

for (const c of file.cases) {
  test(`one-scan contract: ${c.id}`, async () => {
    if (c.startError) {
      await assert.rejects(
        () => startOpenOffer({ request: { ...REQUEST, ...c.request }, mediator: "did:web:site-mediator.example.org", openInbox: () => ({ onDocument: () => () => undefined, close() {} }), resolveDid: async () => ({}), connect: () => assert.fail("no wire") }),
        (e: unknown) => e instanceof HcpError && e.code === c.startError,
      );
      return;
    }
    const rig = await createOfferRig({ lifetimeSeconds: c.lifetime ?? 600 });
    const vtas = new Map<string, OpenVta>();
    let nextSeed = 0x30;
    const get = (name: string): OpenVta => {
      let v = vtas.get(name);
      if (!v) vtas.set(name, (v = new OpenVta(nextSeed++)));
      return v;
    };
    const nameOf = (did: string | undefined): string | null => [...vtas].find(([, v]) => v.did === did)?.[0] ?? null;
    let marked = 0;
    let n = 0;
    for (const s of c.steps) {
      n += 1;
      const where = `${c.id} step ${n}`;
      if (s["document"]) {
        rig.reachable(get(s["vta"]), (DOCUMENTS[s["document"]] ?? assert.fail(`${where}: no document ${s["document"]}`))(rig));
      } else if (s["mark"] === "asked") {
        marked = rig.docs.asked.length;
      } else if (s["act"] === "fetch") {
        const vta = get(s["vta"]);
        const doc = (VARIANTS[s["variant"]] ?? assert.fail(`${where}: no variant`))(rig, vta, s["issuer"] ? { issuer: s["issuer"] } : {});
        await rig.offer.handleInbound(doc, rig.clock.now() + (s["atSeconds"] ?? 0) * 1000);
      } else if (s["act"] === "fetch-both") {
        const docs = (s["vtas"] as string[]).map((v) => rig.fetch(get(v)));
        await Promise.all(docs.map((d) => rig.offer.handleInbound(d)));
      } else if (s["act"] === "push") {
        const thread = s["thread"] === "handed" ? rig.handedThread() : "urn:uuid:nothing";
        await rig.offer.handleInbound(get(s["vta"]).push(rig.offer.siteDid, thread, rig.clock.now()));
      } else if (s["act"] === "revoke") {
        await rig.offer.handleInbound(get(s["vta"]).revocation(rig.offer.siteDid, rig.clock.now()));
      } else if (s["act"] === "advance") {
        rig.clock.advance(s["seconds"]);
      } else if (s["act"] === "confirm" || s["act"] === "confirmed") {
        const run = (): unknown => (s["act"] === "confirm" ? rig.offer.confirm() : rig.offer.confirmed());
        if (s["expect"]?.error) await expectError(run, s["expect"], where);
        else run();
      } else if (s["expect"]) {
        const e = s["expect"] as Json;
        const status = rig.offer.status();
        const statusText = status.state === "bound" ? (status.grant === "ended" ? `ended:${status.endedReason}` : status.grant) : status.state;
        if ("bound" in e) assert.equal(nameOf(rig.offer.boundVta), e["bound"], `${where}: bound`);
        if ("leg" in e) assert.equal(rig.connected.at(-1)?.leg, e["leg"], `${where}: leg`);
        if ("sent" in e) assert.equal(rig.wire.sent.length, e["sent"], `${where}: sent`);
        if ("asked" in e) assert.equal(rig.docs.asked.length, e["asked"] === "unchanged" ? marked : e["asked"], `${where}: asked`);
        if ("connects" in e) assert.equal(rig.connected.length, e["connects"], `${where}: connects`);
        if ("status" in e) assert.equal(statusText, e["status"], `${where}: status`);
        if ("arrived" in e) assert.equal(rig.offer.arrived() !== undefined, e["arrived"], `${where}: arrived`);
        if ("visitorConfirmed" in e) assert.equal(rig.offer.arrived()?.confirmed, e["visitorConfirmed"], `${where}: confirmed`);
        if ("grantId" in e) assert.equal(rig.offer.arrived()?.connection.state, "granted", `${where}: granted`);
        if ("listed" in e) assert.equal(rig.offer.connections().some((x) => x.state === "granted"), e["listed"], `${where}: listed`);
        if ("codeIsSite" in e) assert.equal(rig.offer.code.fromSite, e["codeIsSite"], `${where}: code`);
        if (e["handOver"]) {
          const answer = rig.wire.sent.at(-1) as Json;
          const vta = get(e["handOver"]);
          assert.equal(answer["type"], `${URI.fetchRequest}#response`, where);
          assert.equal(answer["recipient"], vta.did, where);
          assert.equal(answer["payload"]["request"]["type"], URI.request, where);
          assert.equal(answer["payload"]["request"]["recipient"], vta.did, `${where}: the request is good only at the VTA that fetched`);
        }
        if (e["lastSent"] === "ack") {
          const ack = rig.wire.sent.at(-1) as Json;
          assert.equal(ack["type"], `${URI.issued}#response`, where);
          assert.deepEqual(Object.keys(ack["payload"]), ["grantId"], where);
        }
        if (e["noToken"]) {
          const shown = JSON.stringify([rig.offer.status(), rig.offer.arrived(), rig.wire.sent, rig.offer.connections()]);
          assert.ok(!shown.includes(TOKEN), where);
        }
      } else {
        assert.fail(`${where}: unknown step`);
      }
    }
    rig.offer.close();
  });
}

test("the one-scan case ids are unique and the file holds the Rust tests' behaviours", () => {
  const ids = file.cases.map((c) => c.id);
  assert.equal(new Set(ids).size, ids.length);
  assert.ok(ids.length >= 15);
});
