# Your Sanity webhook fired twice. Your sync shouldn't.

You publish a post in Sanity Studio. Your webhook fires, your handler
updates the search index — and then the same delivery arrives again.
Nothing is broken: Sanity webhooks use at-least-once delivery, with
retries, because losing a content change is worse than repeating one.
The bug is in handlers that assume exactly-once. This guide builds a
receiver where a repeat is harmless.

## Gate 1: verify, on the raw body

Sanity signs deliveries when you set a secret. The
`sanity-webhook-signature` header carries a timestamp and an
HMAC-SHA256 over `timestamp.rawBody`. Use the official helper and feed
it the exact bytes you received:

```js
import {isValidSignature} from '@sanity/webhook'
const valid = await isValidSignature(rawBody, signatureHeader, secret)
```

The classic failure: a framework parses JSON first, you re-serialize
it, and verification fails on every legitimate delivery — whitespace
changed, so the HMAC changed. Read the body as text, verify, then
parse. One of the sample's tests proves this trap: the same payload
pretty-printed fails verification, as it should.

## Gate 2: freshness

A valid signature on an old request is still a replay risk. The header
timestamp is in milliseconds; reject anything older than five minutes.
A captured delivery then has a short, useless life.

## Gate 3: dedupe on `_id@_rev`

Your GROQ projection decides what the payload carries — include `_id`
and `_rev`. Together they name one exact revision of one document,
which is precisely the unit that must apply once:

- Same `_id@_rev`, same payload: redelivery. Return 200, do nothing.
- Same `_id`, new `_rev`: a real edit. Apply it.
- Same `_id@_rev`, different payload: something is wrong upstream.
  Return 409 loudly instead of silently overwriting.

Collapse concurrent copies onto one in-flight attempt, so 20 copies
of the same delivery produce a single apply — tested, not asserted.

## The trap inside the dedupe gate: record after success

The obvious implementation records the key, then applies. If the apply
throws — search index down, downstream timeout — the redelivery now
hits the recorded key and returns 200 without doing anything. The
update is lost, silently, and every counter looks healthy. The sample
records the key only after a successful apply and returns a retryable
500 on failure, so Sanity's retry actually retries. Concurrent copies
collapse onto the single in-flight attempt instead of racing the map.
Three tests pin this down: failure returns 500, the redelivery then
applies, and only the redelivery after success is a no-op. Malformed
JSON and a projection that forgot `_rev` get a loud 400 rather than a
crash or a dedupe key of `undefined@undefined`. Secret rotation is
the same shape of problem: accept the old and new secret side by side
while you roll the webhook config, then drop the old one.

## Failure modes at a glance

| Delivery | Gate decision | Result |
|---|---|---|
| First, valid | verify, fresh, unseen key | apply, record key |
| Redelivery, same revision | seen key, same payload | 200 no-op |
| New revision | unseen key | apply |
| Tampered / re-serialized body | signature fails | 401 |
| Captured, replayed late | stale timestamp | 401 |
| Apply throws downstream | key not recorded | 500, redelivery retries |
| Same key, different payload | conflict | 409, page a human |

## Honest limits

The default dedupe store is an in-memory map: single process, gone on
restart. The repo also ships `store.js`, a durable store on Node's
built-in SQLite (`node:sqlite`, no extra dependency) behind the same
interface — seen keys and newest-applied timestamps survive a restart,
and three tests prove it by closing and reopening the store. SQLite is
single-writer, so multi-process production still needs the database to
arbitrate — a unique constraint on `(_id, _rev)`, insert-first, apply
only if your insert won. The sample also uses a local test secret and no live Sanity
project; wire your real secret from sanity.io/manage, keep it out of
git, and point a real GROQ-powered webhook at the handler to watch a
publish flow through all three gates.

Twenty-six tests cover the path: valid delivery, redelivery no-op, new
revision, tampered body, stale timestamp, missing signature,
re-serialized JSON, key conflict, the concurrent burst, apply-failure
retry, malformed JSON, a projection missing `_rev`, and secret
rotation, out-of-order revisions, end-to-end HTTP, and restart
durability, and a negative control proving the naive
record-before-apply handler really does lose the update. Run them with `npm install && npm test`.

