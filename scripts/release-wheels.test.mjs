import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { ARCHES, assemble, checkTag, projectVersion, wheelName } from "./release-wheels.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const PYPROJECT = '[build-system]\nrequires = ["maturin"]\n\n[project]\nname = "x"\nversion = "1.2.3"\n\n[tool.maturin]\nversion = "9"\n';

function dirWith(files) {
  const dir = mkdtempSync(join(tmpdir(), "wheels-"));
  for (const f of files) writeFileSync(join(dir, f), f);
  return dir;
}

test("the version is the [project] table's", () => {
  assert.equal(projectVersion(PYPROJECT), "1.2.3");
  assert.throws(() => projectVersion("[tool.x]\nversion = \"1\"\n"), /no version/);
});

test("only the tag of the project's version passes", () => {
  checkTag("python-connect-v1.2.3", PYPROJECT);
  for (const tag of ["python-connect-v1.2.4", "v1.2.3", "python-connect-v1.2.3-rc1", "main"]) {
    assert.throws(() => checkTag(tag, PYPROJECT), /pyproject\.toml says/, tag);
  }
});

test("assemble adds the example and checksums that sha256sum accepts", () => {
  const dir = dirWith(ARCHES.map((a) => wheelName("1.2.3", a)));
  const example = join(HERE, "release-wheels.mjs");
  assemble(dir, "1.2.3", example);
  assert.equal(readFileSync(join(dir, "example.py"), "utf8"), readFileSync(example, "utf8"));
  const out = execFileSync("sha256sum", ["-c", "SHA256SUMS"], { cwd: dir, encoding: "utf8" });
  assert.equal(out.trim().split("\n").length, 3);
  writeFileSync(join(dir, wheelName("1.2.3", "x86_64")), "changed");
  assert.notEqual(spawnSync("sha256sum", ["-c", "SHA256SUMS"], { cwd: dir }).status, 0);
  rmSync(dir, { recursive: true });
});

test("assemble refuses a missing, extra or wrongly named wheel", () => {
  const good = ARCHES.map((a) => wheelName("1.2.3", a));
  for (const files of [good.slice(1), [...good, "extra.whl"], [good[0], wheelName("1.2.2", "x86_64")], []]) {
    const dir = dirWith(files);
    assert.throws(() => assemble(dir, "1.2.3", join(HERE, "release-wheels.mjs")), /expected/, files.join());
    rmSync(dir, { recursive: true });
  }
});

test("the command line reads this repository's version", () => {
  const version = projectVersion(readFileSync(join(HERE, "../examples/python-connect/pyproject.toml"), "utf8"));
  const run = (...a) => spawnSync(process.execPath, [join(HERE, "release-wheels.mjs"), ...a], { encoding: "utf8" });
  assert.equal(run("check-tag", `python-connect-v${version}`).status, 0);
  assert.equal(run("check-tag", "python-connect-v0.0.0-nope").status, 1);
  assert.equal(run("assemble", `python-connect-v${version}`).status, 1);
});

test("the install instructions name the version and the files a release has", () => {
  const read = (f) => readFileSync(join(HERE, "../examples/python-connect", f), "utf8");
  const version = projectVersion(read("pyproject.toml"));
  const readme = read("README.md");
  assert.match(readme, new RegExp(`^V=${version.replaceAll(".", "\\.")} `, "m"));
  assert.ok(readme.includes(wheelName("$V", "$(uname -m)")), "the README's wheel name is not the one maturin writes");
});
