import {isValidSignature, decodeSignatureHeader} from '@sanity/webhook'

// Idempotent Sanity webhook receiver: verify -> freshness -> dedupe -> apply.
// Dedupe key: document _id + _rev from the GROQ projection payload, so a
// redelivery of the same revision is a no-op while a new revision applies.
// `secret` may be an array during secret rotation: any listed secret verifies.
export function createReceiver({secret, apply, maxAgeMs = 5 * 60 * 1000, now = () => Date.now()}) {
  const secrets = Array.isArray(secret) ? secret : [secret]
  const seen = new Map() // key -> rawBody, recorded only after a successful apply
  const inFlight = new Map() // key -> promise, collapses concurrent copies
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
    if (seen.has(key)) {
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
    const attempt = (async () => {
      try {
        await apply(payload)
      } catch {
        // Do NOT record the key: recording before a successful apply would
        // turn the redelivery into a no-op and lose the update forever.
        return {status: 500, result: 'apply-failed-retryable'}
      }
      seen.set(key, rawBody)
      return {status: 200, result: 'applied'}
    })()
    inFlight.set(key, attempt)
    try { return await attempt } finally { inFlight.delete(key) }
  }
}
