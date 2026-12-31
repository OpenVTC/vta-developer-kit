// Lab case 6 (lab/python-connect/run.sh): the connect service (a real build) and the Python example, each in a container
// on the lab network, against the lab's VTA and mediator. The stand-in wallet decides and revokes.
import { execFileSync, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import * as lab from "../node/lab.mjs";
import { matchNumber } from "../../packages/interface/dist/src/links.js";

const HERE = dirname(fileURLToPath(import.meta.url));
const KIT = resolve(HERE, "../..");
const LEG = process.env.LEG ?? "tsp";
const LAB_DIR = process.env.LAB_DIR;
const RUN = join(LAB_DIR, `case6-${LEG}`);
const BIN = resolve(process.env.VTA_KIT_BIN);
const SERVICE_IMAGE = process.env.SERVICE_IMAGE ?? "ubuntu:24.04";
const PYTHON_IMAGE = process.env.PYTHON_IMAGE ?? "python:3.11-slim";
const PURPOSE = "https://purposes.example/travel-booking";
const CATEGORY = "travel_preferences";
const TT = (p) => `https://trusttasks.org/spec/${p}`;
const isConsent = (m) => (m?.body?.type ?? m?.type) === TT("task-consent/request/0.1");
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

rmSync(RUN, { recursive: true, force: true });
for (const d of ["state", "app"]) mkdirSync(join(RUN, d), { recursive: true });
const secret = randomBytes(32).toString("base64");
const env = { ...process.env, VTA_KIT_CONNECT_SECRET: secret, VTA_CONNECT_SECRET: secret };
const docker = (...a) => execFileSync("docker", a, { env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
const serviceLog = () => execFileSync("sh", ["-c", "docker logs kitlab-connect 2>&1"], { encoding: "utf8" });
const listening = () => serviceLog().split("listening on").length - 1;
async function serviceUp(starts) {
  for (let i = 0; i < 80; i++) {
    if (listening() >= starts) return;
    await wait(250);
  }
  throw new Error(`the service did not start: ${serviceLog().slice(-800)}`);
}
const asMe = `${process.getuid()}:${process.getgid()}`;

/** A Python program of the application, in the service's network namespace (the service is loopback only). */
function python(script, args) {
  let output;
  const running = new Promise((done) => {
    // With the wheel installed in the image, mount only the example, so `vta_connect` is the installed one.
    const client = process.env.INSTALLED_CLIENT
      ? ["-v", `${KIT}/examples/python-connect/example.py:/ex/example.py:ro`]
      : ["-v", `${KIT}/examples/python-connect:/ex:ro`, "-e", "PYTHONPATH=/ex"];
    const p = spawn("docker", ["run", "--rm", "--network", "container:kitlab-connect", ...client,
      "-v", `${HERE}:/lab:ro`, "-v", `${RUN}/app:/app`, "-w", "/app", "-e", "VTA_CONNECT_URL=http://127.0.0.1:7878",
      "-e", "VTA_CONNECT_SECRET", "-e", "PYTHONDONTWRITEBYTECODE=1", PYTHON_IMAGE,
      "timeout", "150", "python3", script, ...args], { env });
    let out = "";
    p.stdout.on("data", (d) => (out += d));
    p.stderr.on("data", (d) => (out += d));
    p.on("close", (code) => done({ code, out: out.trim() }));
    output = () => out;
  });
  running.output = () => output();
  return running;
}
const example = (...args) => python("/ex/example.py", args);

const steps = [];
const step = (name, ok, what) => {
  steps.push({ name, ok, what });
  console.log(`${ok ? "PASS" : "FAIL"} 6-${LEG} ${name}: ${what}`);
  if (!ok) throw new Error(`${name} failed`);
};

const s = lab.stack();
let wallet;
/** The number each consent request had a program show, for the report. */
let numbers = 0;
/** Answer the next consent request, while the program that caused it runs. */
async function decide(decision, running) {
  const m = await Promise.race([wallet.next(isConsent, 45), running?.then(() => undefined) ?? new Promise(() => {})]);
  if (!m) throw new Error(`no consent request: ${running ? (await running).out : ""}`);
  const c = (m.body ?? m).payload;
  if (running) {
    // As Keyring does: the number from the consent request, against the one the application showed the person.
    const want = matchNumber((m.body ?? m).parentThreadId, c.requester);
    let shown;
    for (let i = 0; i < 40 && !(shown = running.output().match(/type: (\d{4})/)?.[1]); i++) await wait(250);
    if (shown !== want) throw new Error(`the application showed ${shown ?? "no number"}; the wallet would expect ${want}`);
    numbers++;
  }
  const r = await wallet.task(TT("task-consent/decision/0.2"), { challenge: c.challenge, payloadDigest: c.payloadDigest, decision }, "assertionMethod");
  if (r?.payload?.code) throw new Error(`decision refused: ${r.payload.code}`);
  return m.body ?? m;
}
const revokeAll = async () => {
  const list = await wallet.task(TT("hcp/grants/list/0.1"), {});
  let n = 0;
  for (const g of list.payload?.grants ?? []) {
    const r = await wallet.task(TT("hcp/grants/revoke/0.1"), { grantId: g.grantId ?? g.id });
    if (!r?.payload?.code) n++;
  }
  return n;
};

const started = Date.now();
try {
  wallet = await lab.Wallet.open();
  const context = await wallet.task(TT("vta/contexts/create/1.0"), { id: "general", name: "General" });
  if (context?.payload?.code) throw new Error(`context: ${context.payload.code}`);
  const sources = await wallet.task(TT("hcp/context-sources/set/0.1"), { sources: [{ contextId: "general", prefixes: [], defaultCategory: "general_preferences" }] });
  if (sources?.payload?.code) throw new Error(`context sources: ${sources.payload.code}`);
  // One entry for the example to read, written by the TypeScript client.
  const seeder = lab.newClient();
  const h = await seeder.requestAccess({ label: "Seeder", categories: [CATEGORY], purposes: [PURPOSE], actions: ["read", "write"], target: { vta: s.vtaDid } });
  await decide("approve");
  await seeder.waitForGrant(h.id, { timeoutSeconds: 40 });
  seeder.confirm(h.id);
  await seeder.createEntry(h.id, { category: CATEGORY, value: "Prefers aisle seats", purpose: PURPOSE, idempotencyKey: "seed1" });
  await seeder.relinquish(h.id);
  seeder.close();

  docker("run", "-d", "--name", "kitlab-connect", "--user", asMe, "--network", "hcplab_lab", "-v", `${dirname(BIN)}:/bin-kit:ro`,
    "-v", `${RUN}/state:/state`, "-v", `${LAB_DIR}/ca:/lab-ca:ro`, "-e", "SSL_CERT_FILE=/lab-ca/root.crt", "-e", "VTA_KIT_CONNECT_SECRET",
    "-e", "RUST_LOG=info", SERVICE_IMAGE, `/bin-kit/${BIN.split("/").pop()}`, "--app-name", "Trip planner", "--state-dir", "/state");
  await serviceUp(1);

  let run = example("connect", s.vtaDid);
  await decide("approve", run);
  let r = await run;
  step("request and approve", r.code === 0 && r.out.includes('"displayOnly": true'), r.out.slice(0, 200));
  step("transport", serviceLog().includes(`transport="${LEG}"`) || serviceLog().replace(/\x1b\[[0-9;]*m/g, "").includes(`transport="${LEG}"`), `the service connected over ${LEG}`);
  r = await example("confirm");
  step("confirm", r.code === 0 && r.out.includes('"confirmed": true'), "confirmed");
  r = await example("show");
  step("query", r.code === 0 && r.out.includes("Prefers aisle seats") && r.out.includes('"displayOnly": false'), "the seeded entry");

  docker("restart", "kitlab-connect");
  await serviceUp(2);
  r = await example("show");
  step("restart", r.code === 0 && r.out.includes("Prefers aisle seats") && r.out.includes('"displayOnly": false'), "the same connection, no new request");

  const revoked = await revokeAll();
  await wait(5000);
  r = await example("show");
  step("revoke", revoked === 1 && r.code === 1 && r.out.includes("revoked"), `revoked ${revoked}; ${r.out}`);

  run = example("connect", s.vtaDid);
  await decide("deny", run);
  r = await run;
  step("decline", r.code === 1 && /^declined:/m.test(r.out), r.out);

  run = python("/lab/write.py", [s.vtaDid]);
  await decide("approve", run);
  r = await run;
  let w = {};
  try { w = JSON.parse(r.out.split("\n").at(-1)); } catch {}
  step("create and revise", r.code === 0 && w.sameEntryForOneKey && w.revised > w.created && w.queried?.[0] === "Aisle seat on night flights", r.out.slice(0, 300));

  run = example("connect", s.vtaDid);
  await decide("approve", run);
  await run;
  await example("confirm");
  step("match number", numbers === 4, `the application showed the number the wallet computes, ${numbers} of 4 requests`);
  docker("stop", "kitlab-connect");
  const whileDown = await revokeAll();
  docker("start", "kitlab-connect");
  await serviceUp(3);
  await wait(3000);
  r = await example("show");
  step("revoke while the service is down", whileDown === 1 && r.code === 1 && r.out.includes("revoked"), `revoked ${whileDown}; ${r.out}`);

  // A grant to keep: approved, then elected by the wallet (hcp/grants/elect). The service keeps no token for it, so what
  // it reads after a restart came through a renewal with the client's key.
  const keep = (...a) => python("/lab/keep.py", a);
  run = keep("ask", s.vtaDid);
  const consent = await decide("approve", run); // also checks the number shown for a grant to keep
  const elected = await wallet.task(TT("hcp/grants/elect/0.1"), { requestThreadId: consent.parentThreadId, grantType: "persistent", modality: "graphical" });
  if (elected?.payload?.code) throw new Error(`election refused: ${elected.payload.code}`);
  r = await run;
  step("keep: approve and elect", r.code === 0 && r.out.includes('"persistent": true') && r.out.includes('"expiresAt": null'), r.out.slice(0, 300));
  docker("restart", "kitlab-connect");
  await serviceUp(4);
  r = await keep("check");
  step("keep: renewed after a restart", r.code === 0 && r.out.includes('"persistent": true') && r.out.includes('"renewed": true') && r.out.includes("Prefers aisle seats"), r.out.slice(0, 300));
  const kept = await revokeAll();
  await wait(5000);
  r = await keep("check");
  step("keep: revoke", kept === 1 && r.code === 1 && r.out.includes("revoked"), `revoked ${kept}; ${r.out}`);
} catch (e) {
  if (!steps.some((x) => !x.ok)) {
    steps.push({ name: "stopped", ok: false, what: String(e?.message ?? e).slice(0, 600) });
    console.log(`FAIL 6-${LEG} stopped: ${String(e?.message ?? e).slice(0, 600)}`);
  }
} finally {
  try {
    writeFileSync(join(RUN, "service.log"), serviceLog());
    docker("rm", "-f", "kitlab-connect");
  } catch {}
  wallet?.close();
}

const failed = steps.filter((x) => !x.ok);
const row = {
  id: `6-${LEG}`,
  title: `the connect service and the Python example against the real VTA, over ${LEG === "tsp" ? "TSP" : "DIDComm"}`,
  status: failed.length || !steps.length ? "fail" : "pass",
  detail: steps.map((x) => `${x.name}: ${x.ok ? "pass" : "FAIL " + x.what}`).join("; ") + (process.env.BINARY_ID ? ` [${process.env.BINARY_ID}]` : ""),
  seconds: Math.round((Date.now() - started) / 100) / 10,
};
const out = process.env.OUT;
const rows = existsSync(out) ? JSON.parse(readFileSync(out, "utf8")).filter((x) => x.id !== row.id) : [];
writeFileSync(out, JSON.stringify([...rows, row], null, 2));
process.exit(row.status === "pass" ? 0 : 1);
