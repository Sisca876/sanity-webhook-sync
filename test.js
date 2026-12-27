import {encodeSignatureHeader} from '@sanity/webhook'
import {createReceiver} from './handler.js'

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

console.log(`${pass}/${pass + fail} PASS`)
process.exit(fail ? 1 : 0)
