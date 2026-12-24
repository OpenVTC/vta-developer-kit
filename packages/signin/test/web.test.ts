/** The browser half: the Rust crate's assets, copied here, must stay byte-identical; and the shared pieces must agree. */
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { test } from "node:test";
import { OOB_TYPES, buildTriggerLink, jcsCanonicalize } from "@openvtc/rp-sdk";
import { TYPES } from "../src/index.js";
// @ts-expect-error plain JavaScript, no declarations
import { jcsCanonicalize as webJcs, triggerLink as webLink, OOB_TYPES as WEB_TYPES } from "../../web/signin.js";

const here = (p: string): URL => new URL(p, import.meta.url);
const ours = here("../../web/");
const crate = here("../../../../crates/vta-kit-signin/web/");

test("the browser half is byte-identical to the Rust crate's web/ (S9-3)", () => {
  const names = readdirSync(crate).sort();
  assert.deepEqual(readdirSync(ours).sort(), names, "the same files");
  for (const n of names) {
    assert.ok(readFileSync(new URL(n, ours)).equals(readFileSync(new URL(n, crate))), `${n} differs from crates/vta-kit-signin/web/${n}`);
  }
});

test("the page and the server speak the same task versions", () => {
  for (const t of ["request", "redeem"] as const) assert.equal(WEB_TYPES[t], TYPES[t]);
});

test("the JCS vectors hold for the browser's canonicaliser and for rp-sdk's", () => {
  const vectors = JSON.parse(readFileSync(new URL("jcs.vectors.json", ours), "utf8")) as { name: string; input: unknown; canonical: string }[];
  assert.ok(vectors.length > 0);
  for (const v of vectors) {
    assert.equal(webJcs(v.input), v.canonical, `web: ${v.name}`);
    assert.equal(jcsCanonicalize(v.input), v.canonical, `rp-sdk: ${v.name}`);
  }
});

test("the trigger link is the text the Rust service's QR carries, from the page and from rp-sdk", () => {
  const did = "did:webvh:QmSCID:signin.example.org";
  const want = `https://link.trustoverip.org/t#_from=${did}&_id=AAAAAAAAAAAAAAAAAAAAAA&_exp=1760000000&_type=/vti/flow/sign-in/0.1`;
  assert.equal(webLink("link.trustoverip.org", did, "AAAAAAAAAAAAAAAAAAAAAA", 1_760_000_000), want);
  assert.equal(
    buildTriggerLink({ from: did, requestId: "AAAAAAAAAAAAAAAAAAAAAA", exp: 1_760_000_000, nowSecs: 1_759_999_900 }),
    want,
  );
});

test("rp-sdk 0.4.0 serves auth/oob 0.1, so the kit's host carries its own state machine (S9-1)", () => {
  // If this fails, rp-sdk has moved to the served versions: adopt its OobSignInService (plan step 9) and drop host.ts's.
  assert.match(OOB_TYPES.request, /\/request\/0\.1$/);
  assert.match(TYPES.request, /\/request\/0\.2$/);
  assert.match(TYPES.prove, /\/prove\/0\.3$/);
  assert.match(TYPES.redeem, /\/redeem\/0\.2$/);
});
