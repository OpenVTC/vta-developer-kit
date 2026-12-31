// What .github/workflows/release.yml does to make a release, kept here so that it is tested. A release is the tag
// `kit-v<version>`: the Python wheels and the TypeScript packages of one commit, with the example programs.
//   node scripts/release.mjs check-tag <tag>          the tag names the version in the wheel's pyproject.toml
//   node scripts/release.mjs pack <tag> <dir>         `npm pack` the three packages (after `npm run build`) into <dir>
//   node scripts/release.mjs local <dir>              the same packages for use from <dir>, with no release
//   node scripts/release.mjs assemble <tag> <dir>     <dir> holds exactly that release's wheels and tarballs; add the
//                                                     examples and SHA256SUMS
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, cpSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const TAG_PREFIX = "kit-v";
export const REPOSITORY = "https://github.com/OpenVTC/vta-developer-kit";
/** The architectures a release carries, as `uname -m` names them: the install instructions rely on it. */
export const ARCHES = ["aarch64", "x86_64"];
export const PACKAGES = ["interface", "hcp", "signin"];
export const EXAMPLES = [
  "examples/python-connect/example.py",
  "examples/typescript/try.mjs",
  "examples/typescript/hcp.mjs",
  "examples/typescript/signin.mjs",
  "examples/typescript/oidc.mjs",
];
const KIT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

/** The `version` of the `[project]` table: what maturin names the wheel after, and so the release's version. */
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
export const tarballName = (name, version) => `vta-developer-kit-${name}-${version}.tgz`;
export const releaseBase = (version) => `${REPOSITORY}/releases/download/${TAG_PREFIX}${version}`;

/**
 * The `package.json` a tarball carries. The repository's own manifests stay as they are; only the packed copy differs:
 * it has the release's version, no scripts, and a dependency on another kit package names that package's tarball in the
 * same release. So npm never asks the registry for a `@vta-developer-kit/*` name, where the kit publishes nothing and
 * someone else could. `private` stays, so the tarball cannot be published by mistake.
 */
export function packedManifest(manifest, version, base) {
  const { scripts, devDependencies, ...out } = manifest;
  out.version = version;
  out.files = ["dist", "web"];
  if (out.dependencies) {
    out.dependencies = Object.fromEntries(
      Object.entries(out.dependencies).map(([dep, range]) => {
        const kit = PACKAGES.find((p) => dep === `@vta-developer-kit/${p}`);
        return [dep, kit ? `${base}/${tarballName(kit, version)}` : range];
      }),
    );
  }
  return out;
}

/** `npm pack` each package from a staging copy that holds only what is to be shipped. */
export function pack(dir, version, base = releaseBase(version), kit = KIT) {
  mkdirSync(dir, { recursive: true });
  const stage = mkdtempSync(join(tmpdir(), "kit-pack-"));
  try {
    for (const name of PACKAGES) {
      const from = join(kit, "packages", name);
      const to = join(stage, name);
      const manifest = JSON.parse(readFileSync(join(from, "package.json"), "utf8"));
      // Compiled sources, and the sign-in package's browser half; no tests.
      cpSync(join(from, "dist/src"), join(to, "dist/src"), { recursive: true });
      if (manifest.files?.includes("web")) {
        cpSync(join(from, "web"), join(to, "web"), { recursive: true, filter: (f) => !/\.(test\.js|vectors\.json)$/.test(basename(f)) });
      }
      copyFileSync(join(kit, "LICENSE"), join(to, "LICENSE"));
      copyFileSync(join(from, "README.md"), join(to, "README.md"));
      writeFileSync(join(to, "package.json"), JSON.stringify(packedManifest(manifest, version, base), null, 2) + "\n");
      execFileSync("npm", ["pack", "--silent", "--pack-destination", resolve(dir)], { cwd: to, stdio: ["ignore", "ignore", "inherit"] });
    }
  } finally {
    rmSync(stage, { recursive: true, force: true });
  }
}

const packedPackageJson = (tgz) => JSON.parse(execFileSync("tar", ["-xOzf", tgz, "package/package.json"], { encoding: "utf8" }));

/** Refuses a missing or an extra file, or a tarball packed for somewhere else; then adds the examples and `SHA256SUMS`. */
export function assemble(dir, version, examples) {
  const want = [...ARCHES.map((a) => wheelName(version, a)), ...PACKAGES.map((p) => tarballName(p, version))].sort();
  const have = readdirSync(dir).sort();
  if (JSON.stringify(have) !== JSON.stringify(want)) {
    throw new Error(`expected ${want.join(", ")} in ${dir}; found ${have.join(", ") || "nothing"}`);
  }
  for (const name of PACKAGES) {
    for (const [dep, range] of Object.entries(packedPackageJson(join(dir, tarballName(name, version))).dependencies ?? {})) {
      if (dep.startsWith("@vta-developer-kit/") && !range.startsWith(`${releaseBase(version)}/`)) {
        throw new Error(`${name} was packed with ${dep} from ${range}, not from this release`);
      }
    }
  }
  for (const f of examples) copyFileSync(f, join(dir, basename(f)));
  const sums = [...want, ...examples.map((f) => basename(f))].map(
    (f) => `${createHash("sha256").update(readFileSync(join(dir, f))).digest("hex")}  ${f}\n`,
  );
  writeFileSync(join(dir, "SHA256SUMS"), sums.join(""));
}

function main([command, tag, dir]) {
  const pyproject = readFileSync(join(KIT, "examples/python-connect/pyproject.toml"), "utf8");
  // `local <dir>`: kit packages that refer to each other by their path in <dir>.
  if (command === "local" && tag) return pack(tag, projectVersion(pyproject), `file:${resolve(tag)}`);
  if (!["check-tag", "pack", "assemble"].includes(command) || !tag || (command !== "check-tag" && !dir)) {
    throw new Error("usage: release.mjs check-tag <tag> | pack <tag> <dir> | local <dir> | assemble <tag> <dir>");
  }
  checkTag(tag, pyproject);
  const version = projectVersion(pyproject);
  // KIT_RELEASE_BASE is for trying an install before a release exists; `assemble` refuses what it packs.
  if (command === "pack") pack(dir, version, process.env.KIT_RELEASE_BASE || undefined);
  if (command === "assemble") assemble(dir, version, EXAMPLES.map((f) => join(KIT, f)));
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    main(process.argv.slice(2));
  } catch (e) {
    console.error(`::error::${e.message}`);
    process.exit(1);
  }
}
