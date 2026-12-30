// results.json (+ the Rust e2e row) -> RESULTS.md. Real output only: each row carries what the case printed.
import { readFileSync, writeFileSync, existsSync } from "node:fs";
const [, , jsonPath, mdPath, metaPath] = process.argv;
const rows = JSON.parse(readFileSync(jsonPath, "utf8"));
const meta = existsSync(metaPath) ? JSON.parse(readFileSync(metaPath, "utf8")) : {};
const cell = (t) => String(t ?? "").replace(/\|/g, "\\|").replace(/\n/g, " ").slice(0, 700);
const count = (s) => rows.filter((r) => r.status === s).length;
let md = `# Lab results\n\nRun: ${meta.when ?? ""}. Stack: ${meta.stack ?? ""}. ${meta.note ?? ""}\n\n`;
md += `**${count("pass")} pass, ${count("fail")} fail, ${count("not-run")} not run.** Every row is from this run's output; a not-run row says why.\n\n`;
md += "| Id | Check | Result | Output or reason |\n|---|---|---|---|\n";
for (const r of rows) md += `| ${r.id} | ${cell(r.title)} | ${r.status} | ${cell(r.detail)} |\n`;
md += `\nPhone-only checks left for a person: see docs/assumptions.md, "Lab".\n`;
writeFileSync(mdPath, md);
