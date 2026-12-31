import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  ARCHES, EXAMPLES, PACKAGES, assemble, checkTag, pack, packedManifest, projectVersion, releaseBase, tarballName, wheelName,
} from "./release.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const KIT = join(HERE, "..");
const read = (f) => readFileSync(join(KIT, f), "utf8");
const VERSION = projectVersion(read("examples/python-connect/pyproject.toml"));
const PYPROJECT = '[build-system]\nrequires = ["maturin"]\n\n[project]\nname = "x"\nversion = "1.2.3"\n\n[tool.maturin]\nversion = "9"\n';
const temp = () => mkdtempSync(join(tmpdir(), "release-"));

/** A kit whose packages are built, with a test file and a browser half that must and must not be shipped. */
function fakeKit() {
  const kit = temp();
  writeFileSync(join(kit, "LICENSE"), "licence");
  for (const name of PACKAGES) {
    const dir = join(kit, "packages", name);
    for (const d of ["dist/src", "dist/test", "web"]) mkdirSync(join(dir, d), { recursive: true });
    for (const f of ["README.md", "dist/src/index.js", "dist/test/a.test.js", "web/page.js", "web/page.test.js"]) writeFileSync(join(dir, f), f);
    const dependencies = name === "hcp" ? { "@vta-developer-kit/interface": "*", ajv: "^8.0.0" } : {};
    const files = name === "signin" ? { files: ["dist", "web"] } : {};
    writeFileSync(join(dir, "package.json"), JSON.stringify({
      name: `@vta-developer-kit/${name}`, version: "0.0.0", private: true, scripts: { prepare: "exit 1" }, dependencies, ...files,
    }));
  }
  return kit;
}

function packed(base) {
  const [kit, out] = [fakeKit(), temp()];
  pack(out, "1.2.3", base, kit);
  rmSync(kit, { recursive: true });
  return out;
}
const inside = (tgz) => execFileSync("tar", ["-tzf", tgz], { encoding: "utf8" }).trim().split("\n").sort();

test("the version is the [project] table's", () => {
  assert.equal(projectVersion(PYPROJECT), "1.2.3");
  assert.throws(() => projectVersion("[tool.x]\nversion = \"1\"\n"), /no version/);
});

test("only the tag of the project's version passes", () => {
  checkTag("kit-v1.2.3", PYPROJECT);
  for (const tag of ["kit-v1.2.4", "v1.2.3", "kit-v1.2.3-rc1", "main"]) assert.throws(() => checkTag(tag, PYPROJECT), /pyproject\.toml says/, tag);
});

test("a packed manifest takes kit dependencies from the same release, never from the registry", () => {
  const out = packedManifest(
    { name: "@vta-developer-kit/hcp", version: "0.0.0", private: true, scripts: { build: "x" }, devDependencies: { t: "1" },
      dependencies: { "@vta-developer-kit/interface": "*", ajv: "^8" } },
    "1.2.3", releaseBase("1.2.3"),
  );
  assert.deepEqual(out.dependencies, {
    "@vta-developer-kit/interface": "https://github.com/OpenVTC/vta-developer-kit/releases/download/kit-v1.2.3/vta-developer-kit-interface-1.2.3.tgz",
    ajv: "^8",
  });
  assert.equal(out.version, "1.2.3");
  assert.equal(out.private, true);
  assert.equal(out.scripts, undefined);
  assert.equal(out.devDependencies, undefined);
});

test("each tarball ships the compiled sources and browser half, and no tests", () => {
  const out = packed(releaseBase("1.2.3"));
  assert.deepEqual(inside(join(out, tarballName("interface", "1.2.3"))), ["package/LICENSE", "package/README.md", "package/dist/src/index.js", "package/package.json"]);
  assert.ok(inside(join(out, tarballName("signin", "1.2.3"))).includes("package/web/page.js"));
  assert.ok(!inside(join(out, tarballName("signin", "1.2.3"))).some((f) => f.includes("test")));
  rmSync(out, { recursive: true });
});

const wheels = (dir) => ARCHES.forEach((a) => writeFileSync(join(dir, wheelName("1.2.3", a)), a));
const examples = () => [join(HERE, "release.mjs")];

test("assemble adds the examples and checksums that sha256sum accepts", () => {
  const dir = packed(releaseBase("1.2.3"));
  wheels(dir);
  assemble(dir, "1.2.3", examples());
  assert.ok(existsSync(join(dir, "release.mjs")));
  const out = execFileSync("sha256sum", ["-c", "SHA256SUMS"], { cwd: dir, encoding: "utf8" });
  assert.equal(out.trim().split("\n").length, ARCHES.length + PACKAGES.length + 1);
  writeFileSync(join(dir, wheelName("1.2.3", "x86_64")), "changed");
  assert.notEqual(spawnSync("sha256sum", ["-c", "SHA256SUMS"], { cwd: dir }).status, 0);
  rmSync(dir, { recursive: true });
});

test("assemble refuses a missing or extra file", () => {
  for (const spoil of [(d) => rmSync(join(d, wheelName("1.2.3", "x86_64"))), (d) => writeFileSync(join(d, "extra.whl"), "x"),
    (d) => rmSync(join(d, tarballName("hcp", "1.2.3")))]) {
    const dir = packed(releaseBase("1.2.3"));
    wheels(dir);
    spoil(dir);
    assert.throws(() => assemble(dir, "1.2.3", examples()), /expected/);
    rmSync(dir, { recursive: true });
  }
});

test("assemble refuses a tarball packed to install from somewhere else", () => {
  const dir = packed("http://127.0.0.1:1/x");
  wheels(dir);
  assert.throws(() => assemble(dir, "1.2.3", examples()), /not from this release/);
  rmSync(dir, { recursive: true });
});

test("the install instructions name the version and the files a release has", () => {
  const escaped = VERSION.replaceAll(".", "\\.");
  for (const f of ["examples/python-connect/README.md", "examples/typescript/README.md"]) {
    assert.match(read(f), new RegExp(`^V=${escaped}\\b`, "m"), f);
  }
  assert.ok(read("examples/python-connect/README.md").includes(wheelName("$V", "$(uname -m)")), "the README's wheel name is not the one maturin writes");
  for (const name of PACKAGES) assert.ok(read("examples/typescript/README.md").includes(tarballName(name, "$V")), name);
  for (const f of EXAMPLES) assert.ok(existsSync(join(KIT, f)), f);
});

test("local packages refer to each other by path, so they install with no release", () => {
  const dir = packed(`file:/somewhere`);
  const manifest = JSON.parse(execFileSync("tar", ["-xOzf", join(dir, tarballName("hcp", "1.2.3")), "package/package.json"], { encoding: "utf8" }));
  assert.equal(manifest.dependencies["@vta-developer-kit/interface"], `file:/somewhere/${tarballName("interface", "1.2.3")}`);
  rmSync(dir, { recursive: true });
});

test("the command line reads this repository's version", () => {
  const run = (...a) => spawnSync(process.execPath, [join(HERE, "release.mjs"), ...a], { encoding: "utf8" });
  assert.equal(run("check-tag", `kit-v${VERSION}`).status, 0);
  assert.equal(run("check-tag", "kit-v0.0.0-nope").status, 1);
  assert.equal(run("assemble", `kit-v${VERSION}`).status, 1);
});
