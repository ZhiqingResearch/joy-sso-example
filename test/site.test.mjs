import { test } from 'node:test'
import assert from 'node:assert/strict'
import { request } from 'node:http'
import { generateKeyPair, exportJWK, SignJWT } from 'jose'
import { createApp } from '../dist/app.js'
import { Settings } from '../dist/config/settings.js'
import { StoreService } from '../dist/modules/auth/store.service.js'
import { digest, randomId } from '../dist/modules/auth/types.js'

const origin = 'https://demo.test'
const endpoint = 'https://identity.example.test'
const env = {
  APP_ORIGIN: origin,
  JOY_CLIENT_ID: 'folio_local',
  JOY_CLIENT_SECRET: randomId(),
  JOY_REDIRECT_URI: origin + '/auth/joy/callback',
  JOY_SCOPE: 'openid',
  JOY_WEB_ORIGIN: 'https://sdk.example.test',
  JOY_ISSUER: endpoint,
}
const keys = await generateKeyPair('RS256')
const jwk = await exportJWK(keys.publicKey)
const auth = 'Basic ' + Buffer.from(env.JOY_CLIENT_ID + ':' + env.JOY_CLIENT_SECRET).toString('base64')

async function fixture(t, overrides = {}) {
  const cfg = new Settings({ ...env, ...overrides })
  cfg.database = ':memory:'
  const idp = {
    email: 'traveler@example.test',
    sub: 'identity-one',
    loginId: randomId(),
    at: Date.now() - 60000,
    isActive: true,
    providerCalls: [],
    tokenCalls: 0,
    fields: ['email'],
    access: randomId(),
    grant: randomId(),
    claims: {},
    status: 200,
  }
  const requests = new Map()
  const failures = []
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    try {
      const target = new URL(url)
      assert.equal(target.origin, endpoint)
      assert(['error', 'manual'].includes(init.redirect))
      const headers = new Headers(init.headers)
      if (init.method === 'POST') assert.equal(headers.get('authorization'), auth)
      const path = target.pathname
      idp.providerCalls.push(path)
      switch (path) {
        case '/.well-known/openid-configuration':
          return Response.json({
            issuer: endpoint,
            token_endpoint: idp.wrongEndpoint ?? endpoint + '/api/auth/oauth2/token',
            authorization_endpoint: endpoint + '/api/auth/oauth2/authorize',
            userinfo_endpoint: endpoint + '/api/auth/oauth2/userinfo',
            jwks_uri: endpoint + '/api/auth/jwks',
          })
        case '/api/auth/sso/check':
          assert.deepEqual(JSON.parse(init.body), { origin, redirect_uri: env.JOY_REDIRECT_URI })
          return Response.json(
            {
              issuer: endpoint,
              client_id: env.JOY_CLIENT_ID,
              origin,
              web_origin: env.JOY_WEB_ORIGIN,
              redirect_uri: env.JOY_REDIRECT_URI,
              profile_fields: idp.fields,
            },
            { status: idp.checkStatus ?? 200 },
          )
        case '/api/auth/jwks':
          return Response.json(
            { keys: [{ ...jwk, kid: 'local', alg: 'RS256' }] },
            { status: (await idp.onKeys?.()) ?? 200 },
          )
        case '/api/auth/oauth2/token': {
          idp.tokenCalls++
          assert.equal(headers.get('content-type'), 'application/x-www-form-urlencoded')
          const values = init.body
          const start = requests.get(values.get('code'))
          assert(start)
          assert.equal(values.get('grant_type'), 'authorization_code')
          assert.equal(values.get('redirect_uri'), env.JOY_REDIRECT_URI)
          assert.equal(digest(values.get('code_verifier')), start.get('code_challenge'))
          const now = Math.floor(Date.now() / 1000)
          const signed = await new SignJWT({
            iss: endpoint,
            sub: idp.sub,
            aud: env.JOY_CLIENT_ID,
            iat: now,
            exp: now + 300,
            nonce: start.get('nonce'),
            ...idp.claims,
          })
            .setProtectedHeader({ alg: 'RS256', kid: 'local' })
            .sign(idp.otherKey ?? keys.privateKey)
          return Response.json({
            access_token: idp.access,
            id_token: signed,
            joy_session: idp.grant,
            joy_login_at: idp.at,
            joy_login_id: idp.loginId,
          })
        }
        case '/api/auth/oauth2/userinfo':
          assert.equal(headers.get('authorization'), 'Bearer ' + idp.access)
          await idp.onProfile?.()
          return Response.json({
            sub: idp.profileSub ?? idp.sub,
            email: idp.email,
            email_verified: idp.verified ?? true,
            name: idp.name,
            phone_number: idp.phone,
            phone_number_verified: idp.phoneVerified,
          })
        case '/api/auth/sso/status':
          assert.deepEqual(JSON.parse(init.body), { joy_session: idp.grant })
          await idp.onCheck?.()
          return Response.json({ active: idp.isActive }, { status: idp.status })
        default:
          throw Error('Unexpected request')
      }
    } catch (error) {
      failures.push(error)
      throw error
    }
  })
  const app = await createApp(cfg)
  await app.listen(0, '127.0.0.1')
  t.after(async () => {
    await app.close()
    if (failures.length) throw failures[0]
  })
  const db = app.get(StoreService).db
  const port = app.getHttpServer().address().port

  function visitor() {
    const cookies = new Map()
    let csrf = ''
    function send(path, method = 'GET', headers = {}) {
      return new Promise((resolve, reject) => {
        const req = request(
          {
            hostname: '127.0.0.1',
            port,
            path,
            method,
            headers: {
              host: 'demo.test',
              cookie: Array.from(cookies, ([name, value]) => name + '=' + value).join('; '),
              'sec-fetch-site': 'same-origin',
              ...(method === 'POST' ? { origin, 'x-csrf-token': csrf } : {}),
              ...headers,
            },
          },
          (res) => {
            let body = ''
            for (const entry of res.headers['set-cookie'] ?? []) {
              const [name, value] = entry.split(';')[0].split('=')
              if (value) cookies.set(name, value)
              else cookies.delete(name)
            }
            res.setEncoding('utf8')
            res.on('data', (text) => {
              body += text
            })
            res.on('end', () => {
              const data = body.startsWith('{') ? JSON.parse(body) : body
              if (data.csrf) csrf = data.csrf
              resolve({ data, status: res.statusCode, headers: res.headers })
            })
          },
        )
        req.on('error', reject)
        req.end()
      })
    }
    async function start(silent = false) {
      const result = await send('/login/joy?sdk=1' + (silent ? '&silent=1' : ''))
      assert.equal(result.status, 200)
      const url = new URL(result.data.authorizationUrl)
      assert.equal(url.origin + url.pathname, endpoint + '/api/auth/oauth2/authorize')
      const q = url.searchParams
      assert.equal(q.size, 9)
      assert.equal(q.get('redirect_uri'), env.JOY_REDIRECT_URI)
      assert.equal(q.get('client_id'), env.JOY_CLIENT_ID)
      assert.equal(q.get('code_challenge_method'), 'S256')
      assert.equal(q.get('prompt'), 'none')
      assert.equal(q.get('scope'), 'openid')
      assert.equal(q.get('response_type'), 'code')
      for (const name of ['state', 'nonce', 'code_challenge']) assert.match(q.get(name), /^[\w-]{43}$/)
      const code = randomId()
      requests.set(code, q)
      return '/auth/joy/callback?' + new URLSearchParams({ iss: endpoint, code, state: q.get('state') })
    }
    const config = () => send('/example/config')
    const session = async () => (await send('/auth/joy/session')).data
    const signIn = async (silent = false) => send(await start(silent))
    const logout = async () => {
      await config()
      return send('/logout', 'POST')
    }
    return { cookies, send, start, signIn, logout, config, session }
  }
  const first = visitor()
  const initial = await first.config()
  return { ...first, initial, idp, db, visitor }
}

