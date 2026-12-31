# The SDK interface (version 0.1, draft)

Normative for every binding in this kit. Source: the design note `native-hcp-developer.md` §3.2 to §3.5 in the
VTI repository (the note wins over this file if they disagree; that is a bug here). The language-neutral contract tests
in `spec/contract/cases.json` hold this file's rules; each binding runs them.

The interface is named after HCP's operations, not after REST. It carries no module, no HTTP and no OAuth concept.
Sign-in is not part of it (note §3.4, two halves, later steps).

## Operations

Names are camelCase here and in TypeScript, snake_case in Rust. `spec/operations.json` lists them for the tests.

| Operation | HCP operation | Trust Task | Local or remote |
|---|---|---|---|
| `requestAccess` | grant request | `hcp/grants/request` | remote |
| `waitForGrant` | grant decision | resubmission on the thread | remote |
| `query` | Query | `hcp/entries/query` | remote |
| `getEntry` | Get entry | `hcp/entries/get` | remote |
| `createEntry` | Create | `hcp/entries/create` | remote |
| `reviseEntry` | Revise | `hcp/entries/revise` | remote |
| `withdrawEntry` | Withdraw | `hcp/entries/withdraw` | remote |
| `readGrant` | Read own grant | `hcp/grants/read-own` | remote |
| `relinquish` | Relinquish own grant | `hcp/grants/relinquish` | remote |
| `reportSharing` | Report onward sharing | `hcp/shares/report` | remote |
| `onEvent` | revocation, renewal, directive, expiry | `hcp/grants/revoked` and others | local subscription |
| `connections` | none | none | local |
| `confirm` | none | none | local |

The Trust Task column is for the reader. **No binding's public surface, and nothing in this directory's contract
cases, names a task URI.** The mapping lives inside a real implementation (step 4 onward).

Governance operations are not here; they belong to the person's Management Client.

## Connection and handle

`requestAccess` returns a `ConnectionInfo`. Its `id` is the **handle**: an opaque string the caller passes back. A handle
is not an access token and holds none. No operation returns, logs, or puts in an error or event an access token.

```
ConnectionInfo { id, state, confirmed, label, vta, matchNumber?, endedReason?, access?, expiresAt? }
  state:        "pending" | "granted" | "ended"
  confirmed:    boolean            (false on every new connection)
  matchNumber:  four decimal digits                          (state = pending only; see "The match number")
  endedReason:  "declined" | "denied" | "expired" | "revoked" | "relinquished"     (state = ended only)
  access:       { categories[], purposes[], actions[] }   actions are "read" and "write"   (state = granted)
  expiresAt:    Unix seconds, the grant's end            (state = granted)
```

Life of a connection: pending, granted, ended. It ends on a "no" (`declined`), a wrong number (`denied`), expiry
(`expired`), revocation (`revoked`) or relinquishment (`relinquished`). A wrong number denies the request, so the
application sees it as not connected. Ended is final; a new connection needs a new `requestAccess`.

The interface is the same for the code shown and the VTA known: a code belongs to the connect scan (step 4) and one scan
(step 10), which add a variant to `requestAccess`'s `target` (`{ vta }` is the only one in 0.1).

## The match number

Some wallets (Tessero Keyring) ask the person to type a four-digit number before they can approve a request. So a
**pending** connection carries `matchNumber`, from `requestAccess` on, and a granted or ended one does not.

- **The application MUST show it to the person while the connection is pending**, before or while it waits, for example
  "If your wallet asks for a number, type 4821". Without it the person cannot approve in such a wallet. A wrong number
  usually ends the request: the wallet gives one try. In Tessero Keyring a wrong number also counts toward its lockout,
  which stops it approving for a while.
- **The application MUST show it only in the session that started the request**, the page, app or terminal the person is
  using when they ask. It MUST NOT send it by email, push notification or chat, and MUST NOT show one visitor the number
  of another's request: a person who is handed a number for a request they did not start can approve it.
- It is computed by the client, not sent by the VTA: the first 4 bytes of
  `SHA-256(UTF-8(threadId) || 0x00 || UTF-8(clientVid))` as an unsigned big-endian integer, modulo 10000, in 4 digits
  with leading zeros. `threadId` is the grant request's thread and `clientVid` the client identity that issued it; the
  wallet computes the same from the consent request it receives (`spec/vectors/match-number.json`).
- It is a comparison, not a secret and not authentication: whoever sees the thread and the identity can compute it. The
  application never asks for it back and never checks it.

## Inputs and outputs

```
AccessRequest { target: { vta }, label, categories[], purposes[], actions[], grantType? = "temporary",
                purposeDescriptions?: { code: text }, requestingParty?: { type, id, name? } }
QueryRequest  { category?, purpose }
GetEntry      { ref, purpose }
QueryResult   { entries: Entry[], directives: Directive[], displayOnly }
EntryResult   { entry: Entry, directives: Directive[], displayOnly }
Entry         { ref, category, value, version }              value is text; version starts at 1
CreateEntry   { category, value, purpose, idempotencyKey }   returns Entry
ReviseEntry   { ref, value, purpose, expectedVersion }       returns Entry (version + 1)
WithdrawEntry { ref, purpose }                               returns {}
ReportSharing { entryRef, recipient, purpose }               returns {}
GrantInfo     { grantId, access, expiresAt, directives }     (readGrant)
Directive     { id, text }
Event         { type, connection, directive? }               type: "revoked" | "expired" | "renewed" | "directive"
```

