/**
 * How the client reaches the VTA: one document out and its reply back, on TSP or DIDComm (never REST, where `hcp/*` is
 * refused). The wires here use the published packages for the crypto and take their carrier (the mediator session) from
 * the host, so a test can put a local fake VTA on the other end.
 */
import type { TrustTaskDocument } from "@openvtc/trust-tasks/runtime";
import { advertisedSender, packTrustTask, unpackTrustTask } from "@openvtc/trust-tasks-tsp";

export type Doc = TrustTaskDocument<any>;

export class WireError extends Error {
  constructor(message = "The VTA could not be reached.") {
    super(message);
    this.name = "WireError";
  }
}

export interface HcpWire {
  readonly transport: "tsp" | "didcomm";
  /** Send `document` and answer the VTA's reply document. Throws `WireError` when it cannot be reached. */
  exchange(document: Doc): Promise<Doc>;
  /** Send `document`; no reply expected (the acknowledgement of a notice). */
  send(document: Doc): Promise<void>;
  /** What the VTA pushes unasked. The handler may answer with the document to send back. */
  onInbound(handler: (document: Doc) => Promise<Doc | undefined> | Doc | undefined): () => void;
  /**
   * Told by a host that read a document from somewhere else than this wire (the site's inbox, before a wire exists) which
   * carrier thread it arrived on, so that its answer goes back there. Optional: only a DIDComm wire needs it.
   */
  inboundThread?(document: Doc, thread: string): void;
  close(): void;
}

/** The binding envelope a Trust Task rides in on DIDComm (`https://trusttasks.org/binding/didcomm/0.1/envelope`). */
export const DIDCOMM_ENVELOPE = "https://trusttasks.org/binding/didcomm/0.1/envelope";

// ── TSP ──────────────────────────────────────────────────────────────────────

/** Moves sealed TSP frames to and from the VTA, through the client's mediator session. Supplied by the host. */
export interface TspCarrier {
  request(frame: Uint8Array): Promise<Uint8Array>;
  send(frame: Uint8Array): Promise<void>;
  onFrame(handler: (frame: Uint8Array) => Promise<void> | void): () => void;
  close(): void;
}

export interface TspParty {
  vid: string;
  signingKey: Uint8Array; // private, ours
  decryptionKey: Uint8Array; // private, ours
}
export interface TspPeer {
  vid: string;
  signingPublicKey: Uint8Array;
  encryptionPublicKey: Uint8Array;
}

/** A Trust Task as a Direct TSP 1.0 message (HPKE sealed, signed), on a carrier. */
export class TspWire implements HcpWire {
  readonly transport = "tsp" as const;
  constructor(
    private readonly me: TspParty,
    private readonly peer: TspPeer,
    private readonly carrier: TspCarrier,
  ) {}

  private async seal(document: Doc): Promise<Uint8Array> {
    return packTrustTask(document as unknown as Record<string, unknown>, {
      senderVid: this.me.vid,
      receiverVid: this.peer.vid,
      keys: { senderSigningKey: this.me.signingKey, receiverEncryptionKey: this.peer.encryptionPublicKey },
    });
  }

  private async open(frame: Uint8Array): Promise<Doc> {
    if (advertisedSender(frame) !== this.peer.vid) throw new WireError("A frame is not from the VTA.");
    const unpacked = await unpackTrustTask(frame, {
      recipientVid: this.me.vid,
      keys: { receiverDecryptionKey: this.me.decryptionKey, senderSigningKey: this.peer.signingPublicKey },
    });
    return unpacked.document as unknown as Doc;
  }

  async exchange(document: Doc): Promise<Doc> {
    try {
      return await this.open(await this.carrier.request(await this.seal(document)));
    } catch (e) {
      throw e instanceof WireError ? e : new WireError();
    }
  }

  async send(document: Doc): Promise<void> {
    try {
      await this.carrier.send(await this.seal(document));
    } catch {
      throw new WireError();
    }
  }

