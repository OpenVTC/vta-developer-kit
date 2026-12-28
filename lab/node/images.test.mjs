import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { labImages } from "./images.mjs";

const pins = { vti: { vta: { version: "9.8.7", ref: "abcdef0123456789" } }, messaging: { mediator: { version: "1.2.3", ref: "0011223344556677" } } };
const script = (name) => readFileSync(fileURLToPath(new URL(`../${name}`, import.meta.url)), "utf8");

test("the images are the starter's pins, tagged version-ref8", () => {
  assert.deepEqual(labImages(pins), { vta: "vta:9.8.7-abcdef01", mediator: "mediator:1.2.3-00112233" });
  assert.throws(() => labImages({}), /pins\.json/);
});

test("the command line reads pins.json from the starter directory", () => {
  const dir = mkdtempSync(join(tmpdir(), "lab-pins-"));
  try {
    writeFileSync(join(dir, "pins.json"), JSON.stringify(pins));
    const out = execFileSync(process.execPath, [fileURLToPath(new URL("./images.mjs", import.meta.url)), "vta", dir], { encoding: "utf8" });
    assert.equal(out.trim(), "vta:9.8.7-abcdef01");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("neither lab script names a fixed VTA or mediator version", () => {
  for (const name of ["stack.sh", "run.sh"]) assert.doesNotMatch(script(name), /(vta|mediator):\d+\.\d+\.\d+-[0-9a-f]{8}/, name);
});