test('SSO only, no guest tokens, no secret in the browser, origin and CSRF enforced', async (t) => {
  const { send, session, initial } = await fixture(t)
  assert.equal(initial.status, 200)
  assert(!JSON.stringify(initial).includes(env.JOY_CLIENT_SECRET))
  assert.match(initial.headers['set-cookie'][0], /^__Host-folio-.+HttpOnly; Secure; SameSite=Lax/)
  assert.equal(initial.headers['cache-control'], 'no-store')
  assert.equal((await send('/demo/guest', 'POST')).status, 404)
  assert.doesNotMatch((await send('/')).data, /guest|<input|<form/i)
  assert.deepEqual(await session(), { authenticated: false })
  assert.equal(
    (await send('/auth/joy/session', 'GET', { cookie: 'folio_guest_old=123' })).data.authenticated,
    false,
  )
  assert.equal((await send('/logout', 'POST', { origin: 'https://elsewhere.test' })).status, 403)
  assert.equal((await send('/logout', 'POST', { 'x-csrf-token': 'bad' })).status, 403)
  assert.equal((await send('/login/joy?sdk=1', 'GET', { 'sec-fetch-site': 'cross-site' })).status, 403)
  assert.equal((await send('/login/joy?sdk=1&sdk=1')).status, 400)
  assert.equal((await send('/login/joy?sdk=1&silent=0')).status, 400)
})

