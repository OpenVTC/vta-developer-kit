import { createVisit } from "./app-core.js";
import { createSetup } from "./setup.js";

const { client, vta, phone } = createSetup();
const $ = (id) => document.getElementById(id);
const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);

function render(s) {
  $("phase").textContent = s.phase;
  const arrived = s.phase === "review" ? s.arrived : s.used;
  $("entries").innerHTML = arrived.map((e) => `<li>${esc(e.value)}</li>`).join("") || "<li class=empty>nothing yet</li>";
  // Shown while the request is open: some wallets ask for it before the person can approve.
  const number = s.phase === "waiting" ? s.connection?.matchNumber : undefined;
  $("number").hidden = !number;
  $("match-number").textContent = number ?? "";
  $("review").hidden = s.phase !== "review";
  $("use").hidden = s.phase !== "connected";
  $("connect").disabled = s.phase !== "idle" && s.phase !== "ended";
  $("status").textContent =
    s.error ? `Something went wrong: ${s.error.message}` : s.note || { idle: "Not connected.", waiting: "Waiting for your approval on your phone.", review: "Check what arrived.", connected: "Connected." }[s.phase] || "";
  $("log").textContent = s.log.join("\n");
  const phoneOpen = s.phase === "waiting";
  for (const id of ["approve", "decline", "wrong"]) $(id).disabled = !phoneOpen;
  for (const id of ["revoke", "later"]) $(id).disabled = !s.connection || s.phase === "idle";
}

let visit;
function fresh() {
  visit = createVisit({ client, vta, onChange: render });
  render(visit.state);
}
fresh();

const current = () => visit.state.connection.id;
$("connect").onclick = async () => {
  if (visit.state.phase === "ended") fresh();
  await visit.connect();
};
$("confirm").onclick = () => visit.confirm();
$("reject").onclick = () => visit.disconnect();
$("save").onclick = async () => {
  const text = $("note").value.trim();
  if (text) await visit.save(text);
  $("note").value = "";
};
$("disconnect").onclick = () => visit.disconnect();
$("approve").onclick = () => phone.decide(current(), "approve");
$("decline").onclick = () => phone.decide(current(), "decline");
$("wrong").onclick = () => phone.decide(current(), "deny");
$("revoke").onclick = () => phone.revoke(current());
$("later").onclick = () => phone.advance(5 * 3600);
setInterval(() => visit.poll(), 500);
