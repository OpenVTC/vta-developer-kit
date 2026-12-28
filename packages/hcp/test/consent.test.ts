import assert from "node:assert/strict";
import test from "node:test";

import { requestPayload } from "../src/client.js";
import { PURPOSE } from "../src/testing/index.js";

const REQUEST = { label: "Trip planner", categories: ["travel_preferences"], purposes: [PURPOSE], actions: ["read" as const] };
const description = (p: Record<string, unknown>) => (p.access as { purposes: { description: string }[] }[])[0]!.purposes[0]!.description;

test("a purpose's description and the requesting party are sent", () => {
  const requestingParty = { type: "organization" as const, id: "urn:example:school", name: "A School" };
  const p = requestPayload({ ...REQUEST, purposeDescriptions: { [PURPOSE]: "Fill the enrolment form" }, requestingParty });
  assert.equal(description(p), "Fill the enrolment form");
  assert.deepEqual(p.requestingParty, requestingParty);
});

test("without them the code is the description and no party is named", () => {
  const p = requestPayload(REQUEST);
  assert.equal(description(p), PURPOSE);
  assert.equal("requestingParty" in p, false);
});

test("a description for a purpose not asked for, an empty one or a bad party is malformed", () => {
  for (const extra of [
    { purposeDescriptions: { "https://purposes.example/other": "x" } },
    { purposeDescriptions: { [PURPOSE]: "" } },
    { requestingParty: { type: "robot", id: "x" } },
    { requestingParty: { type: "person", id: "" } },
  ]) {
    assert.throws(() => requestPayload({ ...REQUEST, ...extra } as never), { code: "malformed-request" });
  }
});
