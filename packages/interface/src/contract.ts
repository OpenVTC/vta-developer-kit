import { readFileSync } from "node:fs";
import { join } from "node:path";

import type { HcpClient, ProviderControl } from "./client.js";
import { HcpError } from "./errors.js";
import type { ConnectionId, HcpEvent } from "./types.js";

type Json = null | boolean | number | string | Json[] | { [k: string]: Json };
interface Step {
  call?: string;
  provider?: string;
  events?: Json[];
  preset?: string;
  on?: string;
  raw?: boolean;
  as?: string;
  with?: Json;
  expect?: { ok?: Json; error?: string; reason?: string; message?: string; retryAfter?: number };
  [k: string]: Json | undefined | object;
}
export interface ContractCase {
  id: string;
  steps: Step[];
}
export interface Contract {
  presets: Record<string, Step[]>;
  cases: ContractCase[];
}

/** Read `spec/contract/cases.json` from the kit's `spec` directory. */
export function loadContract(specDir: string): Contract {
  return JSON.parse(readFileSync(join(specDir, "contract", "cases.json"), "utf8")) as Contract;
}

/** Expand presets, so a case is a flat list of steps. */
export function flatten(steps: Step[], presets: Record<string, Step[]>): Step[] {
  return steps.flatMap((s) => (s.preset !== undefined ? flatten(presets[s.preset] ?? fail(`no preset ${s.preset}`), presets) : [s]));
}

/** The operations and codes a contract exercises, for the coverage tests. */
export function coverage(contract: Contract): { calls: Set<string>; errors: Set<string> } {
  const calls = new Set<string>();
  const errors = new Set<string>();
  for (const c of contract.cases) {
    for (const s of flatten(c.steps, contract.presets)) {
      if (s.call) calls.add(s.call);
      if (s.events) calls.add("onEvent");
      if (s.expect?.error) errors.add(s.expect.error);
    }
  }
  return { calls, errors };
}

function fail(message: string): never {
  throw new Error(message);
}

/** Every value the client handed back (results, errors, events) as JSON, for the no-token search. */
export interface Recording {
  outputs: string[];
}

/** Run one case against a client and the provider that plays the other end. Throws on the first mismatch. */
export async function runCase(
  c: ContractCase,
  presets: Record<string, Step[]>,
  client: HcpClient,
  provider: ProviderControl,
  recording: Recording = { outputs: [] },
): Promise<void> {
  const vars = new Map<string, Json>();
  let seen: HcpEvent[] = [];
  const off = client.onEvent((e) => {
    seen.push(e);
    recording.outputs.push(JSON.stringify(e));
  });
  const here = (i: number, what: string) => `${c.id} step ${i + 1}: ${what}`;
  try {
    const steps = flatten(c.steps, presets);
    for (const [i, s] of steps.entries()) {
      if (s.provider !== undefined) {
        const id = (): ConnectionId => handle(s, vars);
        switch (s.provider) {
          case "decide":
            await provider.decide(id(), s["decision"] as "approve" | "decline" | "deny");
            break;
          case "revoke":
            await provider.revoke(id());
            break;
          case "advance":
            await provider.advance(s["seconds"] as number);
            break;
          case "failNext":
            provider.failNext(s["code"] as Parameters<ProviderControl["failNext"]>[0]);
            break;
          case "setReachable":
            provider.setReachable(s["value"] as boolean);
            break;
          case "addDirective":
            await provider.addDirective(id(), s["text"] as string);
            break;
          case "assertNothingWritten":
            if (provider.writesReceived() !== 0) throw new Error(here(i, `${provider.writesReceived()} writes reached the provider`));
            break;
          case "assertNoToken": {
            recording.outputs.push(JSON.stringify(client.connections()));
            const tokens = provider.issuedTokens();
            if (tokens.length === 0) throw new Error(here(i, "no token was issued, so the search proves nothing"));
            leakCheck(recording.outputs, tokens, here(i, "token found in an output"));
            break;
          }
          default:
            throw new Error(here(i, `unknown provider step ${s.provider}`));
        }
        continue;
      }
      if (s.events !== undefined) {
        const want = resolve(s.events, vars) as Json[];
        const got = seen.map((e) => JSON.parse(JSON.stringify(e)) as Json);
        seen = [];
        if (want.length !== got.length) throw new Error(here(i, `events: wanted ${JSON.stringify(want)}, got ${JSON.stringify(got)}`));
        want.forEach((w, k) => subset(w, got[k] as Json, here(i, `event ${k}`)));
        continue;
      }
      const op = s.call as string;
      const withArgs = s.with === undefined ? undefined : resolve(s.with, vars);
      let result: Json;
      let thrown: HcpError | undefined;
      try {
        result = await invoke(client, op, s, vars, withArgs);
        recording.outputs.push(JSON.stringify(result));
      } catch (e) {
        if (!(e instanceof HcpError)) throw e;
        thrown = e;
        result = null;
        recording.outputs.push(JSON.stringify(e.toJSON()), e.message, String(e.stack ?? ""));
      }
      const want = s.expect;
      if (want?.error !== undefined) {
        if (!thrown) throw new Error(here(i, `${op}: wanted error ${want.error}, got ${JSON.stringify(result)}`));
        if (thrown.code !== want.error) throw new Error(here(i, `${op}: wanted error ${want.error}, got ${thrown.code}`));
        if (want.reason !== undefined && thrown.reason !== want.reason) throw new Error(here(i, `${op}: wanted reason ${want.reason}, got ${thrown.reason}`));
        if (want.message !== undefined && thrown.message !== want.message) throw new Error(here(i, `${op}: wanted message ${want.message}, got ${thrown.message}`));
        if (want.retryAfter !== undefined && thrown.retryAfter !== want.retryAfter) throw new Error(here(i, `${op}: retryAfter`));
      } else {
        if (thrown) throw new Error(here(i, `${op}: unexpected error ${JSON.stringify(thrown.toJSON())}`));
        if (want?.ok !== undefined) subset(resolve(want.ok, vars), result, here(i, op));
      }
      if (s.as !== undefined) vars.set(s.as, result);
    }
  } finally {
    off();
  }
}

