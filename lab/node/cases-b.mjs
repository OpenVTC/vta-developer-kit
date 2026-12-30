// Cases the lab could not run, each with the exact reason (read from the code, not assumed).
import { notRun } from "./harness.mjs";

export function casesB() {
  const _unused = "packages/hcp has no mediator inbox for the site's did:peer (AnswerInbox is host-supplied; docs/assumptions.md S4-3, A10d-4; MediatorSession refuses an anoncrypt frame) and no TSP carrier over a mediator (src/connector.ts: 'the TSP leg over a mediator is not provided'). Both would have to be written in this driver first (lab/FINDINGS.md, F-L5); that is the next piece of work, not a property of the stack, which is up and carries DIDComm and advertises TSP.";
  notRun("2b", "known-VTA one scan (plan step 10a)", "The TypeScript library has no known-VTA variant: step 10d built only the open offer (docs/assumptions.md, step 10d); 10a is the Rust `offer_by_code` with `mint_site_for(vta_did)`. The open offer (2c) runs the same fetch and hand-over without the address question. Not run in TypeScript.");
  notRun("2c-v02", "open one scan with fetch-request 0.2 (VTI #3261, 4,096-character DIDs)", "The pinned image serves fetch-request 0.1 only (F-L4); the 0.1 path is what 2c-didcomm and 2c-tsp ran. The 0.2 path needs a VTA newer than 0faeda7d.");
}
