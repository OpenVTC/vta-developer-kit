import { casesA } from "./cases-a.mjs";
import { casesB } from "./cases-b.mjs";
import { save } from "./harness.mjs";
const out = process.env.RESULTS_JSON ?? "/var/tmp/dev-hcplab-2026-12-20/results.json";
try { await casesA(); casesB(); } finally { save(out); }
process.exit(0);