  onInbound(handler: (document: Doc) => Promise<Doc | undefined> | Doc | undefined): () => void {
    return this.carrier.onFrame(async (frame) => {
      let document: Doc;
      try {
        document = await this.open(frame);
      } catch {
        return; // a frame that does not open is dropped, never answered
      }
      const reply = await handler(document);
      if (reply) await this.send(reply);
    });
  }

  close(): void {
    this.carrier.close();
  }
}

// ── DIDComm ──────────────────────────────────────────────────────────────────

/**
 * What `@openvtc/vti-didcomm-js`'s `VtaMediatorClient` offers (`connectVtaViaMediator` returns one): authcrypt to the
 * VTA through the mediator, and the reply correlated on the thread, authenticated as the VTA.
 */
export interface DidcommLink {
  sendAndWait(type: string, body: object, timeoutMs?: number): Promise<{ body?: unknown }>;
  /**
   * Answer a message the VTA sent: a message with `thid` set to the id (or `thid`) of the one it answers, sent without
   * waiting for a reply. The VTA waits on that thread (leg B of a one scan), so an answer on any other is lost. Optional:
   * a link without it answers with `sendAndWait`, as before.
   */
  reply?(type: string, body: object, thid: string): Promise<void>;
  /** Called with what the VTA pushes (the `onMessage` of the underlying mediator session): the message, `id` and `thid` included when it has them. */
  onPush?(handler: (message: { id?: string; thid?: string; body?: unknown }) => Promise<void> | void): () => void;
  close(): void;
}

/** A Trust Task as the body of a DIDComm authcrypt message, in the binding envelope, through the mediator. */
export class DidcommWire implements HcpWire {
  readonly transport = "didcomm" as const;
  /** The DIDComm thread each inbound document arrived on, by the document's `id` and `threadId`: where its answer goes. */
  readonly #threads = new Map<string, string>();
  constructor(
    private readonly link: DidcommLink,
    private readonly timeoutMs = 30_000,
  ) {}

  async exchange(document: Doc): Promise<Doc> {
    let reply: { body?: unknown };
    try {
      reply = await this.link.sendAndWait(DIDCOMM_ENVELOPE, document, this.timeoutMs);
    } catch {
      throw new WireError();
    }
    const body = reply.body as Doc | undefined;
    if (!body || typeof body !== "object" || typeof body.type !== "string") throw new WireError("The VTA's reply is not a Trust Task.");
    return body;
  }

  inboundThread(document: Doc, thread: string): void {
    for (const key of [document.threadId, document.id]) if (typeof key === "string") this.#threads.set(key, thread);
    while (this.#threads.size > 256) this.#threads.delete(this.#threads.keys().next().value as string);
  }

  async send(document: Doc): Promise<void> {
    // An answer (a `#response` document) to something the VTA sent goes back on that message's thread, with no wait.
    // Anything else is a new message: the mediator client answers requests; an acknowledgement's reply is not needed.
    const thid = typeof document.type === "string" && document.type.endsWith("#response") ? this.#threads.get(String(document.threadId ?? "")) : undefined;
    try {
      if (thid !== undefined && this.link.reply) await this.link.reply(DIDCOMM_ENVELOPE, document, thid);
      else await this.link.sendAndWait(DIDCOMM_ENVELOPE, document, this.timeoutMs);
    } catch {
      // A notice's acknowledgement that cannot be sent is retried by the VTA.
    }
  }

  onInbound(handler: (document: Doc) => Promise<Doc | undefined> | Doc | undefined): () => void {
    return (
      this.link.onPush?.(async (message) => {
        const body = message.body as Doc | undefined;
        if (!body || typeof body.type !== "string") return;
        const thread = message.thid ?? message.id;
        if (thread !== undefined) this.inboundThread(body, thread);
        const reply = await handler(body);
        if (reply) await this.send(reply);
      }) ?? (() => undefined)
    );
  }

  close(): void {
    this.link.close();
  }
}
