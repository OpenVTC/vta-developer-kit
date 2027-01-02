// A mediator session that is replaced before it dies. The mediator closes a session after about 15 minutes (its access
// token runs out) and the socket does not come back by itself: whoever holds one and goes on listening gets nothing more.

/** How long one session is kept. Well under the mediator's limit. */
export const SESSION_MS = 5 * 60_000;
/** The least time between two opens after a session was lost, so that two holders of one DID do not evict each other in a tight loop. */
export const REOPEN_GAP_MS = 5_000;

export class RenewingSession {
  #open; #maxAgeMs; #gapMs; #now; #sleep;
  #current; #openedAt = 0; #lost = false; #busy = 0; #closed = false; #renewing;

  /** `open(lost)` gives a connected session with `close()`, and calls `lost` if the other side drops it. */
  constructor(open, { maxAgeMs = SESSION_MS, gapMs = REOPEN_GAP_MS, now = Date.now, sleep = (ms) => new Promise((r) => setTimeout(r, ms)) } = {}) {
    this.#open = open; this.#maxAgeMs = maxAgeMs; this.#gapMs = gapMs; this.#now = now; this.#sleep = sleep;
  }

  get current() { return this.#current; }

  async connect() {
    let session, dropped = false;
    const lost = () => { dropped = true; if (session && session === this.#current) this.#lost = true; };
    session = await this.#open(lost);
    if (this.#closed) { session.close(); return; }
    this.#current = session; this.#openedAt = this.#now(); this.#lost = dropped;
  }

  /** Replaces the session if it is old or was dropped. An old one is left alone while a request waits for its reply. */
  ready() {
    if (this.#renewing) return this.#renewing;
    const old = this.#now() - this.#openedAt >= this.#maxAgeMs;
    if (this.#closed || !(this.#lost || (old && this.#busy === 0))) return Promise.resolve();
    this.#renewing = this.#renew().finally(() => { this.#renewing = undefined; });
    return this.#renewing;
  }

  async #renew() {
    if (this.#lost) await this.#sleep(Math.max(0, this.#openedAt + this.#gapMs - this.#now()));
    if (this.#closed) return;
    this.#current.close(); // first: a mediator keeps one socket for a DID
    try {
      await this.connect();
    } catch (e) {
      this.#lost = true; this.#openedAt = this.#now(); // the next use tries again, after the gap
      throw e;
    }
  }

  /** Runs `fn` on a live session. */
  async use(fn) {
    await this.ready();
    this.#busy++;
    try { return await fn(this.#current); } finally { this.#busy--; }
  }

  close() { this.#closed = true; this.#current?.close(); }
}
