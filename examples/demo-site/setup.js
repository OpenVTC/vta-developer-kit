// The one file that picks the implementation. Step 1 runs the in-memory fake, with a simulated phone beside the page.
// Step 4 swaps this file for the real TypeScript library; app-core.js and main.js do not change.
import { createFake } from "/kit/fake.js";

export function createSetup() {
  const { client, provider } = createFake();
  return { client, vta: "did:web:vta.example.com", phone: provider };
}
