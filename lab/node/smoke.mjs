import { stack, Wallet, newClient } from "./lab.mjs";
const s = stack();
console.log("vta", s.vtaDid, "\nmediator", s.mediatorDid);
const w = await Wallet.open();
console.log("wallet connected", w.did);
const r = await w.task("https://trusttasks.org/spec/hcp/management-client/get/0.1", {});
console.log(JSON.stringify(r).slice(0, 600));
w.close();
