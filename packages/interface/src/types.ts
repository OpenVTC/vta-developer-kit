/** The opaque handle of a connection. It is not an access token and holds none. */
export type ConnectionId = string & { readonly __connection: unique symbol };

export type Action = "read" | "write";
export type EndedReason = "declined" | "denied" | "expired" | "revoked" | "relinquished";

export interface Access {
  categories: string[];
  purposes: string[];
  actions: Action[];
}

/** The person or organization the application asks for (HCP `requestingParty`). */
export interface RequestingParty {
  type: "person" | "organization";
  id: string;
  /** What the person is shown. Stated by the application: a provider marks it as not verified. */
  name?: string;
}

export interface AccessRequest {
  /** Only `{ vta }` in 0.1; the connect scan and one scan add variants. */
  target: { vta: string };
  label: string;
  categories: string[];
  purposes: string[];
  /** A sentence for the person about a purpose, by its code. A provider may show its own instead. Unset, the code is sent. */
  purposeDescriptions?: Record<string, string>;
  requestingParty?: RequestingParty;
  actions: Action[];
  /** "temporary" (default). "persistent" is `not-supported` until P2. */
  grantType?: "temporary" | "persistent";
}

export interface ConnectionInfo {
  id: ConnectionId;
  state: "pending" | "granted" | "ended";
  confirmed: boolean;
  label: string;
  vta: string;
  /**
   * Four digits, on a pending connection only. The application MUST show them to the person: some wallets ask for them
   * before approving (spec/interface.md, "The match number").
   */
  matchNumber?: string;
  endedReason?: EndedReason;
  access?: Access;
  /** Unix seconds. */
  expiresAt?: number;
}

export interface Entry {
  ref: string;
  category: string;
  value: string;
  version: number;
}

export interface Directive {
  id: string;
  text: string;
}

export interface QueryRequest {
  category?: string;
  purpose: string;
}
export interface GetEntryRequest {
  ref: string;
  purpose: string;
}
export interface CreateEntryRequest {
  category: string;
  value: string;
  purpose: string;
  idempotencyKey: string;
}
export interface ReviseEntryRequest {
  ref: string;
  value: string;
  purpose: string;
  expectedVersion: number;
}
export interface WithdrawEntryRequest {
  ref: string;
  purpose: string;
}
export interface ReportSharingRequest {
  entryRef: string;
  recipient: string;
  purpose: string;
}

export interface QueryResult {
  entries: Entry[];
  directives: Directive[];
  /** True until the connection is confirmed. */
  displayOnly: boolean;
}
export interface EntryResult {
  entry: Entry;
  directives: Directive[];
  displayOnly: boolean;
}
export interface GrantInfo {
  grantId: string;
  access: Access;
  expiresAt: number;
  directives: Directive[];
}

export interface HcpEvent {
  type: "revoked" | "expired" | "renewed" | "directive";
  connection: ConnectionId;
  directive?: Directive;
}
