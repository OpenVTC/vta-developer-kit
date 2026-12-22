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
  // did:webs names a host like did:web: did:webs:<domain>[%3Aport][:path]:<aid>.
  assert.equal(didHost("did:webs:vta.example.com:EAbc"), "vta.example.com");
  assert.equal(didHost("did:webs:localhost%3A7676:EAbc"), "localhost:7676");
  // A method that is neither known to name a host nor known to name none is not a method without a host.
  assert.equal(didHost("did:example:vta"), null);
  assert.equal(didHost("did:scid:vh:2:abc"), null);
  assert.equal(didHost("did:scid:other:1:abc"), null);
  assert.equal(didHost("not a did"), null);
});

test("a DID that names a bad host is refused, one that names none is not", () => {
  for (const d of ["did:web:localhost", "did:web:example.com%3A8443", "did:web:127.0.0.1", "did:webvh:Qm:localhost", "did:web:", "did:scid:vh:1:abc?src=http%3A%2F%2F10.0.0.1%2F",
    // did:webs names a host: localhost, an internal address, a port, an empty host, a bad host are all refused.
    "did:webs:localhost:EAbc", "did:webs:localhost%3A7676:EAbc", "did:webs:10.0.0.1:EAbc", "did:webs:192.168.1.1%3A8443:EAbc",
    "did:webs:printer.local:EAbc", "did:webs:", "did:webs::EAbc",
    // A method not known to name no host is refused: unknown methods, and did:scid forms other than vh:1.
    "did:example:vta", "did:ethr:0xabc", "did:ion:abc", "did:scid:vh:2:abc?src=https%3A%2F%2Fvta.example.com%2F",
    "did:scid:other:1:abc", "did:scid:abc", "did:", "did:web", "did:webs"]) {
    assert.equal(didMeetsHostRules(d), false, d);
  }
  for (const ok of ["did:key:z6Mkabc", "did:peer:2.Ez6L", "did:web:vta.example.com", "did:webs:vta.example.com:EAbc", "did:webvh:Qm:vta.example.com"]) {
    assert.equal(didMeetsHostRules(ok), true, ok);
  }
});

test("every endpoint a document names is checked", () => {
  assert.equal(endpointMeetsHostRules("did:web:mediator.example.com"), true);
  assert.equal(endpointMeetsHostRules("did:web:localhost"), false);
  assert.equal(endpointMeetsHostRules("https://mediator.example.com/x"), true);
  assert.equal(endpointMeetsHostRules("https://mediator.example.com:8443/x"), false);
  assert.equal(endpointMeetsHostRules("https://user@mediator.example.com/x"), false);
  assert.equal(endpointMeetsHostRules("https://192.168.1.1/x"), false);
  // A mediator DID follows the same rule: did:webs on localhost, an unknown method and a did:scid other than vh:1 are refused.
  for (const m of ["did:webs:localhost:EAbc", "did:webs:10.0.0.1:EAbc", "did:example:mediator", "did:scid:vh:2:abc"]) {
    assert.equal(endpointMeetsHostRules(m), false, m);
  }
  assert.equal(endpointMeetsHostRules("did:peer:2.Ez6L"), true);
  assert.equal(endpointMeetsHostRules("did:webs:m.example.com:EAbc"), true);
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
