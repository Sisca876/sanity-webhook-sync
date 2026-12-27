import {createServer} from 'node:http'
import {createReceiver} from './handler.js'

// Deployable receiver: the raw-body read is the part frameworks break.
// If a JSON body parser runs first and re-serializes, signature
// verification fails — so read the stream untouched and verify that.
export function createWebhookServer({secret, apply}) {
  const receive = createReceiver({secret, apply})
  return createServer((req, res) => {
    if (req.method !== 'POST' || req.url !== '/webhook') {
      res.writeHead(404).end()
      return
    }
    const chunks = []
    req.on('data', c => chunks.push(c))
    req.on('end', async () => {
      const rawBody = Buffer.concat(chunks).toString('utf8')
      const {status, result, reason} = await receive(rawBody, req.headers['sanity-webhook-signature'])
      res.writeHead(status, {'content-type': 'application/json'})
      res.end(JSON.stringify({result: result ?? reason}))
    })
  })
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const applied = []
  const server = createWebhookServer({
    secret: process.env.SANITY_WEBHOOK_SECRET,
    apply: async p => { applied.push(p); console.log('applied', p._id, p._rev) },
  })
  server.listen(process.env.PORT ?? 3000, () => console.log('listening on /webhook'))
}
