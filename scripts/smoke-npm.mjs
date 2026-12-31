// Install the packed tarballs into an empty project outside the repository and run them: what the release workflow checks
// before anything is published.
//   node scripts/smoke-npm.mjs <dir with the three .tgz files>
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { copyFileSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const examples = join(HERE, "../examples/typescript");
const dir = resolve(process.argv[2] ?? ".");
const tarball = (name) => {
  const found = readdirSync(dir).filter((f) => f.startsWith(`vta-developer-kit-${name}-`) && f.endsWith(".tgz"));
  assert.equal(found.length, 1, `one ${name} tarball in ${dir}`);
  return `file:${join(dir, found[0])}`;
};

const app = mkdtempSync(join(tmpdir(), "kit-smoke-"));
try {
  // The packed dependency on the interface names a release that does not exist yet: take the file under test instead.
  writeFileSync(join(app, "package.json"), JSON.stringify({
    name: "smoke", private: true, type: "module",
    dependencies: {
      "@vta-developer-kit/interface": tarball("interface"),
      "@vta-developer-kit/hcp": tarball("hcp"),
      "@vta-developer-kit/signin": tarball("signin"),
      "@openvtc/vti-didcomm-js": "0.18.0",
      "openid-client": "6.9.1",
    },
    overrides: { "@vta-developer-kit/interface": "$@vta-developer-kit/interface" },
  }));
  execFileSync("npm", ["install", "--no-audit", "--no-fund"], { cwd: app, stdio: "inherit" });
  for (const f of ["try.mjs", "hcp.mjs", "signin.mjs", "oidc.mjs"]) copyFileSync(join(examples, f), join(app, f));

  const flow = execFileSync(process.execPath, ["try.mjs"], { cwd: app, encoding: "utf8", timeout: 60_000 });
  assert.match(flow, /arrived/);
  assert.match(flow, /after the person revokes: revoked/);
  // Every import of the other examples resolves, and a missing setting is said, not crashed on.
  for (const f of ["hcp.mjs", "oidc.mjs"]) execFileSync(process.execPath, ["--check", f], { cwd: app });

  const server = spawn(process.execPath, ["signin.mjs"], { cwd: app, env: { ...process.env, PORT: "18089" }, stdio: ["ignore", "pipe", "inherit"] });
  try {
    await new Promise((ok, fail) => {
      server.stdout.once("data", ok);
      server.once("exit", (code) => fail(new Error(`signin.mjs exited ${code}`)));
    });
    for (const [path, want] of [["/signin", /signin\.js/], ["/signin/signin.js", /./], ["/signin/signin.css", /./]]) {
      const res = await fetch(`http://127.0.0.1:18089${path}`);
      const body = await res.text();
      assert.equal(res.status, 200, path);
      assert.match(body, want);
    }
  } finally {
    server.kill();
  }
  console.log("ok: the tarballs install into an empty project and the examples run");
} finally {
  rmSync(app, { recursive: true, force: true });
}
