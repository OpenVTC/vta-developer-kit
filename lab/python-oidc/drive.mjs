// Drives the Python example in a real browser against the real provider (lab/python-oidc/run.sh sets everything up).
// The wallet is scripted: it reads what a camera and a person would read off the sign-in page.
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { chromium } from "playwright-core";

const { persona, walletRun } = await import(new URL("wallet/lab/node/oob.mjs", import.meta.url));
const env = JSON.parse(readFileSync(process.env.OIDC_ENV, "utf8"));
const issuer = `https://${env.issuerHost}`;
const walletEnv = { target: { port: env.port, host: env.issuerHost, issuer }, issuer, serviceDid: env.serviceDid };
const LISTED = persona("alice (listed)", 21), UNLISTED = persona("bob (unlisted)", 22), DEVICE = persona("phone key", 40);
const SHOTS = process.env.SHOTS;
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

const browser = await chromium.launch({
  executablePath: process.env.CHROME,
  args: ["--host-resolver-rules=MAP oidc-lab.test 127.0.0.1:19443, MAP *.oidc-lab.test 127.0.0.1:19443", "--no-proxy-server"],
});

const consoleLines = [];
async function page(name, viewport = { width: 1100, height: 850 }) {
  // The front's certificate is from the lab's own CA, which this throwaway browser does not hold.
  const context = await browser.newContext({ ignoreHTTPSErrors: true, viewport });
  const p = await context.newPage();
  const seen = (what, url) => consoleLines.push({ case: name, what, app: /\/\/app-\d\./.test(url), url });
  p.on("console", (m) => ["error", "warning"].includes(m.type()) && seen(`console.${m.type()}: ${m.text()}`, p.url()));
  p.on("pageerror", (e) => seen(`pageerror: ${e.message}`, p.url()));
  p.on("requestfailed", (r) => seen(`requestfailed: ${r.failure()?.errorText}`, r.url()));
  p.on("response", (r) => r.status() >= 400 && seen(`http ${r.status()} ${r.request().method()}`, r.url()));
  p.on("request", (r) => {
    const body = r.postData();
    if (body?.includes("auth/oob/request")) p.sessionKey = JSON.parse(body).issuer;
  });
  return p;
}

const text = async (p) => (await p.innerText("body")).replace(/\s+/g, " ").trim();
const shot = (p, name) => p.screenshot({ path: `${SHOTS}/${name}.png`, fullPage: true });

async function wallet(p, who, decision) {
  await p.waitForSelector("[data-oob-link]", { state: "attached" });
  const requestId = (await p.innerText("[data-oob-request-id]")).trim();
  const number = (async () => {
    for (let i = 0; i < 300; i++) {
      const t = (await p.innerText("[data-oob-match-number]")).replace(/\s/g, "");
      if (/^\d+$/.test(t)) return t;
      await wait(200);
    }
    throw new Error("no number on the page");
  })();
  const run = await walletRun(walletEnv, { requestId, number, sessionKey: () => p.sessionKey, approver: who,
    device: DEVICE, notAfter: Math.floor(Date.now() / 1000) + 3600, decision });
  return run.steps.map((s) => `${s.stage}:${s.status}${s.code ? " " + s.code : ""}`).join(", ");
}

const APP = (n) => `https://app-${n}.oidc-lab.test/`;
/** Press the app's sign-in link and wait for the provider's page. */
async function toProvider(p, n) {
  await p.goto(APP(n));
  await p.click("#signin");
  await p.waitForURL((u) => u.hostname === env.issuerHost || u.hostname.startsWith(`app-${n}.`) && u.pathname === "/callback");
  await p.waitForLoadState("domcontentloaded");
}
/** After the wallet: the provider's confirmation page, its refusal, or already back at the app. */
async function settle(p, n) {
  const end = Date.now() + 30_000;
  while (Date.now() < end) {
    if (new URL(p.url()).hostname.startsWith(`app-${n}.`)) return "app";
    if (await p.getByRole("button", { name: /^continue\b/i }).count()) return "confirm";
    await wait(250);
  }
  return "provider";
}
const signedIn = async (p) => ((await p.locator("#sub").count()) ? p.innerText("#sub") : null);

const results = [];
async function check(id, title, fn) {
  try {
    const detail = await fn();
    results.push({ id, ok: true });
    console.log(`PASS ${id} ${title}${detail ? "\n     " + detail : ""}`);
  } catch (e) {
    results.push({ id, ok: false });
    console.log(`FAIL ${id} ${title}\n     ${String(e.message ?? e).slice(0, 600)}`);
  }
}
const expect = (cond, what) => {
  if (!cond) throw new Error(what);
};

async function approveAndContinue(p, n, who = LISTED) {
  await toProvider(p, n);
  const steps = await wallet(p, who, "approve");
  const where = await settle(p, n);
  expect(where === "confirm", `after the wallet the browser is at ${where}: ${await text(p)} (${steps})`);
  await p.getByRole("button", { name: /^continue\b/i }).click();
  await p.waitForURL((u) => u.hostname.startsWith(`app-${n}.`) && u.pathname === "/");
  return steps;
}

const allow = (command, input) =>
  execFileSync("docker", ["compose", "-p", "kit-pyoidc-starter", "-f", "docker-compose.yml", "-f", "docker-compose.oidc.yml",
    "--profile", "oidc", "exec", "-T", "oidc-provider", "sh", "-c", command], { cwd: process.env.STARTER_DIR, input }).toString();

