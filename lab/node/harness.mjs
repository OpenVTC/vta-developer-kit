// A tiny case harness: each case returns { status: "pass" | "fail" | "not-run", detail } and the run writes results.json.
import { writeFileSync } from "node:fs";

export const PURPOSE = "https://registry.trustoverip.org/dtg/purpose/task-execution/1";
export const results = [];

export async function run(id, title, fn, { timeoutSeconds = 120 } = {}) {
  const started = Date.now();
  let out;
  try {
    out = await Promise.race([fn(), new Promise((_, rej) => setTimeout(() => rej(new Error(`case timed out after ${timeoutSeconds} s`)), timeoutSeconds * 1000).unref())]);
    out = out && typeof out === "object" && out.status ? out : { status: "pass", detail: typeof out === "string" ? out : "" };
  } catch (e) {
    out = { status: "fail", detail: `${e?.name ?? "Error"}: ${String(e?.message ?? e).slice(0, 3000)}` };
  }
  const row = { id, title, ...out, seconds: Math.round((Date.now() - started) / 100) / 10 };
  results.push(row);
  console.log(`${row.status.toUpperCase().padEnd(7)} ${id}  ${title}${row.detail ? "\n          " + row.detail.replace(/\n/g, "\n          ") : ""}`);
  return row;
}
export const notRun = (id, title, why) => { results.push({ id, title, status: "not-run", detail: why, seconds: 0 }); console.log(`NOT-RUN ${id}  ${title}\n          ${why}`); };
export function save(path) { writeFileSync(path, JSON.stringify(results, null, 2)); }
export function assert(cond, msg) { if (!cond) throw new Error(msg); }
