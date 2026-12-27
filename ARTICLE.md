# How to Make a Sanity Webhook Receiver Safe to Retry, Restart, and Reorder

You publish a post in Sanity Studio. Your webhook fires, your handler
updates the search index — and then the same delivery arrives again.
Nothing is broken: Sanity webhooks use at-least-once delivery with
retries, because losing a content change is worse than repeating one.
The bug is in receivers that assume exactly-once. This tutorial builds
a Node.js receiver where a repeat, a late older revision, and a restart
of your own process are all harmless, and proves each case with a test
you can run.

## Prerequisites

- Node.js 22 or newer (the durable store uses the built-in
  `node:sqlite`; the receiver itself needs Node 18+ for
  `@sanity/webhook` v4).
- A Sanity project with a GROQ-powered webhook, if you want to point a
  real delivery at the receiver. The tests do not need one: they sign
  payloads locally with a test secret.
- The webhook secret from sanity.io/manage, kept in an environment
  variable, never in git.

Your GROQ projection must include `_id`, `_rev`, and `_updatedAt`.
Without `_id` and `_rev` the receiver cannot name the revision it is
applying; without `_updatedAt` it cannot order revisions.

## Tested environment

| Component | Configuration |
|---|---|
| Runtime | Node.js v24.22.1 (local), Node 22 (CI) |
| Signature helper | `@sanity/webhook` 4.0.4 |
| Durable store | `node:sqlite` (built in, no extra dependency) |
| Testing date | 27 December 2026 |
| Source | https://github.com/Sisca876/sanity-webhook-sync |
| Result | `npm test` — 30/30 PASS, captured in `TEST-OUTPUT.txt` |

Honest scope: this is a self-initiated sample, not client work. No live
Sanity project was connected during testing; deliveries were signed
locally exactly as Sanity signs them, and the HTTP tests run over a
real local server. Wiring a real project is the one step left to you.

## Architecture

```
Sanity publish
  -> POST /webhook (raw body, sanity-webhook-signature header)
  -> Gate 1 verify signature on raw bytes
  -> Gate 2 reject stale timestamp (> 5 minutes)
  -> Gate 3 dedupe on _id@_rev + skip older _updatedAt
  -> atomic claim in durable store (lease)
  -> your apply() — search index, cache, downstream API
```

Each gate returns a deliberate status: 401 for unverifiable or stale
deliveries, 400 for malformed payloads, 409 when the same revision
arrives with different content, 503 when another process is mid-apply
(retryable), 500 when your apply throws (retryable), and 200 for both
"applied" and "safely skipped", so Sanity stops retrying work that is
done or deliberately ignored.

## Implementation

### 1. Verify on the raw body

Sanity signs deliveries when you set a secret. The
`sanity-webhook-signature` header carries a millisecond timestamp and
an HMAC-SHA256 over `timestamp.rawBody`. Use the official helper and
feed it the exact bytes you received (`handler.js`):

```js
import {isValidSignature} from '@sanity/webhook'
const valid = await isValidSignature(rawBody, signatureHeader, secret)
```

Expected result: `true` for a genuine delivery, `false` for a tampered
one. Verify by running the test suite below — "tampered body rejected
401" and "re-serialized JSON fails raw-body verify" pin this down.

### 2. Reject stale timestamps

A valid signature on an old request is still a replay risk. The header
timestamp is in milliseconds; reject anything older than five minutes.
A captured delivery then has a short, useless life.

### 3. Dedupe on `_id@_rev`, and record only after success

Together, `_id` and `_rev` name one exact revision of one document —
precisely the unit that must apply once:

- Same `_id@_rev`, same payload: redelivery. Return 200, do nothing.
- Same `_id`, new `_rev`: a real edit. Apply it.
- Same `_id@_rev`, different payload: something is wrong upstream.
  Return 409 instead of silently overwriting.

The obvious implementation records the key, then applies. If the apply
throws — search index down, downstream timeout — the redelivery hits
the recorded key and returns 200 without doing anything. The update is
lost, silently, and every counter looks healthy. Record the key only
after a successful apply and return a retryable 500 on failure, so
Sanity's retry actually retries. Concurrent copies collapse onto one
in-flight attempt: 20 copies of the same delivery produce a single
apply. A negative-control test proves the naive record-first handler
really does lose the update.

### 4. Skip revisions that arrive out of order

At-least-once delivery can also reorder. If revision B (10:05) lands
before revision A (10:00), dedupe alone applies A second and your
index serves stale content with no error anywhere. Track the newest
applied `_updatedAt` per document and skip, with 200, any revision
older than it. Equal timestamps still apply, because `_rev` differs
and ordering within the same second is unknowable. A missing
`_updatedAt` applies as before: a projection you cannot order should
degrade to dedupe-only, not to dropping content. Handling is
serialized per document so the stale check always sees completed
applies.

### 5. Persist the store, and claim atomically

Deploys restart your receiver, and Sanity's retry schedule does not
care. With an in-memory store, the first redelivery after a restart
looks brand new and applies again — the exact duplicate this guide
exists to prevent, scheduled by your own deploy pipeline. The repo
ships `store.js`, a durable store on Node's built-in SQLite behind the
same interface: seen keys and newest-applied timestamps survive a
restart, proven by tests that close and reopen the store.

Record-after-success has one remaining hole: two processes can both
pass the dedupe check before either records, and a process can crash
after claiming work but before finishing it. The durable store closes
both with a pending claim. Before applying, the receiver atomically
inserts a `pending` claim for `_id@_rev`; exactly one process wins.
Losers get a retryable 503 — not a no-op, because the winner might
still fail. If the winner crashes mid-apply, its claim carries a
lease: after it expires, the next redelivery reclaims the key and
applies, instead of the update being blocked forever by a dead
process.

