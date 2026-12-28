import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

// The page imports /kit/fake.js from the interface package's build. `npm install` does not build it, so without this
// `npm start` on a fresh clone serves a page whose buttons do nothing.
test("npm start builds the interface package first", () => {
  const { scripts } = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
  assert.match(scripts.prestart ?? "", /npm run build --workspace @vta-developer-kit\/interface/);
});
