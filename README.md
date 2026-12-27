# How to Make a Sanity Webhook Receiver Safe to Retry, Restart, and Reorder

Self-initiated sample (not client work). A GROQ-powered Sanity webhook
receiver that verifies with the official `@sanity/webhook` helper on the
raw body, rejects stale timestamps, dedupes on `_id@_rev`, skips
out-of-order revisions, and claims each revision atomically in a durable
SQLite store — so redeliveries, reordering, and your own deploy restart
do not double-apply or lose content changes.

## Run the tests

```bash
npm install && npm test
```

Expected output ends with `30/30 PASS` (full capture: `TEST-OUTPUT.txt`).
Tested 27 December 2026 on Node.js v24.22.1 locally and Node 22 in CI,
with `@sanity/webhook` 4.0.4.

## Run the receiver

```bash
SANITY_WEBHOOK_SECRET=your_secret node server.js
```

Expected output: `listening on /webhook`. Point a Sanity webhook at
`POST /webhook`. Your GROQ projection must include `_id`, `_rev`, and
`_updatedAt`. See `.env.example` for configuration; keep the real secret
out of git.

## Files

- `ARTICLE.md` — the full tutorial: prerequisites, tested environment,
  architecture, implementation, verification matrix, troubleshooting,
  limitations, references.
- `handler.js` — receiver logic: verify, freshness, dedupe, stale guard.
- `store.js` — durable SQLite store with pending-claim lease.
- `server.js` — dependency-free HTTP receiver reading the raw stream.
- `test.js` — 30 tests, including a naive-handler negative control.

## Honest limits

Local test secret and locally signed deliveries; no live Sanity project
was connected during testing. SQLite is single-writer — multi-process
production needs a database-arbitrated claim (Postgres unique-constraint
pattern worked in `ARTICLE.md`). A crash after the downstream write but
before claim completion still re-applies on reclaim, so the downstream
write should itself be idempotent.