## The production store: let the database arbitrate

Swapping the in-memory map for a database is one table and one
statement. The unique constraint is the lock; there is no
check-then-insert race to lose:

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
same transaction as the insert so a crash cannot record-then-lose the
apply. If no row comes back, another delivery already handled this
revision — compare the stored hash with yours: equal means redelivery
(return 200), different means the same revision arrived with different
content, which should page a human, not overwrite quietly. Any store with an atomic claim works the same way — Redis
`SET key NX` with a TTL for cache-shaped systems, a DynamoDB
conditional put, a unique index anywhere. Postgres is the worked
example, not a requirement: the pattern is identical, only the
arbiter changes.

## Watching duplicates instead of fearing them

Duplicates are normal traffic, so count them. Three counters tell you
the system is healthy: deliveries received, deliveries applied, and
deliveries deduplicated. Received minus applied should roughly equal
deduplicated; if applied ever exceeds distinct revisions, your gate
has a hole. A rising deduplicated rate usually means downstream
timeouts are causing retries — fix the slow handler, not the webhook.
Log `_id`, `_rev`, and the gate decision on every delivery; when an
editor asks "why didn't my change sync?", that log is the answer in
one grep.

## Where this fits

None of this replaces Sanity's own webhook configuration — the GROQ
filter should still fire only for changes you care about, and the
projection should carry only what the handler needs. The three gates
are what make the receiving side safe to retry, redeploy, and scale
past one process. At-least-once delivery is a feature; idempotent
handlers are how you collect on it.

## Duplicates are not the only disorder: revisions can arrive out of order

At-least-once delivery can also reorder. If revision B (10:05) lands
before revision A (10:00), dedupe alone happily applies A second and
your index now serves stale content with no error anywhere. The fix
needs one more field in the GROQ projection — `_updatedAt` — and one
rule: track the newest applied `_updatedAt` per document, and skip
(with 200, so Sanity stops retrying) any revision older than it.
Equal timestamps still apply, because `_rev` differs and ordering
within the same second is unknowable; a missing `_updatedAt` applies
as before, because a projection you cannot order should degrade to
dedupe-only, not to dropping content. Serialize handling per
document so the stale check always sees completed applies, even when
two revisions arrive concurrently. In production the same rule is a
conditional update: `... WHERE document_id = $1 AND updated_at <= $2`.

The repo also ships `server.js`: a dependency-free Node HTTP receiver
that reads the raw stream untouched (a JSON body parser running first
is the classic way signature verification breaks), tested end-to-end
over real HTTP.

## Restart is a delivery too

Deploys restart your receiver, and Sanity's retry schedule does not
care. With an in-memory store, the first redelivery after a restart
looks brand new and applies again — the exact duplicate this guide
exists to prevent, scheduled by your own deploy pipeline. That is why
the store is an interface, not a map buried in the handler: in-memory
for a demo, SQLite (`store.js`) for a single-process service that must
remember across restarts, Postgres unique constraint when several
processes share the work. The handler logic — verify, freshness,
dedupe, record-after-success, stale-revision guard — never changes;
only where the memory lives does.

## The crash window: claim first, with a lease

Record-after-success has one remaining hole: two processes can both
pass the dedupe check before either records, and a process can crash
after claiming work but before finishing it. The durable store closes
both with a pending claim. Before applying, the receiver atomically
inserts a `pending` claim for `_id@_rev`; exactly one process wins.
Losers get a retryable 503 — not a no-op, because the winner might
still fail — and Sanity's redelivery lands after the winner either
completes the claim (`done`, future copies are no-ops) or releases it
on failure. If the winner crashes mid-apply, its claim carries a
lease: after it expires, the next redelivery reclaims the key and
applies, instead of the update being blocked forever by a dead
process. One honesty note: if the crash happens after the downstream
write but before the claim completes, the reclaimed redelivery applies
again — no receiver-side protocol can make an external write atomic,
so the downstream write itself should still be idempotent. The lease
narrows the window to that single instant; it does not pretend to
erase it.
