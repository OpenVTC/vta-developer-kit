// The same demo on the real client: only this setup file differs from `setup.js` (app-core.js, main.js, index.html and
// serve.mjs are untouched). The real client uses Node's crypto, so this runs headless, under Node: against a local fake
// VTA with a simulated phone beside it, over real sealed TSP frames. It talks to no real VTA, mediator or phone.
import { createKit } from "@vta-developer-kit/hcp/testing";

export function createSetup() {
  const { client, provider, vta } = createKit({ leg: "tsp" });
  return { client, vta: vta.did, phone: provider };
}
