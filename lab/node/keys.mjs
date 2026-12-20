// A did:key (Ed25519) for the lab's stand-in wallet (the VTA's admin). Prints JSON: { did, seedHex }.
import { randomBytes } from "node:crypto";
import { ed25519 } from "@noble/curves/ed25519.js";

const B58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
export function base58(bytes) {
  let n = 0n;
  for (const b of bytes) n = (n << 8n) | BigInt(b);
  let s = "";
  while (n > 0n) { s = B58[Number(n % 58n)] + s; n /= 58n; }
  for (const b of bytes) { if (b === 0) s = "1" + s; else break; }
  return s;
}
export function didKeyOf(pub) {
  return "did:key:z" + base58(new Uint8Array([0xed, 0x01, ...pub]));
}
export function newKey(seed = randomBytes(32)) {
  const pub = ed25519.getPublicKey(seed);
  return { seed, pub, did: didKeyOf(pub) };
}
if (import.meta.url === `file://${process.argv[1]}`) {
  const k = newKey();
  console.log(JSON.stringify({ did: k.did, seedHex: Buffer.from(k.seed).toString("hex") }));
}
