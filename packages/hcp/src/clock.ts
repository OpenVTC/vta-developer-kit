/** Time the client reads and waits on. Injected so a test drives it with no timers. Milliseconds since the epoch. */
export interface Clock {
  now(): number;
  sleep(ms: number): Promise<void>;
  /** Run `fn` after `ms`; returns the cancel function. Optional: a client with no timers checks expiries on use. */
  after?(ms: number, fn: () => void): () => void;
}

export const systemClock: Clock = {
  now: () => Date.now(),
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  after: (ms, fn) => {
    const t = setTimeout(fn, Math.min(ms, 2 ** 31 - 1));
    t.unref();
    return () => clearTimeout(t);
  },
};

/** A clock a test moves by hand: `sleep` advances it, so a wait loop runs without waiting. */
export class VirtualClock implements Clock {
  #ms: number;
  constructor(startMs: number) {
    this.#ms = startMs;
  }
  now = (): number => this.#ms;
  advance(seconds: number): void {
    this.#ms += seconds * 1000;
  }
  sleep = async (ms: number): Promise<void> => {
    this.#ms += ms;
  };
}

/** An instant as the documents write it: whole seconds, `YYYY-MM-DDTHH:MM:SSZ`. */
export function iso(ms: number): string {
  return new Date(Math.floor(ms / 1000) * 1000).toISOString().replace(".000Z", "Z");
}
