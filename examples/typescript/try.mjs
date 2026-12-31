// The HCP interface with no VTA, phone or network: a fake VTA in this process, and this program plays the person.
//   node try.mjs
import { createKit } from "@vta-developer-kit/hcp/testing";

const PURPOSE = "https://purposes.example/travel-booking";
const CATEGORY = "travel_preferences";

const { client, provider, vta } = createKit();
const asked = await client.requestAccess({
  target: { vta: vta.did }, label: "Trip planner", categories: [CATEGORY], purposes: [PURPOSE], actions: ["read"],
});
console.log(`asked: ${asked.state}, the person would see the number ${asked.matchNumber}`);

provider.decide(asked.id, "approve"); // the fake person; a real one decides in their wallet
let connection = asked;
while (connection.state === "pending") {
  provider.advance(5); // the fake VTA's clock; with a real VTA just call waitForGrant again
  connection = await client.waitForGrant(asked.id, { timeoutSeconds: 1 });
}

const arrived = await client.query(connection.id, { category: CATEGORY, purpose: PURPOSE });
console.log("arrived (display only until confirmed):", arrived.entries.map((e) => e.value));
client.confirm(connection.id);

provider.revoke(connection.id);
// The first call after a revocation finds it out (`invalid-token`); from then on the connection says `revoked`.
for (let call = 0; call < 2; call += 1) {
  await client.query(connection.id, { purpose: PURPOSE }).catch((e) => console.log(`after the person revokes: ${e.code}`));
}