For multi-process production, let your database arbitrate the same
way — a unique constraint is the lock, with no check-then-insert race:

```sql
CREATE TABLE processed_revisions (
  document_id text NOT NULL,
  revision    text NOT NULL,
  payload_hash text NOT NULL,
  processed_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (document_id, revision)
);
```

```sql
INSERT INTO processed_revisions (document_id, revision, payload_hash)
VALUES ($1, $2, $3)
ON CONFLICT (document_id, revision) DO NOTHING
RETURNING document_id;
```

If a row comes back, you won the race: apply the sync, ideally in the
same transaction. If no row comes back, compare the stored hash:
equal means redelivery (200), different means the same revision
arrived with different content, which should page a human. Redis
`SET key NX` or a DynamoDB conditional put play the same role;
Postgres is the worked example, not a requirement.

### 6. Run the deployable server

`server.js` is a dependency-free Node HTTP receiver that reads the raw
stream untouched. Set the secret and start it:

```bash
SANITY_WEBHOOK_SECRET=your_secret node server.js
```

Expected output: `listening on /webhook`. Point your Sanity webhook at
`POST /webhook` on that host. The secret in `.env.example` is a
placeholder — replace it with the real value from sanity.io/manage and
keep the real value out of git.

## Verification

Run the full suite from a clean checkout:

```bash
npm install && npm test
```

Expected output ends with `30/30 PASS` (full capture in
`TEST-OUTPUT.txt`). What was actually tested:

| Test | Expected behaviour | Actual result |
|---|---|---|
| Valid delivery | Applied once | PASS |
| Redelivery, same `_id@_rev` | 200 no-op | PASS |
| New revision | Applied | PASS |
| Tampered body / missing signature | 401 | PASS |
| Stale timestamp (replay) | 401 | PASS |
| Re-serialized JSON | Signature fails, 401 | PASS |
| Same key, different payload | 409 | PASS |
| 20 concurrent deliveries | One apply | PASS |
| Apply throws, then redelivery | 500, then applies (not lost) | PASS |
| Malformed JSON / missing `_rev` | 400, no crash | PASS |
| Secret rotation (old + new) | Both verify | PASS |
| Older revision arriving late | Skipped, newer content kept | PASS |
| End-to-end HTTP (signed, duplicate, tampered) | Apply / no-op / 401 | PASS |
| Restart with SQLite store | Redelivery still no-op, stale guard holds | PASS |
| Two processes, same revision | One applies, other gets 503 | PASS |
| Crashed claim, lease expired | Redelivery reclaims and applies | PASS |
| Naive record-first handler (negative control) | Loses the update | PASS (failure reproduced) |

Duplicates are normal traffic, so count them in production: deliveries
received, applied, and deduplicated. Received minus applied should
roughly equal deduplicated; if applied ever exceeds distinct
revisions, your gate has a hole. Log `_id`, `_rev`, and the gate
decision on every delivery — when an editor asks "why didn't my change
sync?", that log is the answer in one grep.

## Troubleshooting

### Problem: every legitimate delivery fails verification

Error: `401 invalid signature` on deliveries you know Sanity sent.

Cause: a framework parsed the JSON first and something re-serialized
it. Whitespace or key order changed, so the HMAC changed.

Diagnosis: check whether a JSON body parser runs before your handler.
The test "re-serialized JSON fails raw-body verify" reproduces this
exactly: the same payload, pretty-printed, fails verification.

Solution: read the body as raw text, verify, then parse — as
`server.js` does with the untouched request stream.

Verification: `npm test` shows the re-serialized case rejected and the
raw case applied.

### Problem: an update never reached the index, but logs look healthy

Error: none. That is the problem.

Cause: the dedupe key was recorded before applying, the apply threw,
and the redelivery returned 200 as a "duplicate".

Diagnosis: compare applied count against distinct revisions received.
The negative-control test reproduces the loss with a naive handler.

Solution: record only after a successful apply; return a retryable
500 on failure so the redelivery does the work.

Verification: "apply failure returns retryable 500" and "redelivery
after failure applies (not lost)" pass.

### Problem: stale content after a fast sequence of edits

Cause: revisions arrived out of order and the older one applied last.

Solution: include `_updatedAt` in the projection and skip revisions
older than the newest applied.

Verification: "older revision arriving late is stale-noop, not
applied" passes.

## Limitations

- No live Sanity project was connected in testing; deliveries were
  signed locally with a test secret. The signing scheme and helper are
  Sanity's official ones, but a real project round-trip is unproven
  here and stated as such.
- SQLite is single-writer: right for one process, wrong for several.
  Multi-process needs the database-arbitrated claim above.
- If a crash happens after the downstream write but before the claim
  completes, the reclaimed redelivery applies again. No receiver-side
  protocol can make an external write atomic, so the downstream write
  itself should still be idempotent. The lease narrows the window to
  that single instant; it does not erase it.
- Equal `_updatedAt` values cannot be ordered; both revisions apply.

## Conclusion

At-least-once delivery is a feature; idempotent handlers are how you
collect on it. Verify on the raw body, reject stale timestamps, dedupe
on `_id@_rev`, record only after success, skip out-of-order revisions,
and persist the claim — then a repeat, a reorder, or your own deploy
restart stops being an incident. Clone the repo, run `npm test`, and
point a real GROQ-powered webhook at `server.js` to watch a publish
flow through all the gates.

## References

- `@sanity/webhook` toolkit documentation: https://github.com/sanity-io/webhook-toolkit/blob/HEAD/README.md
- Sample source and tests: https://github.com/Sisca876/sanity-webhook-sync
