// The demo's whole behaviour, with no DOM: it speaks only the interface (spec/interface.md), by operation name.
// It holds no task URI, key or token. `setup.js` is the only file that knows which implementation it runs on.

export const PURPOSE = "https://purposes.example/travel-booking";
const CATEGORY = "travel_preferences";
/** Errors that pass (spec/errors.md): the request is still open. Every other one ends the visit. */
const PASSING = ["subject-unavailable", "rate-limited", "unreachable"];

/** One visit: connect, wait, show what arrived, wait for the visitor to confirm, then use it. */
export function createVisit({ client, vta, onChange, now = Date.now }) {
  let notBefore = 0;
  const state = { phase: "idle", connection: null, arrived: [], used: [], note: "", error: null, log: [] };
  const log = (line) => {
    state.log.push(line);
    onChange(state);
  };
  const fail = (e) => {
    state.error = e && e.code ? { code: e.code, reason: e.reason ?? null, message: e.message } : { code: "unknown", message: String(e) };
    log(`error: ${state.error.code}${state.error.reason ? " (" + state.error.reason + ")" : ""}`);
  };
  client.onEvent((event) => {
    if (!state.connection || event.connection !== state.connection.id) return;
    if (event.type === "revoked" || event.type === "expired") {
      state.phase = "ended";
      state.note = event.type === "revoked" ? "The visitor revoked this connection." : "This connection has expired.";
    }
    log(`event: ${event.type}`);
  });

  return {
    state,
    async connect() {
      state.error = null;
      try {
        state.connection = await client.requestAccess({
          target: { vta },
          label: "Trip planner (demo)",
          categories: [CATEGORY],
          purposes: [PURPOSE],
          actions: ["read", "write"],
        });
        state.phase = "waiting";
        log("asked the visitor's VTA");
      } catch (e) {
        fail(e);
      }
    },
    /** Poll once; the page calls this on a timer. */
    async poll() {
      if (state.phase !== "waiting" || now() < notBefore) return;
      try {
        const info = await client.waitForGrant(state.connection.id, { timeoutSeconds: 1 });
        if (info.state !== "granted") return;
        const result = await client.query(info.id, { category: CATEGORY, purpose: PURPOSE });
        state.connection = client.connections().find((c) => c.id === info.id);
        state.arrived = result.entries;
        state.note = "";
        state.phase = "review";
        log("arrived; waiting for the visitor to confirm");
      } catch (e) {
        if (state.phase === "waiting" && e && PASSING.includes(e.code)) {
          // Nothing has ended: wait as long as the error says and go on with the same request.
          notBefore = now() + (e.retryAfter ?? 1) * 1000;
          state.note = "Still waiting. The visitor's VTA could not answer just now; trying again.";
          log(`waiting: ${e.code}`);
          return;
        }
        state.phase = "ended";
        fail(e);
      }
    },
    /** The visitor confirms what arrived. Only now is it used. */
    confirm() {
      try {
        state.connection = client.confirm(state.connection.id);
        state.used = state.arrived;
        state.phase = "connected";
        log("confirmed; using what arrived");
      } catch (e) {
        fail(e);
      }
    },
    async save(text) {
      try {
        const entry = await client.createEntry(state.connection.id, {
          category: CATEGORY,
          value: text,
          purpose: PURPOSE,
          idempotencyKey: `note-${state.used.length}-${text.length}`,
        });
        state.used = [...state.used, entry];
        log("saved a note to the visitor's context");
      } catch (e) {
        fail(e);
      }
    },
    async disconnect() {
      try {
        await client.relinquish(state.connection.id);
        state.phase = "ended";
        state.note = "You disconnected.";
        log("relinquished");
      } catch (e) {
        fail(e);
      }
    },
  };
}
