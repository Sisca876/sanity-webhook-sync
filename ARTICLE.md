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

Record the key before applying, so 20 concurrent copies of the same
delivery collapse to a single apply — tested, not asserted.

## Honest limits

The sample's dedupe store is an in-memory map: single process, gone on
restart. Production needs the database to arbitrate — a unique
constraint on `(_id, _rev)`, insert-first, apply only if your insert
won. The sample also uses a local test secret and no live Sanity
project; wire your real secret from sanity.io/manage, keep it out of
git, and point a real GROQ-powered webhook at the handler to watch a
publish flow through all three gates.

Nine tests cover the path: valid delivery, redelivery no-op, new
revision, tampered body, stale timestamp, missing signature,
re-serialized JSON, key conflict, and the concurrent burst. Run them
with `npm install && npm test`.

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
content, which should page a human, not overwrite quietly. Redis
`SET key NX` with a TTL works the same way for cache-shaped systems;
the pattern is identical, only the arbiter changes.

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
