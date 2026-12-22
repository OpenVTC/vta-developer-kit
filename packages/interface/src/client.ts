import type {
  AccessRequest,
  ConnectionId,
  ConnectionInfo,
  CreateEntryRequest,
  Entry,
  EntryResult,
  GetEntryRequest,
  GrantInfo,
  HcpEvent,
  QueryRequest,
  QueryResult,
  ReportSharingRequest,
  ReviseEntryRequest,
  WithdrawEntryRequest,
} from "./types.js";

/**
 * The SDK interface (spec/interface.md), named after HCP's operations. Every method may throw `HcpError`.
 * No method returns, logs, or puts in an error or event an access token.
 */
export interface HcpClient {
  requestAccess(request: AccessRequest): Promise<ConnectionInfo>;
  waitForGrant(connection: ConnectionId, options?: { timeoutSeconds?: number }): Promise<ConnectionInfo>;
  query(connection: ConnectionId, request: QueryRequest): Promise<QueryResult>;
  getEntry(connection: ConnectionId, request: GetEntryRequest): Promise<EntryResult>;
  createEntry(connection: ConnectionId, request: CreateEntryRequest): Promise<Entry>;
  reviseEntry(connection: ConnectionId, request: ReviseEntryRequest): Promise<Entry>;
  withdrawEntry(connection: ConnectionId, request: WithdrawEntryRequest): Promise<void>;
  readGrant(connection: ConnectionId): Promise<GrantInfo>;
  relinquish(connection: ConnectionId): Promise<void>;
  reportSharing(connection: ConnectionId, request: ReportSharingRequest): Promise<void>;
  /** Subscribe to events; returns the unsubscribe function. Local. */
  onEvent(handler: (event: HcpEvent) => void): () => void;
  /** Every connection this client holds. Local. */
  connections(): ConnectionInfo[];
  /** The visitor confirms what arrived. Local; sends nothing. Idempotent. */
  confirm(connection: ConnectionId): ConnectionInfo;
}

/**
 * What a contract run needs besides the client: a way to play the provider (the person's VTA and phone). The fake
 * implements it directly; a real implementation's tests implement it over a local fake VTA.
 */
export interface ProviderControl {
  /**
   * The person answers: "approve", "decline" (a no), or "deny" (a wrong number or a policy refusal).
   * The control methods may be asynchronous (a real implementation's provider sends documents); the contract runner
   * awaits each one before its next step.
   */
  decide(connection: ConnectionId, decision: "approve" | "decline" | "deny"): void | Promise<void>;
  /** The provider or the person revokes the grant. */
  revoke(connection: ConnectionId): void | Promise<void>;
  /** Let the provider's clock pass; expiries fire. */
  advance(seconds: number): void | Promise<void>;
  /** The next remote operation fails with this HCP code (consumed once). */
  failNext(code: "invalid-token" | "credential-invalid" | "subject-unavailable" | "rate-limited" | "unsupported-version"): void;
  setReachable(reachable: boolean): void;
  /** Queue a directive to arrive with the next query, get or read-own. */
  addDirective(connection: ConnectionId, text: string): void | Promise<void>;
  /** Access tokens the provider has issued. For tests only: a caller never sees them. */
  issuedTokens(): string[];
  /** How many write operations (create, revise, withdraw, report) reached the provider. */
  writesReceived(): number;
}
