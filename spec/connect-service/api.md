# The connect service's local API (version 0.1, draft)

Normative for the connect service (`modules/connect-service`) and for any client of it. Source: design note
`native-hcp-developer.md` section 3.6 (the note wins). The service offers the SDK interface (`spec/interface.md`) as JSON
over loopback, for a language with no native library. **A supported language is one that has a native library** (note
section 3.1, rule 7): until the Python Trust Tasks library exists, Python applications use this service
(`examples/python-connect`), and when it exists they move to the native client.

**Proof stops at the service.** The service talks to the person's VTA over TSP or DIDComm and holds the client identity,
the grant handles and the access tokens. The application trusts what the service says; nothing the VTA signed reaches it.
**A person's keys stay in their VTA.**

## Transport and authentication

- `POST /v1/<operation>`, one per operation of `spec/operations.json`, plus `onEvent`. JSON object in (an empty body is
  `{}`), JSON object out, `Content-Type: application/json`. Bodies are at most 64 KiB.
- **Loopback only.** The service refuses to start on an address that is not loopback (`127.0.0.0/8`, `::1`; not
  `0.0.0.0`), and refuses a request whose `Host` is not a loopback name or address (a browser page that rebinds a name).
- **Every call carries `Authorization: Bearer <secret>`**, the secret the operator configured (at least 24 characters). A
  missing or wrong secret is `401` with `{"error": {"code": "unauthorized", ...}}`, the same answer whichever it was. The
  secret is compared in constant time and is never logged.
- The application's name comes from the service's configuration (`--app-name`): it is what the service reports in
  `discover`, and the source it gives to what the application writes. A connection's `label` is the caller's, as in the
  interface (a request with no `label` is `malformed-request`); the library keeps no label with a grant, so a connection
  restored after a restart carries the configured name as its `label`.

## Operations

The body is the interface's input with the connection named in `connection` (the `id` of a `ConnectionInfo`):

| Operation | Body | Result |
|---|---|---|
| `requestAccess` | `AccessRequest` (`target.vta`, `label`, `categories`, `purposes`, `actions`) | `ConnectionInfo` |
| `requestAccessPersistent` | as `requestAccess` (`grantType` absent or `persistent`) | `ConnectionInfo` |
| `waitForGrant` | `connection`, `timeoutSeconds?` (default 30, at most 120) | `ConnectionInfo` |
| `query` | `connection`, `category?`, `purpose` | `QueryResult` |
| `getEntry` | `connection`, `ref`, `purpose` | `EntryResult` |
| `createEntry` | `connection`, `category`, `value`, `purpose`, `idempotencyKey` | `Entry` |
| `reviseEntry` | `connection`, `ref`, `value`, `purpose`, `expectedVersion` | `Entry` |
| `withdrawEntry` | `connection`, `ref`, `purpose` | `{}` |
| `readGrant` | `connection` | `GrantInfo` |
| `relinquish` | `connection` | `{}` |
| `reportSharing` | `connection`, `entryRef`, `recipient`, `purpose` | `{}` |
| `confirm` | `connection` | `ConnectionInfo` |
| `connections` | `{}` | `{"connections": [ConnectionInfo]}` |
| `discover` | `{}` | what the service is, its operations, and `proofStopsAt: "service"` (note section 3.1, rule 6) |
| `onEvent` | `after?`, `waitSeconds?` (at most 30) | `{"events": [Event], "cursor": n}` |

**The match number.** A pending `ConnectionInfo` (from `requestAccess`, `requestAccessPersistent`, `waitForGrant` and
`connections`) carries `matchNumber`, four digits the service computes from the request's thread and its client identity.
The application shows it to the person: some wallets ask for it before approving (`spec/interface.md`, "The match
number"). Show it only in the session that started the request: never by email, push or chat, and never one visitor's
number to another. A wrong number ends the request and also counts toward Tessero Keyring's lockout.

The rules of `spec/interface.md` hold as written: a new connection is unconfirmed, and until `confirm` reads are display
only and writes fail `not-connected` (reason `unconfirmed`) with nothing sent to the VTA; errors carry one fixed message;
a request outside the grant is `scope-denied` whatever the reason.

**Grants to keep.** `requestAccess` is temporary only, as in the interface: `grantType: "persistent"` there is
`not-supported`. `requestAccessPersistent` is one operation beside the interface, as the TypeScript client's
`requestAccessPersistent`. The person decides separately whether to keep the grant. A kept one has `persistent: true` on
its `ConnectionInfo` and no `expiresAt` unless the grant names an end. `readGrant` also omits `expiresAt` for a grant with
none. Its token is renewed by the service with the client's key, with a `renewed` event. A renewal the VTA refuses only for
now fails that call with `subject-unavailable` and the connection stays `granted`; one refused for good ends the connection,
and that call and every later one say how (`expired`, or `revoked`). One they did not keep is an ordinary temporary grant.
The VTA issues nothing on the approval alone: it waits for that choice until `electBy`, the request's hold plus the VTA's
election window (5 minutes by default, 1 to 60), and then issues the grant temporary. So such a request can stay `pending`
after it is approved, for up to 10 minutes by default. Call `waitForGrant` again: it is what asks the VTA about a held
request (`connections` reports what was last heard). The service keeps it pending for its hold
plus `--election-window-seconds` (3600, the longest a VTA allows), so the VTA's answer ends it. A wallet with no election
screen cannot elect: its approval becomes a temporary grant at `electBy`.

**Events.** `onEvent` is a cursor, not a callback. With no `after`, it starts a subscription: `{"events": [], "cursor": n}`.
With `after: n` it answers the events after `n` (waiting up to `waitSeconds` for one) and the cursor to ask from next. An
event is `{type, connection, directive?}` with `connection` the id. The service keeps the last 1000. A connection has one
terminal event (`revoked` or `expired`).

**Errors.** A failure is `{"error": {"code", "message", "reason"?, "retryAfter"?}}` with the interface's code and its fixed
message. The HTTP status is a convenience: `400` malformed-request, `403` scope-denied, `409` conflict codes and
not-connected, `410` ended connections (declined, expired, revoked) and invalid-token, `429` rate-limited, `501`
not-supported and unsupported-version, `502` unreachable, `503` the rest. A caller reads the `code`.

**No token.** No response and no log line holds an access token, a client key or the secret. The service logs the
operation name and the outcome, never a body.

## Restarts

The service keeps each client identity and each granted connection sealed in its state directory, written before a grant
is reported as granted. After a restart a kept connection is back under the **same id**, with its confirmed state. Before
it is served from, the service asks the VTA about it (`read-own`), so a revocation made while it was down ends the
connection. A request still undecided when the service stopped is not kept: the application asks again. A grant past its
end reads as `expired`.

An ended connection is kept too, with how it ended: after a restart it is listed as `ended` with the same `endedReason`,
and an operation on it fails as it did before (the latest 1000 are remembered).

## What is not here

- A connection by a code shown (the connect scan, one scan) is not offered: the target is a VTA the application names.
- A wrong match number is not told apart from a "no" (`declined`): the VTA does not send the cause of a refusal, so
  nothing in the service ends a connection as `denied` after a number.
- `rate-limited`'s `retryAfter` is not reported: the Rust library does not carry the VTA's value through its error
  (`docs/assumptions.md`, S13-6).
