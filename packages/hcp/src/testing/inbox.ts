import type { AnswerInbox, InboundAnswer } from "../connect.js";

/** An inbox a test feeds by hand. */
export class ScriptedInbox implements AnswerInbox {
  readonly #handlers = new Set<(a: InboundAnswer) => void>();
  closed = false;
  onAnswer(handler: (a: InboundAnswer) => void): () => void {
    this.#handlers.add(handler);
    return () => this.#handlers.delete(handler);
  }
  deliver(answer: InboundAnswer): void {
    for (const h of [...this.#handlers]) h(answer);
  }
  close(): void {
    this.closed = true;
  }
}