test('home warms public SDK resources and reuses one setup check without authorizing', async (t) => {
  const { send, idp, start, db } = await fixture(t)
  const home = await send('/')
  const hints = home.headers.link.split(', ')
  assert(
    hints.includes(
      '<' + env.JOY_WEB_ORIGIN + '/sdk/joy-sso.js>; rel=preload; as=script; fetchpriority=high',
    ),
  )
  assert(hints.includes('<' + endpoint + '>; rel=preconnect'))
  assert(hints.includes('<' + endpoint + '>; rel=preconnect; crossorigin=anonymous'))
  assert.equal(db.prepare('SELECT count(*) AS n FROM pending_signins').get().n, 0)
  assert.equal((await send('/auth/joy/session')).headers.link, undefined)
  await start()
  assert.deepEqual(idp.providerCalls, [
    '/.well-known/openid-configuration',
    '/api/auth/sso/check',
    '/api/auth/jwks',
  ])
})

test('a pending key warmup does not block sign-in and verification retries a failure', async (t) => {
  const { idp, start, send, visitor } = await fixture(t)
  const warmup = Promise.withResolvers()
  // Fail the test rather than hanging if authorization ever waits for warmup.
  const deadline = AbortSignal.timeout(4000)
  deadline.addEventListener('abort', () => warmup.resolve(503), { once: true })
  let keyRequests = 0
  idp.onKeys = () => (++keyRequests === 1 ? warmup.promise : 200)
  const callback = await start()
  assert.equal(keyRequests, 1)
  assert.equal(deadline.aborted, false)
  warmup.resolve(503)
  assert.equal((await send(callback)).data.authenticated, true)
  assert.equal(keyRequests, 2)
  const other = visitor()
  await other.config()
  assert.equal((await other.signIn()).data.authenticated, true)
  assert.equal(keyRequests, 2)
  assert.equal(idp.tokenCalls, 2)
})

test('verified callbacks overlap profile and status but wait for both before any local write', async (t) => {
  const { idp, signIn, db, session } = await fixture(t)
  const stored = () => db.prepare('SELECT count(*) n FROM joy_identities').get().n
  let inProfile = false
  let overlapped = false
  idp.onProfile = async () => {
    inProfile = true
    await new Promise((resolve) => setImmediate(resolve))
    assert.equal(stored(), 0)
    inProfile = false
  }
  idp.onCheck = () => {
    overlapped = inProfile
  }
  idp.profileSub = 'different'
  assert.equal((await signIn()).data.authenticated, false)
  assert.equal(overlapped, true)
  assert.equal(stored(), 0)
  delete idp.profileSub
  idp.onCheck = async () => {
    await new Promise((resolve) => setImmediate(resolve))
    assert.equal(stored(), 0)
    idp.isActive = false
  }
  assert.equal((await signIn()).data.authenticated, false)
  assert.equal(stored(), 0)
  assert.equal((await session()).authenticated, false)
})

