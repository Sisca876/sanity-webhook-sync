import {isValidSignature, decodeSignatureHeader} from '@sanity/webhook'

// Idempotent Sanity webhook receiver: verify -> freshness -> dedupe -> apply.
// Dedupe key: document _id + _rev from the GROQ projection payload, so a
// redelivery of the same revision is a no-op while a new revision applies.
// `secret` may be an array during secret rotation: any listed secret verifies.
export function createReceiver({secret, apply, maxAgeMs = 5 * 60 * 1000, leaseMs = 30 * 1000, now = () => Date.now(), store}) {
  const secrets = Array.isArray(secret) ? secret : [secret]
  // Dedupe state: in-memory by default; pass a durable store (store.js,
  // SQLite) so seen keys and newest-applied timestamps survive restarts.
  const seenMap = new Map(), lastMap = new Map()
  const seen = store ?? {get: k => seenMap.get(k), set: (k, v) => seenMap.set(k, v)}
  const lastAppliedAt = store
    ? {get: id => store.getLastApplied(id), set: (id, ms) => store.setLastApplied(id, ms)}
    : {get: id => lastMap.get(id), set: (id, ms) => lastMap.set(id, ms)}
  const inFlight = new Map() // key -> promise, collapses concurrent copies
  const docQueue = new Map() // _id -> promise chain, serializes revisions per document
  return async function receive(rawBody, signatureHeader) {
    if (!signatureHeader) return {status: 401, reason: 'missing signature'}
    let valid = false
    for (const s of secrets) {
      if (await isValidSignature(rawBody, signatureHeader, s)) { valid = true; break }
    }
    if (!valid) return {status: 401, reason: 'invalid signature'}
    let ts
    try { ts = decodeSignatureHeader(signatureHeader).timestamp } catch { return {status: 401, reason: 'bad header'} }
    if (Math.abs(now() - ts) > maxAgeMs) return {status: 401, reason: 'stale timestamp'}
    let payload
    try { payload = JSON.parse(rawBody) } catch { return {status: 400, reason: 'malformed JSON'} }
    if (!payload._id || !payload._rev) return {status: 400, reason: 'projection must include _id and _rev'}
    const key = `${payload._id}@${payload._rev}`
    if (seen.get(key) !== undefined) {
      return seen.get(key) === rawBody
        ? {status: 200, result: 'duplicate-noop'}
        : {status: 409, result: 'key-reuse-different-payload'}
    }
    if (inFlight.has(key)) {
      const first = await inFlight.get(key)
      return first.status === 200 && first.result === 'applied'
        ? {status: 200, result: 'duplicate-noop'}
        : first
    }
    const updatedAt = Date.parse(payload._updatedAt)
    const run = async () => {
      // Durable claim (when the store supports it): one process wins,
      // others get a retryable 503 instead of double-applying; a claim
      // orphaned by a crash is reclaimable once its lease expires.
      if (store?.claim) {
        const claim = store.claim(key, rawBody, now(), leaseMs)
        if (claim === 'done') return {status: 200, result: 'duplicate-noop'}
        if (claim === 'conflict') return {status: 409, result: 'key-reuse-different-payload'}
        if (claim === 'pending') return {status: 503, result: 'apply-in-progress-retryable'}
      }
      // Out-of-order guard: at-least-once delivery can also reorder. An
      // older revision arriving after a newer one must not overwrite it.
      // 200 (not an error) so Sanity stops retrying a delivery we
      // deliberately skip. Needs _updatedAt in the GROQ projection;
      // without it we cannot order revisions and apply as before.
      if (!Number.isNaN(updatedAt) && updatedAt < (lastAppliedAt.get(payload._id) ?? -Infinity)) {
        seen.set(key, rawBody)
        store?.complete?.(key)
        return {status: 200, result: 'stale-revision-noop'}
      }
      try {
        await apply(payload)
      } catch {
        // Do NOT record the key: recording before a successful apply would
        // turn the redelivery into a no-op and lose the update forever.
        store?.release?.(key)
        return {status: 500, result: 'apply-failed-retryable'}
      }
      seen.set(key, rawBody)
      store?.complete?.(key)
      if (!Number.isNaN(updatedAt)) {
        lastAppliedAt.set(payload._id, Math.max(updatedAt, lastAppliedAt.get(payload._id) ?? -Infinity))
      }
      return {status: 200, result: 'applied'}
    }
    // Serialize per document so the stale check sees completed applies,
    // even when two different revisions arrive concurrently.
    const attempt = (docQueue.get(payload._id) ?? Promise.resolve()).then(run, run)
    docQueue.set(payload._id, attempt)
    inFlight.set(key, attempt)
    try { return await attempt } finally { inFlight.delete(key) }
  }
}
