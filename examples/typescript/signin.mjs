// The wiring of `@vta-developer-kit/signin` in a plain Node server: the sign-in page, its code, and who is signed in.
//   node signin.mjs        then open http://127.0.0.1:8080/signin
//
// No wallet can complete a sign-in against this: a wallet must resolve the service's DID, so a real service needs a
// did:webvh published over HTTPS (with `didDocument(...)`) and `publicUrl` set to its https address. For OpenID Connect
// sign-in instead, see oidc.mjs.
import { randomBytes } from "node:crypto";
import { createServer } from "node:http";
import {
  Door, MemoryAcceptedIds, MemoryRequestStore, MemoryStore, OobHost, RealCrypto,
} from "@vta-developer-kit/signin";

const port = Number(process.env.PORT ?? 8080);
const publicUrl = process.env.PUBLIC_URL ?? `http://127.0.0.1:${port}`;
const serviceDid = process.env.SERVICE_DID ?? "did:webvh:example:signin.example.org";
// The service's signing key. A real service keeps it: its DID document publishes the public half.
const seed = randomBytes(32);

// The memory stores lose every session on restart and serve one process only.
const host = new OobHost({
  settings: { serviceDid, serviceName: "Example Service", publicUrl },
  requests: new MemoryRequestStore(),
  accepted: new MemoryAcceptedIds(),
  store: new MemoryStore(),
  crypto: new RealCrypto({ serviceDid, seed }),
});
const door = new Door(host);
createServer(door.listener()).listen(port, "127.0.0.1", () => console.log(`${publicUrl}/signin`));