test('incomplete or changed configuration stops before issuing an authorization URL', async (t) => {
  assert.throws(() => new Settings({ ...env, JOY_REDIRECT_URI: env.JOY_REDIRECT_URI + '?a=1' }))
  assert.throws(() => new Settings({ ...env, JOY_SCOPE: 'openid profile' }))
  const { idp, send, initial } = await fixture(t, { JOY_CLIENT_SECRET: '' })
  assert.equal(initial.data.enabled, false)
  assert.equal((await send('/')).headers.link, undefined)
  assert.equal((await send('/login/joy?sdk=1')).status, 503)
  assert.equal(idp.providerCalls.length, 0)
})

test('untrusted discovery, wrong credentials and missing email permission fail closed', async (t) => {
  const { send, idp } = await fixture(t)
  idp.wrongEndpoint = 'https://elsewhere.test/token'
  assert.equal((await send('/login/joy?sdk=1')).status, 503)
  assert.equal(idp.providerCalls.length, 1)
  delete idp.wrongEndpoint
  idp.checkStatus = 401
  assert.equal((await send('/login/joy?sdk=1')).status, 503)
  idp.checkStatus = 200
  idp.fields = []
  assert.equal((await send('/login/joy?sdk=1')).status, 503)
  assert.equal(idp.tokenCalls, 0)
})

test('verified email preserves user ID and stamps, existing session and binding win', async (t) => {
  const { signIn, db, session, send, idp, logout, initial, config } = await fixture(t)
  db.prepare('INSERT INTO users VALUES (42,?,7,1)').run(idp.email.toUpperCase())
  db.prepare('INSERT INTO legacy_emails VALUES(42,?)').run(idp.email)
  const result = await signIn()
  assert.deepEqual(result.data, { authenticated: true })
  assert.notEqual(result.headers['set-cookie'][0], initial.headers['set-cookie'][0])
  assert.equal((await send('/logout', 'POST')).status, 403)
  const account = await session()
  assert.equal(account.user.id, 42)
  assert.equal(account.user.stamps, 7)
  assert.equal(db.prepare('SELECT eligible FROM users').get().eligible, 0)
  assert.deepEqual((await send('/login/joy?sdk=1')).data, { authenticated: true })
  assert.notEqual((await config()).data.csrf, initial.data.csrf)
  await logout()
  idp.email = 'different@example.test'
  await signIn()
  assert.deepEqual((await session()).user, { ...account.user, email: idp.email })
  assert.equal(db.prepare('SELECT email FROM users WHERE id=42').get().email, 'TRAVELER@EXAMPLE.TEST')
  assert.equal(db.prepare('SELECT count(*) n FROM users').get().n, 1)
})

test('a silent return cannot replace an active site account with another Joy identity', async (t) => {
  const { signIn, idp, send, session, db } = await fixture(t)
  await signIn()
  const account = await session()
  assert.equal(account.authenticated, true)
  idp.sub = 'another-identity'
  idp.email = 'another@example.test'
  idp.loginId = randomId()
  const response = await send('/login/joy?sdk=1&silent=1')
  assert.deepEqual(response.data, { authenticated: true })
  assert.deepEqual(await session(), account)
  assert.equal(idp.tokenCalls, 1)
  assert.equal(db.prepare('SELECT count(*) n FROM pending_signins').get().n, 0)
})

test('only the signed-in session receives its nickname and verified phone', async (t) => {
  const { signIn, idp, session, visitor, logout } = await fixture(t)
  idp.fields.push('name', 'phone_number')
  idp.name = '  星河  '
  idp.phone = '+1 202-555-0118'
  idp.phoneVerified = true
  await signIn()
  const { user } = await session()
  assert.equal(user.nickname, '星河')
  assert.equal(user.phoneNumber, idp.phone)
  assert.equal(user.email, idp.email)
  assert.deepEqual(await visitor().session(), { authenticated: false })
  await logout()
  assert.deepEqual(await session(), { authenticated: false })
  idp.name = undefined
  idp.phoneVerified = false
  await signIn()
  const next = await session()
  assert.equal(next.user.id, user.id)
  assert.equal(next.user.nickname, null)
  assert.equal(next.user.phoneNumber, null)
})

