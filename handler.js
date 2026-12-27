import {isValidSignature, decodeSignatureHeader} from '@sanity/webhook'

// Idempotent Sanity webhook receiver: verify -> freshness -> dedupe -> apply.
// Dedupe key: document _id + _rev from the GROQ projection payload, so a
// redelivery of the same revision is a no-op while a new revision applies.
export function createReceiver({secret, apply, maxAgeMs = 5 * 60 * 1000, now = () => Date.now()}) {
  const seen = new Map() // key -> payload hash
  return async function receive(rawBody, signatureHeader) {
    if (!signatureHeader) return {status: 401, reason: 'missing signature'}
    if (!(await isValidSignature(rawBody, signatureHeader, secret)))
      return {status: 401, reason: 'invalid signature'}
    let ts
    try { ts = decodeSignatureHeader(signatureHeader).timestamp } catch { return {status: 401, reason: 'bad header'} }
    if (Math.abs(now() - ts) > maxAgeMs) return {status: 401, reason: 'stale timestamp'}
    const payload = JSON.parse(rawBody)
    const key = `${payload._id}@${payload._rev}`
    if (seen.has(key)) {
      return seen.get(key) === rawBody
        ? {status: 200, result: 'duplicate-noop'}
        : {status: 409, result: 'key-reuse-different-payload'}
    }
    seen.set(key, rawBody)
    await apply(payload)
    return {status: 200, result: 'applied'}
  }
}