`purposeDescriptions` gives the person a sentence for a purpose, by its code (a key that is not in `purposes` is
`malformed-request`); without one the code is sent as the description. `requestingParty` names who the application asks
for (`type` is `person` or `organization`); a provider shows it as stated by the application, not verified. A provider
may show its own description of a purpose it has configured.

Times are Unix seconds. **Assumption:** integers, not RFC 3339 strings (see `docs/assumptions.md`, A3).

## Rules

1. **A new connection is unconfirmed.** The application MUST show the visitor what arrived and have them confirm it
   (`confirm`) before it uses or stores it. Until `confirm`:
   - `query`, `getEntry` and `readGrant` work, and their results carry `displayOnly: true` (display only);
   - `createEntry`, `reviseEntry`, `withdrawEntry` and `reportSharing` fail with `not-connected`, reason
     `unconfirmed`, and **nothing is sent to the provider**;
   - `relinquish` works (ending is always safe).
   `confirm` is idempotent and local: it sends nothing. After it, results carry `displayOnly: false`.
2. **Operations on an ended connection** fail with the code of how it ended: `declined`, `expired`, `revoked`, and
   `not-connected` (reason `denied` or `relinquished`) for the others. `relinquish` on a relinquished connection is a
   no-op. A pending connection refuses everything but `waitForGrant`, `relinquish`, `connections` and `onEvent` with
   `not-connected`, reason `pending`. An unknown handle is `not-connected`, reason `unknown-connection`.
3. **`waitForGrant`** waits at most `timeoutSeconds` (default 30) and returns the connection: `granted`, or still
   `pending` if the person has not decided (call it again). It fails with `declined` after a "no", `not-connected`
   (reason `denied`) after a wrong number, and `expired` when the request's hold (provider policy, 300 seconds from the
   request in the fake) passes undecided. **A wrong number is told apart from a "no" only when the provider says which it
   was.** A VTI VTA does not (a refusal's cause is never on the wire), so there a wrong number reads `declined`; an
   application's message for `declined` should allow for both. `subject-unavailable`, `rate-limited` and `unreachable` pass: the connection
   is still `pending`; call it again. Any other refusal of the request ends the connection as `denied`, so that a request
   that can never succeed does not look open.
4. **Refusal is uniform.** A request outside the grant (a category or purpose it does not cover, an action it does not
   allow, an entry that is not there or has been withdrawn) is `scope-denied` with one fixed message whatever the
   reason (HCP 5.5), so a caller learns nothing about what exists.
5. **Writes are idempotent by key.** `createEntry` repeated with the same `idempotencyKey` and the same content returns
   the same entry and creates nothing twice; the same key with other content is `idempotency-conflict`.
   `reviseEntry` with an `expectedVersion` that is not the entry's current version is `version-conflict` and changes
   nothing.
6. **Grants are temporary** until P2 (4 hours by default, 24 at most). `grantType: "persistent"` is `not-supported`.
   Renewal, for a persistent grant, is internal and the caller sees a `renewed` event.
7. **Events** (`onEvent`) are delivered after the operation or clock step that caused them, once each, in order:
   `revoked` when the provider revokes, `expired` when a grant or an undecided request passes its end, `renewed` when
   a persistent grant renews, `directive` when a directive arrives. Directives also appear in the `directives` list of
   the result that carried them (query, getEntry, readGrant), once.
8. **A failure that is HCP's `invalidToken`** ends the connection as `revoked` (the family reads it as notice of
   revocation, HCP 6.2.2), emits `revoked`, and that one call returns `invalid-token`; later calls return `revoked`.
9. **Errors** have a code from `spec/errors.json`, a fixed message (never built from the token or the request), an
   optional `reason` (only for `not-connected`) and `retryAfter` seconds (only for `rate-limited`).
10. **Local operations** (`connections`, `confirm`, `onEvent`) succeed while the provider is unreachable.
    Remote ones fail `unreachable`.

## Persistence

Keeping grants across restarts (note §3.5) is behaviour of a real implementation, not of this interface: after a restart
a kept connection reappears in `connections` with the same handle, unconfirmed ones included. The in-memory fake keeps
nothing. Tests for it arrive with steps 2 and 4.

## Bindings

- TypeScript: `packages/interface` (`HcpClient`, `createFake`, `runContract`).
- Rust: `crates/vta-kit-interface` (`HcpClient`, `FakeHcp`, `contract::run_case`).

A real implementation (step 4, TypeScript; Rust gaps R1 to R4 live in the VTI repository) passes the same contract
cases by supplying a provider control for a local fake VTA.
