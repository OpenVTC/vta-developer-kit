// Cases the lab could not run, each with the exact reason (read from the code, not assumed).
import { notRun } from "./harness.mjs";

export function casesB() {
  const noInbox = "packages/hcp has no mediator inbox for the site's did:peer (AnswerInbox is host-supplied; docs/assumptions.md S4-3, A10d-4; MediatorSession refuses an anoncrypt frame) and no TSP carrier over a mediator (src/connector.ts: 'the TSP leg over a mediator is not provided'). Both would have to be written in this driver first (lab/FINDINGS.md, F-L5); that is the next piece of work, not a property of the stack, which is up and carries DIDComm and advertises TSP.";
  notRun("2a", "connect scan: the site's code, the wallet reads it, the VTA's answer reaches the site's did:peer", `Needs the phone's scan; the wallet half could be stood in by the VTA's own wallet-side task, but the site's side needs an inbox. ${noInbox}`);
  notRun("2b", "known-VTA one scan (plan step 10a)", noInbox);
  notRun("2c", "open one scan (10b, the TypeScript OpenOffer)", noInbox);
  notRun("Q1", "open question 1: does the mediator accept a TSP sign-in from a did:peer?", noInbox);
  notRun("Q2", "open question 2: does the TSP relationship invite from the VTA reach a did:peer?", noInbox);
  notRun("Q3", "open question 3: does the VTA resolve did:peer:2 for TSP and for proofs?", noInbox);
  notRun("6", "the connect service and the Python example against the real VTA", "The service (Rust, vta-hcp-client) has no preload hook like this driver's: it would need to reach vta.hcplab.test:443, which rootless Docker here cannot publish (RootlessKit: cannot expose privileged port 443, ip_unprivileged_port_start is 1024), and to trust the front's CA. Fix: run it inside the lab Docker network (a container with the CA and the lab names), or set net.ipv4.ip_unprivileged_port_start=443 (needs root; not done). The service also needs its host-rule and egress switch for private names; none was found (F-L2). Its fake-VTA tests are not this check.");
}
