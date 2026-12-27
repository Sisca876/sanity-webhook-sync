import {encodeSignatureHeader} from '@sanity/webhook'
import {createReceiver} from './handler.js'
import {createWebhookServer} from './server.js'
import {createSqliteStore} from './store.js'
import {mkdtempSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'

const secret = 'test-secret'
let applied = []
const receive = createReceiver({secret, apply: async p => applied.push(p)})
const sign = (body, ts = Date.now()) => encodeSignatureHeader(body, ts, secret)
let pass = 0, fail = 0
const check = (name, cond) => { cond ? pass++ : fail++; console.log(`${cond ? 'PASS' : 'FAIL'} ${name}`) }

const body1 = JSON.stringify({_id: 'post-1', _type: 'post', _rev: 'rev1', title: 'Hello'})
let r = await receive(body1, await sign(body1))
check('valid delivery applied', r.result === 'applied' && applied.length === 1)

r = await receive(body1, await sign(body1))
check('redelivery same _id@_rev is no-op', r.result === 'duplicate-noop' && applied.length === 1)

const body2 = JSON.stringify({_id: 'post-1', _type: 'post', _rev: 'rev2', title: 'Hello v2'})
r = await receive(body2, await sign(body2))
check('new revision applies', r.result === 'applied' && applied.length === 2)

const tampered = body2.replace('Hello v2', 'Hacked!!')
r = await receive(tampered, await sign(body2))
check('tampered body rejected 401', r.status === 401 && applied.length === 2)

r = await receive(body1, await sign(body1, Date.now() - 10 * 60 * 1000))
check('stale timestamp rejected 401', r.status === 401)

r = await receive(body1, undefined)
check('missing signature rejected 401', r.status === 401)

const reserialized = JSON.stringify(JSON.parse(body1), null, 2)
r = await receive(reserialized, await sign(body1))
check('re-serialized JSON fails raw-body verify', r.status === 401)

const conflict = JSON.stringify({_id: 'post-1', _type: 'post', _rev: 'rev1', title: 'Different'})
r = await receive(conflict, await sign(conflict))
check('same key different payload 409', r.status === 409 && applied.length === 2)

const body3 = JSON.stringify({_id: 'post-2', _type: 'post', _rev: 'rev1', title: 'Other'})
const results = await Promise.all(Array.from({length: 20}, async () => receive(body3, await sign(body3))))
check('20 concurrent deliveries apply once', applied.filter(p => p._id === 'post-2').length === 1)


// --- hardening: failure must stay retryable, bad input must not crash ---
let failOnce = true
const applied2 = []
const receive2 = createReceiver({secret, apply: async p => {
  if (failOnce) { failOnce = false; throw new Error('downstream down') }
  applied2.push(p)
}})
const body4 = JSON.stringify({_id: 'post-3', _type: 'post', _rev: 'rev1', title: 'Retry me'})
r = await receive2(body4, await sign(body4))
check('apply failure returns retryable 500', r.status === 500 && applied2.length === 0)
r = await receive2(body4, await sign(body4))
check('redelivery after failure applies (not lost)', r.result === 'applied' && applied2.length === 1)
r = await receive2(body4, await sign(body4))
check('redelivery after success is no-op', r.result === 'duplicate-noop' && applied2.length === 1)

const badJson = 'not-json{'
r = await receive(badJson, await sign(badJson))
check('malformed JSON rejected 400, no crash', r.status === 400)

const noRev = JSON.stringify({_id: 'post-9', _type: 'post', title: 'No rev'})
r = await receive(noRev, await sign(noRev))
check('missing _rev in projection rejected 400', r.status === 400)

const receiveRot = createReceiver({secret: ['old-secret', secret], apply: async p => applied.push(p)})
const body5 = JSON.stringify({_id: 'post-4', _type: 'post', _rev: 'rev1', title: 'Rotated'})
r = await receiveRot(body5, await encodeSignatureHeader(body5, Date.now(), 'old-secret'))
check('secret rotation: old secret still verifies', r.result === 'applied')

// --- out-of-order revisions must not overwrite newer content ---
const applied3 = []
const receive3 = createReceiver({secret, apply: async p => applied3.push(p)})
const newer = JSON.stringify({_id: 'post-5', _type: 'post', _rev: 'revB', _updatedAt: '2026-12-27T10:05:00Z', title: 'Newer'})
r = await receive3(newer, await sign(newer))
check('newer revision applied', r.result === 'applied' && applied3.length === 1)
const older = JSON.stringify({_id: 'post-5', _type: 'post', _rev: 'revA', _updatedAt: '2026-12-27T10:00:00Z', title: 'Older, arrived late'})
r = await receive3(older, await sign(older))
check('older revision arriving late is stale-noop, not applied', r.result === 'stale-revision-noop' && applied3.length === 1)
const sameTs = JSON.stringify({_id: 'post-5', _type: 'post', _rev: 'revC', _updatedAt: '2026-12-27T10:05:00Z', title: 'Same timestamp'})
r = await receive3(sameTs, await sign(sameTs))
check('equal _updatedAt different _rev still applies', r.result === 'applied' && applied3.length === 2)
const noTs = JSON.stringify({_id: 'post-6', _type: 'post', _rev: 'rev1', title: 'No _updatedAt in projection'})
r = await receive3(noTs, await sign(noTs))
check('missing _updatedAt still applies (ordering unavailable)', r.result === 'applied')

// --- end-to-end over real HTTP: raw body in, status out ---
const appliedHttp = []
const server = createWebhookServer({secret, apply: async p => appliedHttp.push(p)})
await new Promise(r => server.listen(0, r))
const url = `http://127.0.0.1:${server.address().port}/webhook`
const post = async (body, sig) => {
  const res = await fetch(url, {method: 'POST', headers: {'sanity-webhook-signature': sig}, body})
  return {status: res.status, json: await res.json()}
}
const httpBody = JSON.stringify({_id: 'post-7', _type: 'post', _rev: 'rev1', _updatedAt: '2026-12-27T11:00:00Z', title: 'Over HTTP'})
let hr = await post(httpBody, await sign(httpBody))
check('HTTP signed delivery applied', hr.status === 200 && hr.json.result === 'applied' && appliedHttp.length === 1)
hr = await post(httpBody, await sign(httpBody))
check('HTTP redelivery is duplicate-noop', hr.json.result === 'duplicate-noop' && appliedHttp.length === 1)
hr = await post(httpBody.replace('Over HTTP', 'Tampered!'), await sign(httpBody))
check('HTTP tampered body rejected 401', hr.status === 401 && appliedHttp.length === 1)
server.close()

// --- durability: dedupe state survives a process restart (SQLite store) ---
const dbPath = join(mkdtempSync(join(tmpdir(), 'sanity-sync-')), 'seen.db')
const appliedDurable = []
let store = createSqliteStore(dbPath)
let receiveDurable = createReceiver({secret, store, apply: async p => appliedDurable.push(p)})
const durableBody = JSON.stringify({_id: 'post-8', _type: 'post', _rev: 'revB', _updatedAt: '2026-12-27T12:05:00Z', title: 'Durable'})
r = await receiveDurable(durableBody, await sign(durableBody))
check('durable store: first delivery applied', r.result === 'applied' && appliedDurable.length === 1)
store.close() // simulate restart: new store + receiver, same file
store = createSqliteStore(dbPath)
receiveDurable = createReceiver({secret, store, apply: async p => appliedDurable.push(p)})
r = await receiveDurable(durableBody, await sign(durableBody))
check('after restart, redelivery is still duplicate-noop', r.result === 'duplicate-noop' && appliedDurable.length === 1)
const durableOlder = JSON.stringify({_id: 'post-8', _type: 'post', _rev: 'revA', _updatedAt: '2026-12-27T12:00:00Z', title: 'Older, after restart'})
r = await receiveDurable(durableOlder, await sign(durableOlder))
check('after restart, stale-revision guard still holds', r.result === 'stale-revision-noop' && appliedDurable.length === 1)
store.close()

// --- pending-claim lease: crash window + two processes, one store ---
const claimDb = join(mkdtempSync(join(tmpdir(), 'sanity-claim-')), 'claims.db')
const claimStore = createSqliteStore(claimDb)
const appliedClaim = []
const receiveClaim = createReceiver({secret, store: claimStore, leaseMs: 1000, apply: async p => appliedClaim.push(p)})
const claimBody = JSON.stringify({_id: 'post-11', _type: 'post', _rev: 'rev1', title: 'Claimed'})
claimStore.claim('post-11@rev1', claimBody, Date.now(), 1000) // another process holds it
r = await receiveClaim(claimBody, await sign(claimBody))
check('fresh pending claim returns retryable 503, no double-apply', r.status === 503 && appliedClaim.length === 0)
claimStore.claim('post-12@rev1', JSON.stringify({_id: 'post-12', _type: 'post', _rev: 'rev1', title: 'Orphaned'}), Date.now() - 60_000, 1000)
const orphanBody = JSON.stringify({_id: 'post-12', _type: 'post', _rev: 'rev1', title: 'Orphaned'})
r = await receiveClaim(orphanBody, await sign(orphanBody))
check('expired claim (crashed winner) is reclaimed and applied', r.result === 'applied' && appliedClaim.length === 1)
let releaseApply
const slowStore = createSqliteStore(join(mkdtempSync(join(tmpdir(), 'sanity-claim2-')), 'c.db'))
const appliedSlow = []
const receiveSlow = createReceiver({secret, store: slowStore, apply: p => new Promise(res => { releaseApply = () => { appliedSlow.push(p); res() } })})
const receivePeer = createReceiver({secret, store: slowStore, apply: async p => appliedSlow.push(p)})
const slowBody = JSON.stringify({_id: 'post-13', _type: 'post', _rev: 'rev1', title: 'Two processes'})
const slowPromise = receiveSlow(slowBody, await sign(slowBody))
await new Promise(res => setTimeout(res, 50))
r = await receivePeer(slowBody, await sign(slowBody))
check('second process gets 503 while first applies', r.status === 503 && appliedSlow.length === 0)
releaseApply()
r = await slowPromise
check('first process completes exactly once', r.result === 'applied' && appliedSlow.length === 1)
slowStore.close(); claimStore.close()

// --- negative control: the naive record-before-apply handler loses updates ---
const naiveSeen = new Set(), naiveApplied = []
let naiveFail = true
const naiveReceive = async payload => {
  const key = `${payload._id}@${payload._rev}`
  if (naiveSeen.has(key)) return 'duplicate-noop'
  naiveSeen.add(key) // recorded BEFORE apply: the trap
  if (naiveFail) { naiveFail = false; throw new Error('downstream down') }
  naiveApplied.push(payload); return 'applied'
}
const naivePayload = {_id: 'post-10', _rev: 'rev1', title: 'Lost by naive'}
await naiveReceive(naivePayload).catch(() => {})
check('negative control: naive handler loses the update on redelivery',
  await naiveReceive(naivePayload) === 'duplicate-noop' && naiveApplied.length === 0)

console.log(`${pass}/${pass + fail} PASS`)
process.exit(fail ? 1 : 0)