/** Throw if any token appears in any output. Exported so a test can show the check can fail. */
export function leakCheck(outputs: string[], tokens: string[], message: string): void {
  for (const t of tokens) {
    if (outputs.some((o) => o.includes(t))) throw new Error(`${message} (${t.slice(0, 4)}...)`);
  }
}

function handle(s: Step, vars: Map<string, Json>): ConnectionId {
  const on = s.on as string;
  if (s.raw) return on as ConnectionId;
  const v = vars.get(on) as { id?: string } | undefined;
  if (!v?.id) throw new Error(`no connection named ${on}`);
  return v.id as ConnectionId;
}

async function invoke(client: HcpClient, op: string, s: Step, vars: Map<string, Json>, args: Json | undefined): Promise<Json> {
  const a = args as never;
  const on = (): ConnectionId => handle(s, vars);
  const json = (v: unknown): Json => JSON.parse(JSON.stringify(v ?? {})) as Json;
  switch (op) {
    case "requestAccess":
      return json(await client.requestAccess(a));
    case "waitForGrant":
      return json(await client.waitForGrant(on(), a));
    case "query":
      return json(await client.query(on(), a));
    case "getEntry":
      return json(await client.getEntry(on(), a));
    case "createEntry":
      return json(await client.createEntry(on(), a));
    case "reviseEntry":
      return json(await client.reviseEntry(on(), a));
    case "withdrawEntry":
      return json(await client.withdrawEntry(on(), a));
    case "readGrant":
      return json(await client.readGrant(on()));
    case "relinquish":
      return json(await client.relinquish(on()));
    case "reportSharing":
      return json(await client.reportSharing(on(), a));
    case "connections":
      return json(client.connections());
    case "confirm":
      return json(client.confirm(on()));
    default:
      throw new Error(`unknown call ${op}`);
  }
}

function lookup(path: string, vars: Map<string, Json>): Json {
  const [name, ...rest] = path.split(".");
  let v: Json | undefined = vars.get(name as string);
  for (const k of rest) v = (v as { [k: string]: Json } | undefined)?.[k];
  if (v === undefined) throw new Error(`no value for $${path}`);
  return v;
}
function resolve(v: Json, vars: Map<string, Json>): Json {
  if (typeof v === "string") return v.startsWith("$") ? lookup(v.slice(1), vars) : v;
  if (Array.isArray(v)) return v.map((x) => resolve(x, vars));
  if (v && typeof v === "object") return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, resolve(x, vars)]));
  return v;
}

/** Every key of `want` is in `got` with a matching value; arrays match in length and order. */
export function subset(want: Json, got: Json | undefined, where: string): void {
  if (Array.isArray(want)) {
    if (!Array.isArray(got) || got.length !== want.length) throw new Error(`${where}: wanted ${JSON.stringify(want)}, got ${JSON.stringify(got)}`);
    want.forEach((w, i) => subset(w, got[i], `${where}[${i}]`));
  } else if (want && typeof want === "object" && "$fourDigits" in want) {
    if (typeof got !== "string" || !/^[0-9]{4}$/.test(got)) throw new Error(`${where}: wanted four digits, got ${JSON.stringify(got)}`);
  } else if (want && typeof want === "object" && "$absent" in want) {
    if (got !== undefined) throw new Error(`${where}: wanted nothing, got ${JSON.stringify(got)}`);
  } else if (want && typeof want === "object") {
    if (!got || typeof got !== "object" || Array.isArray(got)) throw new Error(`${where}: wanted an object, got ${JSON.stringify(got)}`);
    for (const [k, w] of Object.entries(want)) subset(w, (got as { [k: string]: Json })[k], `${where}.${k}`);
  } else if (want !== got) {
    throw new Error(`${where}: wanted ${JSON.stringify(want)}, got ${JSON.stringify(got)}`);
  }
}
