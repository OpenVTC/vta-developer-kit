// Ask a real VTA to share part of what it knows about a person. A server-side program: it holds the application's key.
//   node hcp.mjs <vta-did>            ask, wait for the person, show what arrived
//   node hcp.mjs                      after a restart: read again under the connection kept in ./hcp-state
//
//   HCP_CATEGORY       what to ask for (default travel_preferences; Tessero Keyring files notes under general_preferences)
//   HCP_ALLOW_PRIVATE  1 to reach a VTA and mediator on private addresses (a local lab), never otherwise
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createResolver } from "@openvtc/vti-didcomm-js";
import { HcpKitClient, RecordStore, SealKey, createIdentity, didcommConnector } from "@vta-developer-kit/hcp";

const PURPOSE = "https://purposes.example/travel-booking";
const CATEGORY = process.env.HCP_CATEGORY ?? "travel_preferences";
const netPolicy = process.env.HCP_ALLOW_PRIVATE === "1" ? { allowPrivate: true } : undefined;

// The application's identity and the key its stored grants are sealed under. Lose them and the person must approve again.
mkdirSync("hcp-state", { recursive: true, mode: 0o700 });
function kept(file) {
  if (!existsSync(file)) writeFileSync(file, randomBytes(32), { mode: 0o600 });
  return new Uint8Array(readFileSync(file));
}
const identity = createIdentity(kept("hcp-state/identity.seed"));
const records = RecordStore.file("hcp-state").withSealKey(new SealKey(kept("hcp-state/seal.key")));

const resolver = createResolver();
const client = new HcpKitClient({
  identity,
  records,
  legs: ["didcomm"],
  resolveDid: async (did) => (await resolver.resolve(did, netPolicy ? { netPolicy } : undefined)).didDocument,
  connect: didcommConnector({ identity, ...(netPolicy ? { netPolicy } : {}) }),
});

try {
  const vta = process.argv[2];
  let connection;
  if (vta) {
    connection = await client.requestAccess({
      target: { vta }, label: "Trip planner", categories: [CATEGORY], purposes: [PURPOSE], actions: ["read"],
    });
    // Show the number only to the person who started this request: some wallets ask for it before they approve.
    console.log(`Approve the request in your wallet.\nIf it asks for a number, type: ${connection.matchNumber}`);
    while (connection.state === "pending") connection = await client.waitForGrant(connection.id, { timeoutSeconds: 30 });
    writeFileSync("hcp-state/vta", vta); // which VTA to look under after a restart
  } else {
    if (!existsSync("hcp-state/vta")) throw new Error("no connection kept: run  node hcp.mjs <vta-did>");
    const restored = await client.restoreGrants(readFileSync("hcp-state/vta", "utf8"));
    connection = restored.find((c) => c.state === "granted");
    if (!connection) throw new Error("the connection has ended: run  node hcp.mjs <vta-did>  again");
  }
  const result = await client.query(connection.id, { category: CATEGORY, purpose: PURPOSE });
  console.log(JSON.stringify({ entries: result.entries.map((e) => e.value), displayOnly: result.displayOnly }, null, 1));
  // Ask the person whether what arrived is theirs before your application uses it; this example just says yes.
  client.confirm(connection.id);
  console.log("confirmed.");
} catch (e) {
  console.error(e.code ? `${e.code}: ${e.message}` : e.message);
  process.exitCode = 1;
}
process.exit();
