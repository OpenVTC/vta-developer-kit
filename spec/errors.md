# Error codes

The machine-readable list is `spec/errors.json`; the contract cases fail if a code has no case. Codes are kebab-case.

HCP's nine Core errors (HCP 5.5) keep their HCP names. Six are the kit's own (note §3.2).

| Code | Origin | Meaning for the caller | Wire (Trust Task carriage) |
|---|---|---|---|
| `malformed-request` | HCP | the input is invalid; fix it | `malformedRequest` |
| `invalid-token` | HCP | the provider no longer accepts the grant's evidence; the connection has ended as revoked (rule 8) | `hcp:invalidToken` |
| `scope-denied` | HCP | outside the grant; one fixed message; do not ask again | `permissionDenied` |
| `idempotency-conflict` | HCP | the key was used with other content | `idConflict`, `idempotencyKeyReused` |
| `version-conflict` | HCP | `expectedVersion` is stale; read the entry again | `hcp:versionConflict` |
| `credential-invalid` | HCP | a credential in the entry fails verification | `hcp:credentialInvalid` |
| `subject-unavailable` | HCP | the person's context is not reachable now; retry later | `unavailable` |
| `rate-limited` | HCP | slow down; `retryAfter` seconds | `unavailable` with `retryAfter` |
| `unsupported-version` | HCP | the provider does not speak the version | `unsupportedVersion` |
| `not-supported` | kit | this implementation does not offer it (a persistent grant before P2; `createEntry` on a client without it) | none |
| `unreachable` | kit | the VTA or its mediator could not be reached | none |
| `declined` | kit | the person said no | a decline answer |
| `expired` | kit | the grant, or the undecided request, ran out | local |
| `revoked` | kit | the person or provider ended the grant | `hcp/grants/revoked`, or `hcp:invalidToken` |
| `not-connected` | kit | there is no usable connection; `reason` says why | local |

`not-connected` reasons: `pending`, `unconfirmed`, `denied` (a wrong number, the provider's policy, or another refusal of the
request that asking again does not change), `relinquished`, `unknown-connection`.

A request for access: `subject-unavailable`, `rate-limited` and `unreachable` pass. From `waitForGrant` the connection is still
`pending` and the call may be repeated; from `requestAccess` there is no connection yet, and the application may ask again later
(after `unreachable` the first request may have arrived all the same). Any other error is lasting: from `waitForGrant` the
connection has ended, and from `requestAccess` the same request will be refused again.

Provider-side HCP errors never carry the access token, and neither does any kit error: messages are fixed strings per
code (see `spec/errors.json`).

What a caller can read is the kit's `code` from the table, with `reason` or `retryAfter` where they apply. The wire code, `message`
and `details` a provider sent are not available: a code the kit does not know is `subject-unavailable`, or `not-connected`
(reason `denied`) when it refuses a request for access and is not marked `retryable`.
