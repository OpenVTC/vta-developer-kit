import assert from "node:assert/strict";
import test from "node:test";

import { assertContactable, didHost, didMeetsHostRules, endpointMeetsHostRules, meetsHostRules } from "../src/index.js";

test("hosts that meet VTI-LNK-060", () => {
  for (const h of ["vta.example.com", "a.b", "xn--bcher-kva.example", "mediator-1.example.org", "a".repeat(63) + ".example"]) {
    assert.equal(meetsHostRules(h), true, h);
  }
});

test("hosts that break VTI-LNK-060", () => {
  const bad = [
    "localhost", "foo.localhost", "printer.local", "x.home.arpa", "home.arpa", "single", "example.com.", "Example.com", "-a.example.com",
    "a-.example.com", "a..example.com", "", "127.0.0.1", "10.0.0.1", "0x7f.1", "0x7f000001", "2130706433", "1.2.3", "[::1]", "::1",
    "a.b:8443", "exa_mple.com", "a".repeat(64) + ".example", ("a".repeat(60) + ".").repeat(5) + "com", "example.123", "ex ample.com",
  ];
  for (const h of bad) assert.equal(meetsHostRules(h), false, JSON.stringify(h));
});

test("the host a DID names", () => {
  assert.equal(didHost("did:web:vta.example.com"), "vta.example.com");
  assert.equal(didHost("did:web:example.com%3A8443"), "example.com:8443");
  assert.equal(didHost("did:webvh:QmScid:vta.example.com:path"), "vta.example.com");
  assert.equal(didHost("did:scid:vh:1:abc?src=https%3A%2F%2Fvta.example.com%2Fx"), "vta.example.com");
  assert.equal(didHost("did:scid:vh:1:abc"), null);
  assert.equal(didHost("did:key:z6Mkabc"), undefined);
  assert.equal(didHost("did:peer:2.Ez6L"), undefined);
  assert.equal(didHost("not a did"), null);
});

test("a DID that names a bad host is refused, one that names none is not", () => {
  for (const d of ["did:web:localhost", "did:web:example.com%3A8443", "did:web:127.0.0.1", "did:webvh:Qm:localhost", "did:web:", "did:scid:vh:1:abc?src=http%3A%2F%2F10.0.0.1%2F"]) {
    assert.equal(didMeetsHostRules(d), false, d);
  }
  assert.equal(didMeetsHostRules("did:example:vta"), true);
  assert.equal(didMeetsHostRules("did:web:vta.example.com"), true);
});

test("every endpoint a document names is checked", () => {
  assert.equal(endpointMeetsHostRules("did:web:mediator.example.com"), true);
  assert.equal(endpointMeetsHostRules("did:web:localhost"), false);
  assert.equal(endpointMeetsHostRules("https://mediator.example.com/x"), true);
  assert.equal(endpointMeetsHostRules("https://mediator.example.com:8443/x"), false);
  assert.equal(endpointMeetsHostRules("https://user@mediator.example.com/x"), false);
  assert.equal(endpointMeetsHostRules("https://192.168.1.1/x"), false);
  const doc = { service: [{ type: "DIDCommMessaging", serviceEndpoint: [{ uri: "did:web:localhost" }] }] };
  assert.throws(() => assertContactable("did:web:vta.example.com", doc));
  assert.doesNotThrow(() => assertContactable("did:web:vta.example.com", { service: [{ type: "TSPTransport", serviceEndpoint: "did:web:m.example.com" }] }));
  // The error names no host.
  try {
    assertContactable("did:web:localhost");
    assert.fail();
  } catch (e) {
    assert.doesNotMatch(String(e), /localhost/);
  }
});
