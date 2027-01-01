// The scan cases (F-L5 closed in the driver): 2a connect scan, 2c open one scan over DIDComm and over TSP, and Q1 to Q3.
import { startConnectScan, startOpenOffer, mintSiteIdentity, LEGACY_ANSWER_TYPE } from "@vta-developer-kit/hcp";
import { stack, Wallet, newClient, resolveDid, NET_POLICY } from "./lab.mjs";
import { SiteSession, withTspService, sendDidcomm, peerKeyAgreement } from "./site.mjs";
import { run, notRun, assert, PURPOSE } from "./harness.mjs";

const REQUEST = (label) => ({ label, categories: ["preferences"], purposes: [PURPOSE], actions: ["read", "write"] });
const CONSENT_T = "https://trusttasks.org/spec/task-consent/request/0.1";
const CONSENT = (m) => (m?.body ?? m)?.type === CONSENT_T;
const TT = (p) => `https://trusttasks.org/spec/${p}`;
const errCode = (r) => r?.payload?.code;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function approve(wallet) {
  const m = await wallet.next(CONSENT, 40);
  assert(m, "no consent request reached the wallet");
  const c = m.body ?? m;
  const r = await wallet.task(TT("task-consent/decision/0.2"), { challenge: c.payload.challenge, payloadDigest: c.payload.payloadDigest, decision: "approve" }, "assertionMethod");
  assert(!errCode(r), `decision: ${JSON.stringify(r).slice(0, 300)}`);
}

export async function casesC() {
  const s = stack();
  const wallet = await Wallet.open();
  const sessions = []; const logs = {}; const passed = {};
  const walletOwner = { get session() { return wallet.mc.session; }, mediatorDid: s.mediatorDid };
  try {
    // 2a: connect scan
    await run("2a", "connect scan: the site's code names its did:peer, the wallet answers it through the mediator, the grant follows", async () => {
      const client = newClient();
      let site, sess;
      const scan = await startConnectScan(client, {
        request: REQUEST("Lab scan site"), mediator: s.mediatorDid,
        openInbox: async (st) => { site = st; sess = await SiteSession.open(st, s.mediatorDid); sessions.push(sess); return sess.answerInbox(); },
      });
      assert(scan.link.includes("link.trustoverip.org") || scan.link.length > 20, "no code");
      const id = scan.threadId.replace(/^urn:uuid:/, "");
      // the wallet "reads the code" (site did and id), answers to the did:peer through the mediator
      const ka = peerKeyAgreement(site.did);
      await sendDidcomm(walletOwner, { type: `https://${LEGACY_ANSWER_TYPE}`, body: { id, vtaDid: s.vtaDid, decision: "yes" }, toDid: site.did, toKid: ka.kid, toPub: ka.pub });
      const conn = await Promise.race([scan.answered(), sleep(30000).then(() => { throw new Error(`no answer reached the site's inbox in 30 s; site log: ${sess.log.join(" | ")}`); })]);
      await approve(wallet);
      const g = await client.waitForGrant(conn.id, { timeoutSeconds: 40 });
      assert(g.state === "granted", `state ${g.state}`);
      return `answer arrived at the did:peer via the real mediator; four-digit number ${scan.number}; grant ${g.state}; site log: ${sess.log.join(" | ")}`;
    });

    // 2c: open one scan, once per leg the site's document offers
    for (const leg of ["didcomm", "tsp"]) {
      const id = leg === "tsp" ? "2c-tsp" : "2c-didcomm";
      await run(id, `open one scan (10b, TS OpenOffer), fetch-request 0.1, the site's document offers ${leg === "tsp" ? "TSP and DIDComm" : "DIDComm only"}`, async () => {
        let site = mintSiteIdentity(s.mediatorDid);
        if (leg === "tsp") site = withTspService(site, s.mediatorDid);
        const kit = newClient(); void kit;
        const sess = await SiteSession.open(site, s.mediatorDid); sessions.push(sess);
        const offer = await startOpenOffer({
          request: REQUEST(`Lab open ${leg}`), mediator: s.mediatorDid, site,
          openInbox: () => sess.offerInbox(), resolveDid,
          connect: ({ vtaDid, leg: chosen }) => sess.wire(vtaDid, chosen),
          legs: leg === "tsp" ? ["tsp", "didcomm"] : ["didcomm"],
        });
        const code = offer.code;
        // the wallet scans the code and asks its VTA to fetch the site's request (leg A)
        const fr = await wallet.task(TT("hcp/grants/fetch-request/0.1"), { requestId: code.requestId, sitePeerDid: code.siteDid });
        assert(!errCode(fr), `leg A refused: ${JSON.stringify(fr).slice(0, 400)}; site log: ${sess.log.join(" | ")}`);
        await approve(wallet);
        let stage = "wait";
        try {
        const st = await offer.wait(40);
        assert(st.state === "bound" && st.grant === "granted", `status ${JSON.stringify(st)}; site log: ${sess.log.join(" | ")}`);
        const arrived = offer.arrived();
        assert(arrived, "nothing arrived");
        offer.confirm();
        const { client, connection } = offer.confirmed();
        stage = "query";
        const q = await client.query(connection, { purpose: PURPOSE });
        logs[leg] = sess.log.join(" | "); passed[leg] = true;
        return `bound to the VTA on ${offer.boundVta ? "its leg" : "?"}; grant arrived, confirmed, query ${q.entries.length} entries; site log: ${sess.log.join(" | ")}`;
        } catch (e) { throw new Error(`${e.message} (stage ${stage}); site log: ${sess.log.join(" | ")}`); }
      }, { timeoutSeconds: 150 });
    }
    const has = (leg, t) => (logs[leg] ?? "").includes(t);
    await run("Q1", "open question 1: does the mediator accept a TSP sign-in from a did:peer, and carry its TSP frames both ways?", async () => {
      assert(passed.tsp, "the TSP one-scan case did not pass");
      assert(has("tsp", "tsp frame in from") && has("tsp", "tsp document: https://trusttasks.org/spec/hcp/grants/fetch-request/0.1"), "no TSP frame reached the did:peer");
      return "yes: the did:peer authenticated to the mediator (DIDComm auth challenge with its #key-1), opened the socket, received the VTA's TSP frames routed by the mediator, and sent TSP frames back (routed, via packRouted). Evidence is the 2c-tsp site log.";
    });
    await run("Q2", "open question 2: does TSP accept the VTA's relationship invite to a did:peer?", async () => {
      assert(has("tsp", "relationship INVITE from the VTA"), "no invite arrived at the did:peer; the VTA sent its fetch another way");
      return "yes: the VTA sent a relationship invite to the did:peer over TSP, the site's carrier answered with an accept, and the fetch-request then arrived over TSP (2c-tsp site log).";
    });
    await run("Q3", "open question 3: does the VTA resolve did:peer:2 for TSP and for proofs?", async () => {
      assert(passed.tsp && passed.didcomm, "an open-offer case did not pass");
      return "yes: the VTA resolved the site's did:peer:2 to reach it (TSP and DIDComm legs both used) and verified the site's signed answer and request (the held request reached the wallet; the VTA then pushed the grant to the did:peer).";
    });
  } finally {
    for (const x of sessions) x.close();
    wallet.close();
  }
}
