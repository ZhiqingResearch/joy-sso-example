import { test } from 'node:test'
import assert from 'node:assert/strict'
import { request } from 'node:http'
import { createApp } from '../dist/app.js'
import { Settings } from '../dist/config/settings.js'
import { StoreService } from '../dist/modules/auth/store.service.js'

const origin = 'http://localhost:3030'
async function openSite(t, env = {}) {
  const settings = new Settings({
    APP_ORIGIN: origin,
    JOY_CLIENT_ID: 'guest_test',
    JOY_ISSUER: 'https://issuer.example.test',
    JOY_WEB_ORIGIN: 'https://web.example.test',
    JOY_REDIRECT_URI: origin + '/auth/joy/callback',
    JOY_SCOPE: 'openid',
    ...env,
  })
  settings.database = ':memory:'
  const app = await createApp(settings)
  await app.listen(0, '127.0.0.1')
  t.after(() => app.close())
  const port = app.getHttpServer().address().port
  let cookie = '',
    csrf = ''
  function send(path, body, headers = {}) {
    return new Promise((resolve, reject) => {
      const post = body !== undefined || path === '/logout'
      const req = request(
        {
          hostname: '127.0.0.1',
          port,
          path,
          method: post ? 'POST' : 'GET',
          headers: {
            host: 'localhost:3030',
            cookie,
            ...(post ? { 'content-type': 'application/json', 'x-csrf-token': csrf, origin } : {}),
            ...headers,
          },
        },
        (res) => {
          if (res.headers['set-cookie']) cookie = res.headers['set-cookie'][0].split(';')[0]
          let raw = ''
          res
            .setEncoding('utf8')
            .on('data', (chunk) => {
              raw += chunk
            })
            .on('end', () => {
              const data = raw.startsWith('{') ? JSON.parse(raw) : raw
              if (data.csrf) csrf = data.csrf
              resolve({ status: res.statusCode, data, headers: res.headers })
            })
        },
      )
      req.on('error', reject)
      req.end(post ? JSON.stringify(body) : undefined)
    })
  }
  const config = await send('/example/config')
  csrf = config.data.csrf
  assert.equal(config.status, 200)

  return { send, db: app.get(StoreService).db }
}
test('create a guest, remember the profile and return by email', async (t) => {
  const { send } = await openSite(t)
  const email = 'sample@example.test'
  const first = await send('/demo/guest', { email })
  assert.equal(first.data.guest.stamps, 1)
  assert.deepEqual((await send('/auth/joy/session')).data, { authenticated: false })
  assert.match((await send('/guest.html')).data, /Continue as guest/)
  assert.deepEqual((await send('/example/config')).data.guest, first.data.guest)
  assert.equal((await send('/logout')).status, 204)
  assert.equal((await send('/example/config')).data.guest, undefined)
  const next = await send('/demo/guest', { email: email.toUpperCase() })
  assert.equal(next.data.guest.id, first.data.guest.id)
  assert.equal(next.data.guest.stamps, 2)
})
test('guest access is local, CSRF protected and can be disabled for one profile', async (t) => {
  const { send, db } = await openSite(t)
  const email = 'private@example.test'
  assert.equal((await send('/demo/guest', { email: 'invalid' })).status, 400)
  assert.equal((await send('/demo/guest', { email }, { 'x-csrf-token': '' })).status, 403)
  assert.equal(
    (await send('/demo/guest', { email }, { origin: 'https://other.example.test' })).status,
    403,
  )
  await send('/demo/guest', { email })
  db.prepare('UPDATE users SET eligible=0 WHERE email=?').run(email)
  assert.equal((await send('/example/config')).data.guest, undefined)
  assert.equal((await send('/demo/guest', { email })).status, 409)
  assert.throws(() => new Settings({ APP_ORIGIN: 'https://example.test' }))
})
