import {DatabaseSync} from 'node:sqlite'

// Durable dedupe store on Node's built-in SQLite (Node 22.5+): no extra
// dependency, and the seen-keys + newest-applied timestamps survive a
// process restart — the in-memory default cannot. Same interface the
// handler uses for its Map default, so swapping stores changes nothing
// else. For multi-process production, use the Postgres unique-constraint
// pattern in ARTICLE.md instead; SQLite here is single-writer by design.
export function createSqliteStore(path) {
  const db = new DatabaseSync(path)
  db.exec(`
    CREATE TABLE IF NOT EXISTS seen_revisions (
      key TEXT PRIMARY KEY,
      raw_body TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS last_applied (
      document_id TEXT PRIMARY KEY,
      updated_at_ms INTEGER NOT NULL
    );
  `)
  const getSeen = db.prepare('SELECT raw_body FROM seen_revisions WHERE key = ?')
  const putSeen = db.prepare('INSERT OR REPLACE INTO seen_revisions (key, raw_body) VALUES (?, ?)')
  const getLast = db.prepare('SELECT updated_at_ms FROM last_applied WHERE document_id = ?')
  const putLast = db.prepare(
    'INSERT INTO last_applied (document_id, updated_at_ms) VALUES (?, ?) ' +
    'ON CONFLICT(document_id) DO UPDATE SET updated_at_ms = MAX(updated_at_ms, excluded.updated_at_ms)')
  return {
    get: key => getSeen.get(key)?.raw_body,
    set: (key, rawBody) => putSeen.run(key, rawBody),
    getLastApplied: id => getLast.get(id)?.updated_at_ms,
    setLastApplied: (id, ms) => putLast.run(id, ms),
    close: () => db.close(),
  }
}