test('optional malformed profile claims do not block login or impersonate a nickname', async (t) => {
  const { signIn, idp, session } = await fixture(t)
  idp.name = idp.email
  idp.phone = { number: '12345' }
  idp.phoneVerified = true
  await signIn()
  const { user } = await session()
  assert.equal(user.nickname, null)
  assert.equal(user.phoneNumber, null)
  assert.equal(user.email, idp.email)
})

test('no email never claims an existing guest, concurrent devices use one mapping', async (t) => {
  const { idp, db, signIn, visitor, session } = await fixture(t)
  db.prepare('INSERT INTO users VALUES(42,?,9,1)').run(idp.email)
  idp.email = undefined
  const other = visitor()
  await other.config()
  const results = await Promise.all([signIn(), other.signIn()])
  assert(results.every((item) => item.data.authenticated))
  assert.deepEqual(await session(), await other.session())
  assert.equal((await session()).user.email, null)
  assert.notEqual((await session()).user.id, 42)
  assert.equal(db.prepare('SELECT count(*) n FROM joy_identities').get().n, 1)
})

test('conflicting, ineligible and already-linked accounts cannot be claimed', async (t) => {
  const { db, idp, signIn, session } = await fixture(t)
  db.prepare('INSERT INTO users VALUES(7,?,1,1),(8,NULL,3,1)').run(idp.email)
  db.prepare('INSERT INTO legacy_emails VALUES(8,?)').run(idp.email)
  const res = await signIn()
  assert.equal(res.data.error, 'SIGN_IN_FAILED')
  assert.equal(res.data.requestId, res.headers['x-request-id'])
  assert(!JSON.stringify(res.data).includes('RECOVERY_REQUIRED'))
  db.exec('DELETE FROM legacy_emails; UPDATE users SET eligible=0 WHERE id=7')
  assert.equal((await signIn()).data.authenticated, false)
  db.exec('UPDATE users SET eligible=1 WHERE id=7')
  db.prepare('INSERT INTO joy_identities VALUES(?,?,?,7)').run(env.JOY_CLIENT_ID, endpoint, 'other')
  assert.equal((await signIn()).data.authenticated, false)
  assert.equal((await session()).authenticated, false)
  assert.equal(db.prepare('SELECT count(*) n FROM users').get().n, 2)
})

test('one-use callback is browser-bound, rejects wrong issuer, extra and duplicate fields, stale attempts and replay', async (t) => {
  const { send, db, start, idp, visitor } = await fixture(t)
  const other = visitor()
  await other.config()
  const cross = await start()
  assert.equal((await other.send(cross)).data.authenticated, false)
  assert.equal((await send(cross + '&code=duplicate')).data.authenticated, false)
  assert.equal((await send(cross)).data.authenticated, false)
  const wrong = await start()
  assert.equal((await send(wrong.replace('identity.example', 'bad.example'))).data.authenticated, false)
  const expired = await start()
  db.exec('UPDATE pending_signins SET deadline=0')
  assert.equal((await send(expired)).data.authenticated, false)
  const stale = await start()
  const fresh = await start()
  assert.equal((await send(stale)).data.authenticated, false)
  assert.equal((await send(fresh + '&state=again')).data.authenticated, false)
  assert.equal(idp.tokenCalls, 0)
  const responses = await Promise.all([send(fresh), send(fresh)])
  assert.equal(responses.filter((r) => r.data.authenticated).length, 1)
  assert.equal(idp.tokenCalls, 1)
})

test('signature, claims and verified UserInfo must all agree before any account is written', async (t) => {
  const { signIn, idp, db } = await fixture(t)
  idp.otherKey = (await generateKeyPair('RS256')).privateKey
  assert.equal((await signIn()).data.authenticated, false)
  delete idp.otherKey
  for (const invalid of [
    { iss: 'bad' },
    { aud: 'bad' },
    { sub: '' },
    { azp: 'bad' },
    { exp: 1 },
    { iat: 1 },
    { nonce: 'bad' },
  ]) {
    idp.claims = invalid
    assert.equal((await signIn()).data.authenticated, false)
  }
  assert(!idp.providerCalls.includes('/api/auth/oauth2/userinfo'))
  assert(!idp.providerCalls.includes('/api/auth/sso/status'))
  idp.claims = {}
  idp.profileSub = 'other'
  assert.equal((await signIn()).data.authenticated, false)
  delete idp.profileSub
  idp.verified = false
  assert.equal((await signIn()).data.authenticated, false)
  assert.equal(db.prepare('SELECT count(*) n FROM users').get().n, 0)
})

