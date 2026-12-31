// The checks .github/workflows/python-wheels.yml makes before it publishes a release, kept here so that they are tested.
//   node scripts/release-wheels.mjs check-tag <tag>                 the tag names the version in pyproject.toml
//   node scripts/release-wheels.mjs assemble <tag> <dir>            <dir> holds exactly that release's wheels; add
//                                                                   example.py and SHA256SUMS
import { createHash } from "node:crypto";
import { copyFileSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const TAG_PREFIX = "python-connect-v";
/** The architectures a release carries, as `uname -m` names them: the install instructions rely on it. */
export const ARCHES = ["aarch64", "x86_64"];
const KIT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

/** The `version` of the `[project]` table: what maturin names the wheel after. */
export function projectVersion(pyproject) {
  const table = pyproject.split(/^\[/m).find((t) => t.startsWith("project]"));
  const version = table?.match(/^version = "([^"]+)"$/m)?.[1];
  if (!version) throw new Error("no version in the [project] table of pyproject.toml");
  return version;
}

export function checkTag(tag, pyproject) {
  const want = TAG_PREFIX + projectVersion(pyproject);
  if (tag !== want) throw new Error(`the tag is ${tag}, but pyproject.toml says the release is ${want}`);
}

export const wheelName = (version, arch) => `vta_kit_connect-${version}-py3-none-manylinux_2_28_${arch}.whl`;

/** Refuses a missing or an extra file, then writes `example.py` and `SHA256SUMS` beside the wheels. */
export function assemble(dir, version, example) {
  const want = ARCHES.map((a) => wheelName(version, a)).sort();
  const have = readdirSync(dir).sort();
  if (JSON.stringify(have) !== JSON.stringify(want)) {
    throw new Error(`expected ${want.join(", ")} in ${dir}; found ${have.join(", ") || "nothing"}`);
  }
  copyFileSync(example, join(dir, "example.py"));
  const sums = [...want, "example.py"].map((f) => `${createHash("sha256").update(readFileSync(join(dir, f))).digest("hex")}  ${f}\n`);
  writeFileSync(join(dir, "SHA256SUMS"), sums.join(""));
}

function main([command, tag, dir]) {
  const pyproject = readFileSync(join(KIT, "examples/python-connect/pyproject.toml"), "utf8");
  if (command === "check-tag" && tag) return checkTag(tag, pyproject);
  if (command === "assemble" && tag && dir) {
    checkTag(tag, pyproject);
    return assemble(dir, projectVersion(pyproject), join(KIT, "examples/python-connect/example.py"));
  }
  throw new Error("usage: release-wheels.mjs check-tag <tag> | assemble <tag> <dir>");
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    main(process.argv.slice(2));
  } catch (e) {
    console.error(`::error::${e.message}`);
    process.exit(1);
  }
}