for (const [n, alg] of [[1, "ES256"], [2, "EdDSA"]]) {
  let kept;
  await check(`${alg}-sign-in`, `${alg}: sign in, confirm, signed in to the app`, async () => {
    kept = await page(`${alg}-sign-in`);
    await approveAndContinue(kept, n);
    await shot(kept, `${alg}-1-signed-in`);
    const sub = await signedIn(kept);
    expect(sub, await text(kept));
    return `sub ${sub.slice(0, 8)}…`;
  });
  await check(`${alg}-again`, `${alg}: log out, then sign in again in the same browser (no wallet)`, async () => {
    await kept.getByRole("button", { name: "Log out" }).click();
    await kept.waitForSelector("#signin");
    expect(!(await signedIn(kept)), "still signed in after log out");
    await toProvider(kept, n);
    expect((await settle(kept, n)) === "confirm", await text(kept));
    await shot(kept, `${alg}-2-confirm-again`);
  });
  await check(`${alg}-not-me`, `${alg}: "Not me" on the provider's page is refused at the app`, async () => {
    await kept.getByRole("button", { name: /not me/i }).click();
    await kept.waitForTimeout(2000);
    await shot(kept, `${alg}-3-not-me`);
    const at = await text(kept);
    // The refusal reached the app's callback and the app said so: a button that did nothing would fail here.
    const url = new URL(kept.url());
    expect(url.origin === new URL(APP(n)).origin && url.pathname === "/callback", `not at the app's callback: ${url.origin}${url.pathname}`);
    expect(at.includes("did not complete"), at);
    await kept.goto(APP(n));
    expect(!(await signedIn(kept)), "signed in");
    return at.slice(0, 160);
  });
  for (const [id, title, who, decision] of [
    ["declined", "the person declines in the wallet", LISTED, "decline"],
    ["unlisted", "a DID that is not on the allow list", UNLISTED, "approve"],
  ]) {
    await check(`${alg}-${id}`, `${alg}: ${title}`, async () => {
      const p = await page(`${alg}-${id}`);
      await toProvider(p, n);
      const steps = await wallet(p, who, decision);
      const where = await settle(p, n);
      await p.waitForTimeout(2000);
      await shot(p, `${alg}-4-${id}`);
      expect(where !== "confirm", `the provider offered Continue: ${await text(p)}`);
      const at = `${new URL(p.url()).host}: ${(await text(p)).slice(0, 160)}`;
      await p.goto(APP(n));
      expect(!(await signedIn(p)), "signed in");
      return `${at} | wallet ${steps}`;
    });
  }
  await check(`${alg}-removed`, `${alg}: a person removed from the allow list`, async () => {
    const p = await page(`${alg}-removed`);
    await approveAndContinue(p, n);
    await p.getByRole("button", { name: "Log out" }).click();
    await p.waitForSelector("#signin");
    const saved = allow("cat /var/lib/oidc/allow.toml");
    try {
      allow("cat > /var/lib/oidc/allow.toml", "");
      await wait(3000);
      // The browser still holds a provider session.
      await toProvider(p, n);
      await p.waitForTimeout(2000);
      await shot(p, `${alg}-5-removed-session`);
      expect((await settle(p, n)) !== "confirm", `offered Continue: ${await text(p)}`);
      const session = `${new URL(p.url()).host}: ${(await text(p)).slice(0, 160)}`;
      await p.goto(APP(n));
      expect(!(await signedIn(p)), "signed in from the old provider session");
      const q = await page(`${alg}-removed-fresh`);
      await toProvider(q, n);
      const steps = await wallet(q, LISTED, "approve");
      expect((await settle(q, n)) !== "confirm", `offered Continue: ${await text(q)}`);
      await q.waitForTimeout(2000);
      await shot(q, `${alg}-5-removed-fresh`);
      await q.goto(APP(n));
      expect(!(await signedIn(q)), "signed in from a new browser");
      return `old session: ${session} | new browser: wallet ${steps}`;
    } finally {
      allow("cat > /var/lib/oidc/allow.toml", saved);
    }
  });
}

await check("callback-forged", "a callback nobody started is refused by the app", async () => {
  const p = await page("callback-forged");
  const r = await p.goto(`${APP(1)}callback?code=made-up&state=made-up`);
  await shot(p, "forged-callback");
  expect(r.status() === 403 && /did not complete/.test(await text(p)), `${r.status()} ${await text(p)}`);
});
await check("narrow", "a 390 px screen", async () => {
  const p = await page("narrow", { width: 390, height: 800 });
  await p.goto(APP(1));
  await shot(p, "narrow-app");
  await toProvider(p, 1);
  await p.waitForSelector("[data-oob-link]", { state: "attached" });
  await shot(p, "narrow-provider");
});

await browser.close();
console.log(`\nbrowser: ${browser.version()}`);
console.log("console errors, failed requests and HTTP errors seen:");
for (const c of consoleLines) console.log(`  [${c.case}] ${c.app ? "APP " : ""}${c.what} ${c.url.split("?")[0]}`);
// The app may answer 403 to what it refuses; anything else on the app's own pages is a failure.
const appProblems = consoleLines.filter((c) => c.app && !/ 403 |status of 403|http 403/.test(c.what));
if (appProblems.length) console.log(`FAIL app pages had ${appProblems.length} problem(s)`);
const failed = results.filter((r) => !r.ok).length + (appProblems.length ? 1 : 0);
console.log(`\n${results.filter((r) => r.ok).length} pass, ${results.filter((r) => !r.ok).length} fail`);
process.exit(failed ? 1 : 0);