test('revocation clears the session, status outages deny access without creating accounts', async (t) => {
  const { session, signIn, idp, send, db } = await fixture(t)
  idp.isActive = false
  assert.equal((await signIn()).data.authenticated, false)
  assert.equal(db.prepare('SELECT count(*) n FROM users').get().n, 0)
  idp.isActive = true
  await signIn()
  idp.status = 503
  assert.equal((await send('/auth/joy/session')).status, 503)
  idp.status = 200
  idp.isActive = 'true'
  assert.equal((await send('/auth/joy/session')).status, 503)
  idp.isActive = true
  assert.equal((await session()).authenticated, true)
  idp.isActive = false
  assert.equal((await session()).authenticated, false)
  idp.isActive = true
  assert.equal((await session()).authenticated, false)
})

test('local logout rotates credentials and blocks old or malformed rounds even after browser session loss', async (t) => {
  const { signIn, logout, idp, cookies, config } = await fixture(t)
  assert.equal((await signIn(true)).data.authenticated, true)
  const result = await logout()
  assert.equal(result.status, 204)
  const marker = [...cookies.keys()].find((name) => name.endsWith('-logout'))
  const sessionName = [...cookies.keys()].find((name) => !name.endsWith('-logout'))
  assert(marker)
  cookies.delete(sessionName)
  await config()
  assert.equal((await signIn(true)).data.authenticated, false)
  const original = cookies.get(marker)
  cookies.set(marker, original + 'x')
  idp.loginId = randomId()
  idp.at = Date.now()
  assert.equal((await signIn(true)).data.authenticated, false)
  cookies.set(marker, original)
  assert.equal((await signIn(true)).data.authenticated, true)
  assert.equal(cookies.has(marker), false)
  await logout()
  idp.loginId = undefined
  assert.equal((await signIn(true)).data.authenticated, false)
  assert.equal((await signIn()).data.authenticated, true)
})

test('logout while status is pending invalidates the callback before account creation', async (t) => {
  const { db, idp, signIn, logout, session } = await fixture(t)
  const paused = Promise.withResolvers()
  const proceed = Promise.withResolvers()
  idp.onCheck = () => {
    paused.resolve()
    return proceed.promise
  }
  const incoming = signIn()
  await paused.promise
  assert.equal((await logout()).status, 204)
  proceed.resolve()
  assert.equal((await incoming).data.authenticated, false)
  assert.equal((await session()).authenticated, false)
  assert.equal(db.prepare('SELECT count(*) n FROM users').get().n, 0)
})

test('cancelling an unfinished dialog closes its pending code without logging the browser out', async (t) => {
  const { start, send, idp, session, signIn, config } = await fixture(t)
  const url = await start()
  assert.equal((await send('/auth/joy/cancel', 'POST', { 'x-csrf-token': 'bad' })).status, 403)
  assert.equal((await send('/auth/joy/cancel', 'POST')).status, 204)
  assert.equal((await send(url)).data.authenticated, false)
  assert.equal(idp.tokenCalls, 0)
  await signIn()
  await config()
  await send('/auth/joy/cancel', 'POST')
  assert.equal((await session()).authenticated, true)
})

test('old timestamps, repeated IDs and invalid clocks allow only explicit sign-in after logout', async (t) => {
  const { idp, signIn, logout } = await fixture(t)
  await signIn()
  await logout()
  const loginTime = idp.at
  idp.at = Date.now()
  assert.equal((await signIn(true)).data.authenticated, false)
  idp.loginId = randomId()
  for (const invalidTime of [loginTime, 0, Date.now() + 60000, undefined]) {
    idp.at = invalidTime
    assert.equal((await signIn(true)).data.authenticated, false)
  }
  assert.equal((await signIn()).data.authenticated, true)
})
