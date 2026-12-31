"""Runs the language-neutral cases (`spec/contract/cases.json`, `spec/connect-service/cases.json`) over the local API
with the Python client's own transport and the fake VTA's control routes. This is what the contract tests would run on
the native Python client (plan step 12): the same steps with the same expectations, once that client can be made over
a provider control."""

import json
import re
import time

from vta_connect import ConnectClient


def resolve(v, vars_):
    if isinstance(v, str) and v.startswith("$"):
        cur = vars_
        for k in v[1:].split("."):
            if not isinstance(cur, dict) or k not in cur:
                raise AssertionError(f"no value for {v}")
            cur = cur[k]
        return cur
    if isinstance(v, list):
        return [resolve(x, vars_) for x in v]
    if isinstance(v, dict):
        return {k: resolve(x, vars_) for k, x in v.items()}
    return v


def subset(want, got, at="value"):
    if isinstance(want, list):
        assert isinstance(got, list) and len(got) == len(want), f"{at}: wanted {want}, got {got}"
        for i, (w, g) in enumerate(zip(want, got)):
            subset(w, g, f"{at}[{i}]")
    elif isinstance(want, dict) and "$fourDigits" in want:
        assert isinstance(got, str) and re.fullmatch("[0-9]{4}", got), f"{at}: wanted four digits, got {got!r}"
    elif isinstance(want, dict) and "$absent" in want:
        assert got is None, f"{at}: wanted nothing, got {got!r}"
    elif isinstance(want, dict):
        assert isinstance(got, dict), f"{at}: wanted an object, got {got}"
        for k, w in want.items():
            subset(w, got.get(k), f"{at}.{k}")
    else:
        assert want == got, f"{at}: wanted {want!r}, got {got!r}"


def flatten(steps, presets):
    out = []
    for s in steps:
        out.extend(flatten(presets[s["preset"]], presets) if "preset" in s else [s])
    return out


class Engine:
    def __init__(self, rig, presets=None, unwrap=False):
        self.unwrap = unwrap     # the contract's `connections` answers the list itself
        self.rig = rig
        self.presets = presets or {}
        self.vars = {"vta": rig.vta_did}
        self.ids = []          # the order the fake VTA numbers its requests in
        self.outputs = []      # everything the service answered, to search for a token
        self.cursor = rig.client.subscribe()
        self.seen = []         # events not yet checked

    def index(self, name):
        return self.ids.index(self.id_of(name))

    def id_of(self, step_on, raw=False):
        return step_on if raw else self.vars[step_on]["id"]

    def drain(self, wait=0):
        events, self.cursor = self.rig.client.events(self.cursor, wait)
        self.seen.extend(events)

    def run(self, case):
        for i, s in enumerate(flatten(case["steps"], self.presets), 1):
            try:
                self.step(s)
            except AssertionError as e:
                raise AssertionError(f"{case['id']} step {i}: {e}") from None

    def step(self, s):
        rig = self.rig
        if "provider" in s:
            return self.provider(s)
        if "service" in s:
            {"stop": rig.stop, "start": rig.start, "restart": rig.restart}[s["service"]]()
            return
        if "events" in s:
            self.drain()
            want = resolve(s["events"], self.vars)
            got, self.seen = self.seen, []
            subset(want, got, "events")
            return
        body = resolve(s.get("with", {}), self.vars)
        # In the contract cases `raw: true` says `on` is the id itself; in the service's cases `raw` is a body sent as is.
        literal = s.get("raw_on", False) or s.get("raw") is True
        if "on" in s:
            body["connection"] = self.id_of(s["on"], literal)
        raw = s["raw"].encode() if isinstance(s.get("raw"), str) else None
        status, answer = rig.client.send(s["call"], body, method=s.get("method", "POST"), auth=s.get("auth", "good"),
                                         raw=raw)
        self.outputs.append(json.dumps(answer))
        if self.unwrap and s["call"] == "connections" and status == 200:
            answer = answer["connections"]      # the contract's `connections` answers the list itself
        want = s.get("expect", {})
        if "status" in want:
            assert status == want["status"], f"{s['call']}: wanted status {want['status']}, got {status} {answer}"
        elif "error" not in want:
            assert status == 200, f"{s['call']}: status {status} {answer}"
        if "error" in want:
            err = (answer or {}).get("error", {})
            assert err.get("code") == want["error"], f"{s['call']}: wanted error {want['error']}, got {answer}"
            for k in ("reason", "message"):
                if k in want:
                    assert err.get(k) == want[k], f"{s['call']}: wanted {k} {want[k]}, got {err.get(k)}"
        if "ok" in want:
            subset(resolve(want["ok"], self.vars), answer, s["call"])
        if "as" in s and status == 200:
            self.vars[s["as"]] = answer
            if s["call"] in ("requestAccess", "requestAccessPersistent"):
                self.ids.append(answer["id"])
        # events caused by this call are read now, so an `events` step sees them in order
        if rig.service is not None and s["call"] != "onEvent":
            self.drain()

    def provider(self, s):
        rig, p = self.rig, s["provider"]
        if p == "decide":
            body = {"index": self.index(s["on"]), "decision": s["decision"]}
            if "expiresInSeconds" in s:
                body["expiresInSeconds"] = s["expiresInSeconds"]
            rig.control("decide", body)
        elif p == "pause":       # real time: the wait after a refusal for now is the library's own clock
            time.sleep(s["seconds"])
        elif p in ("revoke", "revokeQuietly"):
            rig.control("revoke", {"index": self.index(s["on"]), "wait": p == "revoke" and s.get("wait", True)})
            if rig.service is not None:
                self.drain()
        elif p == "advance":
            rig.control("advance", {"seconds": s["seconds"]})
            if rig.service is not None:
                self.drain()
        elif p == "failNext":
            rig.control("failNext", {"code": s["code"]})
        elif p == "setReachable":
            rig.control("setReachable", {"value": s["value"]})
        elif p == "addDirective":
            rig.control("addDirective", {"index": self.index(s["on"]), "text": s["text"]})
        elif p == "assertNothingWritten":
            assert rig.state()["writes"] == 0, f"{rig.state()['writes']} writes reached the provider"
        elif p == "assertRequests":
            assert rig.state()["requests"] == s["count"], f"{rig.state()['requests']} requests reached the VTA"
        elif p == "assertNoToken":
            tokens = rig.tokens()
            assert tokens, "no token was issued, so the search proves nothing"
            haystack = self.outputs + [rig.logs()] + [b.decode("latin-1") for b in rig.state_files()]
            haystack.append(json.dumps(rig.client.connections()))
            for t in tokens:
                assert all(t not in h for h in haystack), "a token is in a response, a log or the state directory"
        else:
            raise AssertionError(f"unknown provider step {p}")
