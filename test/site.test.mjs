import { test } from 'node:test'
import assert from 'node:assert/strict'
import { request } from 'node:http'
import { generateKeyPair, exportJWK, SignJWT } from 'jose'
import { createApp } from '../dist/app.js'
import { Settings } from '../dist/config/settings.js'
import { StoreService } from '../dist/modules/auth/store.service.js'
import { digest, randomId } from '../dist/modules/auth/types.js'

const origin = 'https://folio.example.com'
const endpoint = 'https://identity.example.test'
const uat = {
  JOY_ISSUER: 'https://joy-browser-api-uat.zhiqingresearch.com',
  JOY_WEB_ORIGIN: 'https://joy-browser-uat.zhiqingresearch.com',
}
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

async function fixture(t, overrides = {}, registration = {}) {
  const cfg = new Settings({ ...env, ...overrides })
  const endpoint = cfg.joy.issuer
  const origin = cfg.origin
  const host = new URL(origin).host
  cfg.database = ':memory:'
  const idp = {
    email: 'traveler@example.test',
    sub: 'identity-one',
    loginId: randomId(),
    at: Date.now() - 60000,
    isActive: true,
    providerCalls: [],
    tokenCalls: 0,
    fields: ['email', 'name', 'picture', 'locale'],
    socialFields: ['provider_user_id', 'username', 'display_name', 'email', 'phone_number', 'picture'],
    access: randomId(),
    grant: randomId(),
    claims: {},
    status: 200,
  }
  const requests = new Map()
  const grants = new Set()
  const failures = []
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    if (idp.statusTimeout && String(url).endsWith('/api/auth/sso/status'))
      throw new DOMException('Timed out', 'TimeoutError')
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
          assert.deepEqual(JSON.parse(init.body), { origin, redirect_uri: cfg.callback })
          return Response.json(
            {
              issuer: endpoint,
              client_id: env.JOY_CLIENT_ID,
              origin,
              web_origin: cfg.joy.webOrigin,
              redirect_uri: cfg.callback,
              profile_fields: idp.fields,
              social_fields: idp.socialFields,
              requestId: 'mock-reference-123',
              ...registration,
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
          assert.equal(values.get('redirect_uri'), cfg.callback)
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
          grants.add(idp.grant)
          return Response.json({
            access_token: idp.access,
            id_token: signed,
            joy_session: idp.grant,
            joy_login_at: idp.at,
            joy_login_id: idp.loginId,
            token_type: 'Bearer',
            expires_in: 300,
            ...idp.token,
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
            social_account: idp.social,
          })
        case '/api/auth/sso/status':
          assert.ok(grants.has(JSON.parse(init.body).joy_session))
          await idp.onCheck?.()
          return Response.json(
            { active: idp.revokedGrant === JSON.parse(init.body).joy_session ? false : idp.isActive },
            { status: idp.status },
          )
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
    function send(path, method = 'GET', headers = {}, body, signal) {
      return new Promise((resolve, reject) => {
        const req = request(
          {
            hostname: '127.0.0.1',
            port,
            signal,
            path,
            method,
            headers: {
              host,
              cookie: Array.from(cookies, ([name, value]) => name + '=' + value).join('; '),
              'sec-fetch-site': 'same-origin',
              ...(method === 'POST' ? { origin, 'x-csrf-token': csrf } : {}),
              ...(body ? { 'content-type': 'application/json' } : {}),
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
        req.end(body && JSON.stringify(body))
      })
    }
    async function start(silent = false, isSwitch = false) {
      const result = await send('/login/joy?sdk=1' + (isSwitch ? '&switch=1' : silent ? '&silent=1' : ''))
      assert.equal(result.status, 200)
      const url = new URL(result.data.authorizationUrl)
      assert.equal(url.origin + url.pathname, endpoint + '/api/auth/oauth2/authorize')
      const q = url.searchParams
      assert.equal(q.size, 9)
      assert.equal(q.get('redirect_uri'), cfg.callback)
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
    const startSwitch = () => start(false, true)
    const switchAccount = async () => send(await startSwitch())
    return { cookies, send, start, signIn, logout, startSwitch, switchAccount, config, session }
  }
  const first = visitor()
  const initial = await first.config()
  return { ...first, initial, idp, db, visitor, server: app.getHttpServer() }
}

test('SSO home, hidden guest flow, no secret in the browser, origin and CSRF enforced', async (t) => {
  const { send, session, initial } = await fixture(t)
  assert.equal(initial.status, 200)
  assert(!JSON.stringify(initial).includes(env.JOY_CLIENT_SECRET))
  assert.match(initial.headers['set-cookie'][0], /^__Host-folio-.+HttpOnly; Secure; SameSite=Lax/)
  assert.equal(initial.headers['cache-control'], 'no-store')
  assert.equal((await send('/demo/guest', 'POST', {}, { email: 'not-email' })).status, 400)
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

function siteConfig(site) {
  return { APP_ORIGIN: site, JOY_REDIRECT_URI: site + '/auth/joy/callback' }
}

test('only paired UAT endpoints allow canonical test origins beyond HTTPS domains', () => {
  for (const site of [
    'http://192.168.1.20:3030',
    'http://203.0.113.8:8090',
    'https://203.0.113.8',
    'https://10.0.0.2:3031',
    'http://folio.test',
    'http://journal.uat.example.com:8080',
  ]) {
    const config = { ...env, ...siteConfig(site) }
    assert.equal(new Settings({ ...config, ...uat }).origin, site)
    for (const provider of [
      {},
      { JOY_ISSUER: uat.JOY_ISSUER },
      { JOY_WEB_ORIGIN: uat.JOY_WEB_ORIGIN },
      { ...uat, NODE_ENV: 'production' },
      { ...uat, APP_MODE: 'dev' },
    ]) {
      assert.throws(() => new Settings({ ...config, ...provider }))
    }
  }
  for (const site of [
    'http://localhost:3030',
    'http://localhost:80',
    'https://localhost:443',
    'https://folio.test:8443',
  ]) {
    assert.equal(new Settings({ ...env, ...siteConfig(site) }).isUatSite, false)
  }
})

test('registered single-label HTTPS hosts retain normal Web login, including on UAT', async (t) => {
  for (const provider of [{}, uat]) {
    const site = provider === uat ? 'https://internal:8443' : 'https://internal'
    await t.test(site, async (child) => {
      const options = { ...provider, ...siteConfig(site) }
      assert.equal(new Settings({ ...env, ...options }).isUatSite, false)
      assert.throws(() => new Settings({ ...env, ...provider, ...siteConfig('http://internal:8080') }))
      const { initial, signIn, session, idp } = await fixture(child, options)
      assert.equal(initial.status, 200)
      assert.match(initial.headers['set-cookie'][0], /Secure/)
      assert.equal(idp.providerCalls.length, 0)
      assert.deepEqual((await signIn()).data, { authenticated: true })
      assert.equal((await session()).authenticated, true)
    })
  }
})

test('noncanonical and ambiguous test origins are refused before discovery', () => {
  for (const site of [
    'http://0.0.0.0:3030',
    'http://127.0.0.1:3030',
    'https://127.0.0.2',
    'http://169.254.2.4:3030',
    'https://169.254.1.2',
    'http://[::1]:3030',
    'https://[2001:db8::1]',
    'http://192.168.1.20',
    'http://203.0.113.9:80',
    'https://203.0.113.8:443',
    'http://192.168.001.1:3030',
    'http://0x7f000001:3030',
    'http://127.1:3030',
    'http://3232235777:3030',
    'http://folio.test:0',
    'http://folio.test:80',
    'http://folio.test:08080',
    'http://folio.test:65536',
    'http://single',
    'http://a.localhost',
    'http://a..test',
    'http://a.test.',
    'http://foo_bar.test',
    'http://*.test',
    'http://-bad.test',
    'http://bad-.test',
    'http://Folio.test',
    'http://name:pass@folio.test',
    'http://folio.test/',
    'http://folio.test?query',
    'http://folio.test#hash',
    'http://folio.test/path',
    'https://*.example.com',
    'https://192.168.1.1:0',
    'ftp://folio.test',
    'http://224.0.0.1:8080',
  ])
    assert.throws(() => new Settings({ ...env, ...uat, ...siteConfig(site) }), site)
})

test('UAT rejects mismatched registered origins, callbacks and clients before SDK initialization', async (t) => {
  const site = 'http://203.0.113.10:8080'
  const different = 'http://203.0.113.10:8081'
  for (const mismatch of [
    { origin: different },
    { redirect_uri: different + '/auth/joy/callback' },
    { client_id: 'other' },
  ]) {
    await t.test(Object.keys(mismatch)[0], async (child) => {
      const { initial, send, db } = await fixture(child, { ...uat, ...siteConfig(site) }, mismatch)
      assert.equal(initial.status, 503)
      assert.equal(initial.headers['set-cookie'], undefined)
      assert.equal(initial.data.enabled, undefined)
      assert.equal(db.prepare('SELECT count(*) n FROM browsers').get().n, 0)
      assert.equal((await send('/login/joy?sdk=1')).data.authorizationUrl, undefined)
    })
  }
})

test('cookies and requests on the same UAT host remain scoped to the registered port', async (t) => {
  for (const site of [
    'http://203.0.113.8:3030',
    'https://203.0.113.8:3030',
    'http://demo.example.test:3030',
  ]) {
    await t.test(site, async (child) => {
      const options = { ...uat, ...siteConfig(site) }
      const { send, signIn, session, cookies, db, initial, idp } = await fixture(child, options)
      const other = site.replace(':3030', ':3031')
      assert.equal(initial.status, 200)
      assert.equal(initial.headers['set-cookie'][0].includes('Secure'), site.startsWith('https:'))
      assert.equal((await send('/auth/joy/session', 'GET', { host: new URL(other).host })).status, 403)
      assert.equal((await send('/login/joy?sdk=1', 'GET', { origin: other })).status, 403)
      assert.equal((await signIn()).data.authenticated, true)
      assert.equal((await session()).authenticated, true)
      assert.equal(idp.providerCalls.filter((path) => path === '/api/auth/sso/check').length, 1)
      const token = cookies.values().next().value
      const getBrowser = db.prepare('SELECT key FROM browsers WHERE key=?')
      assert.ok(getBrowser.get(digest(site + '\0' + token)))
      assert.equal(getBrowser.get(digest(other + '\0' + token)), undefined)
      assert.equal((await send('/logout', 'POST', { origin: other })).status, 403)
    })
  }
})

test('a UAT registration outage stops authorization but still allows local logout', async (t) => {
  const { signIn, idp, send, logout, session } = await fixture(t, {
    ...uat,
    ...siteConfig('http://203.0.113.8:3030'),
  })
  await signIn()
  const later = Date.now() + 301000
  t.mock.method(Date, 'now', () => later)
  idp.checkStatus = 503
  assert.equal((await send('/auth/joy/session')).status, 503)
  assert.equal((await send('/login/joy?sdk=1')).data.authorizationUrl, undefined)
  const calls = idp.providerCalls.length
  assert.equal((await logout()).status, 204)
  assert.deepEqual(await session(), { authenticated: false })
  assert.equal(idp.providerCalls.length, calls)
})

test('LAN sign-in uses the registered IP, port and callback and keeps its own session', async (t) => {
  const lan = 'http://192.168.1.20:3030'
  const options = { ...uat, ...siteConfig(lan) }
  assert.equal(new Settings({ ...env, ...options }).lanAddress, '192.168.1.20')
  assert.throws(() => new Settings({ ...env, ...options, PORT: '3031' }))
  assert.throws(() => new Settings({ ...env, ...options, JOY_ISSUER: lan }))
  const { initial, send, cookies, db, signIn, session, logout, switchAccount, idp } = await fixture(
    t,
    options,
  )
  assert.match(initial.headers['set-cookie'][0], /^folio-.+HttpOnly; SameSite=Lax/)
  assert.equal((await send('/example/config', 'GET', { host: 'folio.example.com' })).status, 403)
  assert.equal((await send('/logout', 'POST', { origin })).status, 403)
  assert.equal((await signIn()).data.authenticated, true)
  assert.equal((await session()).authenticated, true)
  const token = cookies.values().next().value
  assert.equal(db.prepare('SELECT key FROM browsers WHERE key=?').get(digest(token)), undefined)
  idp.token = { joy_account_selected: true }
  assert.equal((await switchAccount()).data.authenticated, true)
  assert.equal((await logout()).status, 204)
  assert.deepEqual(await session(), { authenticated: false })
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

test('verified email cannot claim a guest, existing session and Joy binding win', async (t) => {
  const { signIn, db, session, send, idp, logout, initial, config } = await fixture(t)
  db.prepare('INSERT INTO users VALUES (42,?,7,1)').run(idp.email.toUpperCase())
  db.prepare('INSERT INTO legacy_emails VALUES(42,?)').run(idp.email)
  assert.equal((await signIn()).data.authenticated, false)
  assert.equal(db.prepare('SELECT count(*) n FROM joy_identities').get().n, 0)
  assert.equal(db.prepare('SELECT stamps FROM users WHERE id=42').get().stamps, 7)
  idp.email = 'new@example.test'
  const result = await signIn()
  assert.deepEqual(result.data, { authenticated: true })
  assert.notEqual(result.headers['set-cookie'][0], initial.headers['set-cookie'][0])
  assert.equal((await send('/logout', 'POST')).status, 403)
  const account = await session()
  assert.notEqual(account.user.id, 42)
  assert.equal(account.user.stamps, 0)
  assert.equal(db.prepare('SELECT eligible FROM users WHERE id=?').get(account.user.id).eligible, 0)
  assert.ok((await send('/login/joy?sdk=1')).data.authorizationUrl)
  assert.notEqual((await config()).data.csrf, initial.data.csrf)
  await logout()
  idp.email = 'traveler@example.test'
  await signIn()
  assert.deepEqual((await session()).user, { ...account.user, email: idp.email })
  assert.equal(db.prepare('SELECT email FROM users WHERE id=42').get().email, 'TRAVELER@EXAMPLE.TEST')
  assert.equal(db.prepare('SELECT count(*) n FROM users').get().n, 2)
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

test('only the signed-in session receives its nickname and shared Telegram phone', async (t) => {
  const { signIn, idp, session, visitor, logout } = await fixture(t)
  idp.name = '  星河  '
  idp.social = { provider: 'telegram', phone_number: '+1 202-555-0118' }
  await signIn()
  const { user } = await session()
  assert.equal(user.nickname, '星河')
  assert.equal(user.telegramPhone, idp.social.phone_number)
  assert.equal(user.email, idp.email)
  assert.deepEqual(await visitor().session(), { authenticated: false })
  await logout()
  assert.deepEqual(await session(), { authenticated: false })
  idp.name = undefined
  idp.social = undefined
  await signIn()
  const next = await session()
  assert.equal(next.user.id, user.id)
  assert.equal(next.user.nickname, null)
  assert.equal(next.user.telegramPhone, null)
})

test('optional malformed profile claims do not block login or impersonate a nickname', async (t) => {
  const { signIn, idp, session } = await fixture(t)
  idp.name = idp.email
  idp.social = { provider: 'telegram', phone_number: { number: '12345' } }
  await signIn()
  const { user } = await session()
  assert.equal(user.nickname, null)
  assert.equal(user.telegramPhone, null)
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
  const firstTab = await start()
  const secondTab = await start()
  assert.equal((await send(secondTab + '&state=again')).data.authenticated, false)
  assert.equal(idp.tokenCalls, 0)
  const responses = await Promise.all([send(firstTab), send(firstTab)])
  assert.equal(responses.filter((r) => r.data.authenticated).length, 1)
  assert.equal(idp.tokenCalls, 1)
  assert.equal((await send(secondTab)).data.authenticated, false)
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

test('refresh after logout silently consumes only the old round and preserves a manual login in another tab', async (t) => {
  const { signIn, session, logout, config, start, send, cookies, idp, db } = await fixture(t)
  await signIn()
  const signedIn = await session()
  assert.equal(signedIn.authenticated, true)
  await logout()
  const marker = [...cookies.keys()].find((name) => name.endsWith('-logout'))
  assert.ok(marker)
  const afterLogout = new Map(cookies)
  const before = db.prepare('SELECT * FROM browsers').get()
  const manual = await start()
  await config()
  const silent = await start(true)
  const calls = idp.tokenCalls
  const result = await send(silent)
  assert.equal(result.status, 200)
  assert.deepEqual(result.data, { authenticated: false })
  assert.equal(result.headers['x-request-id'], undefined)
  assert.equal(result.headers['set-cookie'], undefined)
  assert.equal(idp.tokenCalls, calls + 1)
  assert.deepEqual(cookies, afterLogout)
  assert.deepEqual(db.prepare('SELECT * FROM browsers').get(), before)
  assert.deepEqual(await session(), { authenticated: false })
  assert.equal(db.prepare('SELECT count(*) n FROM pending_signins').get().n, 1)
  assert.equal((await send(silent)).data.error, 'SIGN_IN_FAILED')
  assert.equal(idp.tokenCalls, calls + 1)
  assert.deepEqual((await send(manual)).data, { authenticated: true })
  assert.equal(idp.tokenCalls, calls + 2)
  assert.equal(cookies.has(marker), false)
  assert.deepEqual(await session(), signedIn)
})

test('old rounds do not hide signature, identity, grant or state errors', async (t) => {
  const { signIn, logout, config, start, send, cookies, idp, session } = await fixture(t)
  await signIn()
  await logout()
  await config()
  const before = new Map(cookies)
  for (const invalid of [
    { claims: { nonce: 'wrong' } },
    { profileSub: 'wrong' },
    { isActive: false },
    { token: { access_token: '' } },
    { statusTimeout: true },
  ]) {
    const saved = { ...idp }
    Object.assign(idp, invalid)
    const result = await send(await start(true))
    assert.equal(result.data.error, 'SIGN_IN_FAILED')
    assert.ok(result.data.requestId)
    assert.equal(result.headers['set-cookie'], undefined)
    for (const key of Object.keys(invalid)) idp[key] = saved[key]
  }
  const wrongState = (await start(true)).replace(/state=[^&]+/, 'state=' + randomId())
  assert.equal((await send(wrongState)).data.error, 'SIGN_IN_FAILED')
  assert.deepEqual(cookies, before)
  assert.deepEqual(await session(), { authenticated: false })
})

test('a refresh followed by one manual click reuses the signed-in Joy account', async (t) => {
  const { signIn, session, logout, config, idp } = await fixture(t)
  await signIn()
  const original = await session()
  await logout()
  await config()
  assert.deepEqual((await signIn(true)).data, { authenticated: false })
  const calls = idp.tokenCalls
  assert.deepEqual((await signIn()).data, { authenticated: true })
  assert.equal(idp.tokenCalls, calls + 1)
  assert.deepEqual(await session(), original)
})

test('local logout rotates credentials and blocks old or malformed rounds even after browser session loss', async (t) => {
  const { signIn, logout, idp, cookies, config } = await fixture(t)
  assert.equal((await signIn()).data.authenticated, true)
  const result = await logout()
  assert.equal(result.status, 204)
  const marker = [...cookies.keys()].find((name) => name.endsWith('-logout'))
  const sessionName = [...cookies.keys()].find((name) => !name.endsWith('-logout'))
  assert(marker)
  cookies.delete(sessionName)
  await config()
  assert.deepEqual((await signIn(true)).data, { authenticated: false })
  const original = cookies.get(marker)
  cookies.set(marker, original + 'x')
  idp.loginId = randomId()
  idp.at = Date.now()
  assert.equal((await signIn(true)).data.error, 'SIGN_IN_FAILED')
  cookies.set(marker, original)
  assert.equal((await signIn(true)).data.authenticated, true)
  assert.equal(cookies.has(marker), false)
  await logout()
  idp.loginId = undefined
  assert.equal((await signIn(true)).data.error, 'SIGN_IN_FAILED')
  assert.equal((await signIn()).data.authenticated, true)
})

const modeHeader = 'x-joy-logout-mode'

test('logout rejects ambiguous modes, failed CSRF and uncommitted writes without confirmation', async (t) => {
  const { send, config, signIn, session, db, logout } = await fixture(t)
  await signIn()
  await config()
  const complete = { mode: 'complete' }
  for (const [body, headers, status] of [
    [{}, {}, 400],
    [{ mode: 'normal' }, {}, 400],
    [{ mode: 'unknown' }, {}, 400],
    [complete, {}, 400],
    [complete, { 'content-type': 'text/plain' }, 400],
    [complete, { 'x-csrf-token': 'stale' }, 403],
    [complete, { origin: 'https://other.example.test' }, 403],
  ]) {
    const reply = await send('/logout', 'POST', headers, body)
    assert.equal(reply.status, status)
    assert.equal(reply.headers[modeHeader], undefined)
  }
  assert.equal((await send('/logout?mode=complete', 'POST')).status, 400)
  db.exec("CREATE TRIGGER fail_write BEFORE INSERT ON browsers BEGIN SELECT RAISE(ABORT,'failed'); END")
  const failed = await send('/logout', 'POST')
  assert.equal(failed.status, 503)
  assert.equal(failed.headers[modeHeader], undefined)
  assert.equal(failed.headers['set-cookie'], undefined)
  assert.equal((await session()).authenticated, true)
  db.exec('DROP TRIGGER fail_write')
  const normal = await logout()
  assert.equal(normal.status, 204)
  assert.equal(normal.headers[modeHeader], undefined)
})

function selectSecondAccount(idp) {
  idp.token = { joy_account_selected: true }
  idp.sub = 'identity-two'
  idp.email = 'second@example.test'
  idp.name = 'Taylor'
  idp.loginId = randomId()
  idp.grant = randomId()
}

test('switch is available only to verified site accounts and never leaks into the authorization request', async (t) => {
  const { send, db, idp, signIn, switchAccount, session } = await fixture(t)
  for (const query of [
    'switch=0',
    'switch=1&silent=1',
    'switch=1&switch=1',
    'switch=true',
    'mode=switch',
  ]) {
    assert.equal((await send('/login/joy?sdk=1&' + query)).status, 400)
  }
  for (const headers of [{}, { cookie: '' }]) {
    const guest = await send('/login/joy?sdk=1&switch=1', 'GET', headers)
    assert.equal(guest.status, 401)
    assert.equal(guest.data.authorizationUrl, undefined)
  }
  assert.equal(db.prepare('SELECT count(*) n FROM pending_signins').get().n, 0)
  assert.equal(idp.providerCalls.length, 0)
  await signIn()
  selectSecondAccount(idp)
  assert.equal((await switchAccount()).data.authenticated, true)
  assert.equal((await session()).user.email, idp.email)
})

test('expired, revoked and unverifiable sessions cannot start a switch', async (t) => {
  const { send, db, idp, signIn, session } = await fixture(t)
  await signIn()
  async function rejectSwitch(status) {
    const response = await send('/login/joy?sdk=1&switch=1')
    assert.equal(response.status, status)
    assert.equal(response.data.authorizationUrl, undefined)
    assert.equal(db.prepare('SELECT count(*) n FROM pending_signins').get().n, 0)
  }
  idp.statusTimeout = true
  await rejectSwitch(503)
  idp.statusTimeout = false
  assert.equal((await session()).authenticated, true)
  idp.isActive = false
  await rejectSwitch(401)
  assert.deepEqual(await session(), { authenticated: false })
  idp.isActive = true
  await signIn()
  db.exec("UPDATE browsers SET data=json_set(data, '$.auth.expires', 1)")
  await rejectSwitch(401)
  assert.deepEqual(await session(), { authenticated: false })
})

test('an expired original session cannot be replaced by a valid new account', async (t) => {
  const { db, idp, signIn, session, switchAccount } = await fixture(t)
  await signIn()
  selectSecondAccount(idp)
  idp.onProfile = () => db.exec("UPDATE browsers SET data=json_set(data, '$.auth.expires', 1)")
  const result = await switchAccount()
  assert.equal(result.data.error, 'SIGN_IN_FAILED')
  assert.equal(result.headers['set-cookie'], undefined)
  assert.deepEqual(await session(), { authenticated: false })
  assert.equal(db.prepare('SELECT count(*) n FROM users').get().n, 1)
})

test('a revoked original grant blocks switching even when the selected account is valid', async (t) => {
  const { db, idp, signIn, session, startSwitch, send } = await fixture(t)
  await signIn()
  const callback = await startSwitch()
  idp.revokedGrant = idp.grant
  selectSecondAccount(idp)
  const result = await send(callback)
  assert.equal(result.data.error, 'SIGN_IN_FAILED')
  assert.deepEqual(await session(), { authenticated: false })
  assert.equal(db.prepare('SELECT count(*) n FROM users').get().n, 1)
})

test('a slow grant check in the first tab cannot supersede a later switch', async (t) => {
  const { signIn, idp, send, startSwitch, db, session } = await fixture(t)
  await signIn()
  const checking = Promise.withResolvers()
  const release = Promise.withResolvers()
  idp.onCheck = () => {
    delete idp.onCheck
    checking.resolve()
    return release.promise
  }
  const first = send('/login/joy?sdk=1&switch=1')
  await checking.promise
  const second = await startSwitch()
  release.resolve()
  const stale = await first
  assert.equal(Object.hasOwn(stale.data, 'authorizationUrl'), false)
  assert.equal(db.prepare('SELECT count(*) n FROM pending_signins').get().n, 1)
  selectSecondAccount(idp)
  assert.equal((await send(second)).data.authenticated, true)
  assert.equal((await session()).user.email, idp.email)
})

test('a denied switch consumes only its own state', async (t) => {
  const { signIn, start, startSwitch, db, send, session } = await fixture(t)
  await signIn()
  const before = await session()
  await start()
  const denied = await startSwitch()
  const independent = await start()
  await send(denied.replace(/code=[^&]+/, 'error=access_denied'))
  assert.equal(db.prepare('SELECT count(*) n FROM pending_signins').get().n, 2)
  assert.deepEqual(await session(), before)
  assert.equal((await send(independent)).data.authenticated, true)
})

test('manual URLs are fresh even while signed in and ordinary login cannot change accounts', async (t) => {
  const { signIn, session, start, send, db, idp, visitor } = await fixture(t)
  await signIn()
  const original = await session()
  const first = await start()
  const second = await start()
  assert.notEqual(first, second)
  selectSecondAccount(idp)
  idp.token = {}
  assert.equal((await send(first)).data.authenticated, false)
  assert.deepEqual(await session(), original)
  assert.equal(db.prepare('SELECT count(*) n FROM users').get().n, 1)
  const other = visitor()
  await other.config()
  await other.signIn()
  assert.notEqual((await other.session()).user.id, original.user.id)
  assert.equal((await send(second)).data.authenticated, false)
  assert.deepEqual(await session(), original)
})

test('only switching accepts an explicit boolean selection proof from the token response', async (t) => {
  const { signIn, idp, startSwitch, switchAccount, session, send, db } = await fixture(t)
  for (const value of [false, true, 'true', null, 0]) {
    idp.token = { joy_account_selected: value }
    assert.equal((await signIn()).data.authenticated, false)
    assert.equal((await signIn(true)).data.authenticated, false)
  }
  idp.token = {}
  await signIn()
  const original = await session()
  selectSecondAccount(idp)
  idp.claims = { joy_account_selected: true }
  for (const value of [undefined, false, 'true', 1, null]) {
    idp.token = { joy_account_selected: value }
    assert.equal((await switchAccount()).data.authenticated, false)
    assert.deepEqual(await session(), original)
  }
  idp.token = { joy_account_selected: true }
  for (const extra of ['&switch=1', '&joy_account_selected=true']) {
    assert.equal((await send((await startSwitch()) + extra)).data.authenticated, false)
  }
  assert.equal(db.prepare('SELECT count(*) n FROM users').get().n, 1)
  assert.deepEqual(await session(), original)
})

test('switching replaces only this session, rotates CSRF, and never reassigns the first account', async (t) => {
  const { signIn, idp, switchAccount, session, config, visitor, db, logout, send } = await fixture(t)
  idp.social = { provider: 'telegram', phone_number: '+12025550123' }
  await signIn()
  const first = await session()
  const other = visitor()
  await other.config()
  await other.signIn()
  const before = await config()
  selectSecondAccount(idp)
  idp.social = undefined
  const response = await switchAccount()
  assert.equal(response.data.authenticated, true)
  assert.ok(response.headers['set-cookie'])
  assert.equal((await send('/logout', 'POST')).status, 403)
  assert.notEqual((await config()).data.csrf, before.data.csrf)
  const second = await session()
  assert.notEqual(second.user.id, first.user.id)
  assert.equal(second.user.email, idp.email)
  assert.equal(second.user.nickname, 'Taylor')
  assert.equal(second.user.telegramPhone, null)
  assert.deepEqual(await other.session(), first)
  assert.equal(db.prepare('SELECT count(*) n FROM joy_identities').get().n, 2)
  await logout()
  idp.token = {}
  idp.sub = 'identity-one'
  idp.email = first.user.email
  assert.equal((await signIn(true)).data.authenticated, false)
  assert.equal((await signIn()).data.authenticated, true)
  assert.equal((await session()).user.id, first.user.id)
})

test('a failed session rotation rolls back the new account, binding and cookie', async (t) => {
  const { signIn, session, switchAccount, idp, db, config } = await fixture(t)
  await signIn()
  const before = await session()
  const { data } = await config()
  selectSecondAccount(idp)
  db.exec(
    "CREATE TRIGGER fail_rotation BEFORE INSERT ON browsers WHEN json_extract(NEW.data, '$.version') > 1 BEGIN SELECT RAISE(ABORT,'failed'); END",
  )
  const result = await switchAccount()
  assert.equal(result.data.authenticated, false)
  assert.equal(result.headers['set-cookie'], undefined)
  assert.equal(db.prepare('SELECT count(*) n FROM users').get().n, 1)
  assert.equal(db.prepare('SELECT count(*) n FROM joy_identities').get().n, 1)
  assert.equal((await config()).data.csrf, data.csrf)
  assert.deepEqual(await session(), before)
})

test('switch rejection, expiration, revocation and profile errors leave A intact', async (t) => {
  const { signIn, idp, startSwitch, session, config, db, send } = await fixture(t)
  await signIn()
  const a = await session()
  await config()
  selectSecondAccount(idp)
  const denied = await startSwitch()
  assert.equal(
    (await send(denied.replace(/code=[^&]+/, 'error=access_denied'))).data.authenticated,
    false,
  )
  const expired = await startSwitch()
  db.exec('UPDATE pending_signins SET deadline=0')
  assert.equal((await send(expired)).data.authenticated, false)
  for (const bad of [
    { profileSub: 'someone-else' },
    { isActive: false },
    { status: 503 },
    { statusTimeout: true },
    { email: a.user.email },
  ]) {
    const saved = { ...idp }
    const callback = await startSwitch()
    Object.assign(idp, bad)
    const result = await send(callback)
    assert.equal(result.data.authenticated, false)
    assert.equal(result.data.error, 'SIGN_IN_FAILED')
    for (const key of Object.keys(bad)) idp[key] = saved[key]
    assert.deepEqual(await session(), a)
  }
  assert.equal(db.prepare('SELECT count(*) n FROM users').get().n, 1)
})

for (const action of ['switch', 'logout', 'change original account', 'change version']) {
  test('a pending switch cannot commit after ' + action, async (t) => {
    const { signIn, session, config, idp, db, send, logout, startSwitch, switchAccount } =
      await fixture(t)
    await signIn()
    const a = await session()
    await config()
    selectSecondAccount(idp)
    const ready = Promise.withResolvers()
    const release = Promise.withResolvers()
    idp.onProfile = () => {
      ready.resolve()
      return release.promise
    }
    const incoming = switchAccount()
    await ready.promise
    delete idp.onProfile
    let next
    if (action === 'switch') next = await startSwitch()
    if (action === 'logout') await logout()
    if (action === 'change original account')
      db.exec("UPDATE browsers SET data=json_set(data,'$.auth.userId',999)")
    if (action === 'change version') db.exec("UPDATE browsers SET data=json_set(data,'$.version',99)")
    release.resolve()
    assert.equal((await incoming).data.authenticated, false)
    assert.equal(db.prepare('SELECT count(*) n FROM users').get().n, 1)
    if (action === 'logout') assert.deepEqual(await session(), { authenticated: false })
    if (action === 'switch') assert.deepEqual(await session(), a)
    if (next) assert.equal((await send(next)).data.authenticated, true)
  })
}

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

test('old timestamps, repeated IDs and invalid clocks allow only explicit sign-in after logout', async (t) => {
  const { idp, signIn, logout } = await fixture(t)
  await signIn()
  await logout()
  const loginTime = idp.at
  idp.at = Date.now()
  assert.deepEqual((await signIn(true)).data, { authenticated: false })
  idp.loginId = randomId()
  idp.at = loginTime
  assert.deepEqual((await signIn(true)).data, { authenticated: false })
  for (const invalidTime of [0, Date.now() + 60000, undefined]) {
    idp.at = invalidTime
    assert.equal((await signIn(true)).data.error, 'SIGN_IN_FAILED')
  }
  assert.equal((await signIn()).data.authenticated, true)
})

test('a verified new identity waits for the first click without clearing the sign-out marker', async (t) => {
  const { logout, idp, cookies, send, start, signIn, session, db } = await fixture(t)
  const earlier = Date.now() - 1000
  const clock = t.mock.method(Date, 'now', () => earlier)
  await logout()
  clock.mock.restore()
  const marker = [...cookies.keys()].find((name) => name.endsWith('-logout'))
  assert.ok(marker)
  const before = new Map(cookies)
  const browser = db.prepare('SELECT * FROM browsers').get()
  idp.at = Date.now()
  const callback = await start(true)
  const result = await send(callback)
  assert.equal(result.status, 200)
  assert.deepEqual(result.data, { authenticated: false })
  assert.equal(result.headers['x-request-id'], undefined)
  assert.equal(result.headers['set-cookie'], undefined)
  assert.deepEqual(cookies, before)
  assert.deepEqual(db.prepare('SELECT * FROM browsers').get(), browser)
  assert.equal(db.prepare('SELECT count(*) n FROM users').get().n, 0)
  assert.equal(db.prepare('SELECT count(*) n FROM joy_identities').get().n, 0)
  assert.deepEqual(await session(), { authenticated: false })
  assert.equal((await send(callback)).data.error, 'SIGN_IN_FAILED')
  assert.equal(idp.tokenCalls, 1)
  assert.deepEqual((await signIn()).data, { authenticated: true })
  assert.equal(idp.tokenCalls, 2)
  assert.equal(cookies.has(marker), false)
  assert.equal((await session()).user.email, idp.email)
  assert.equal(db.prepare('SELECT count(*) n FROM users').get().n, 1)
})

test('unbound identities do not hide validation failures or email conflicts during silent login', async (t) => {
  const { signIn, idp, db, session } = await fixture(t)
  for (const invalid of [
    { claims: { nonce: 'mismatch' } },
    { profileSub: 'wrong' },
    { isActive: false },
    { loginId: undefined },
    { token: { access_token: '' } },
  ]) {
    const saved = { ...idp }
    Object.assign(idp, invalid)
    const response = await signIn(true)
    assert.equal(response.data.error, 'SIGN_IN_FAILED')
    assert.ok(response.data.requestId)
    for (const key of Object.keys(invalid)) idp[key] = saved[key]
  }
  db.prepare('INSERT INTO users VALUES (42,?,7,1)').run(idp.email)
  assert.equal((await signIn(true)).data.error, 'SIGN_IN_FAILED')
  assert.equal(db.prepare('SELECT count(*) n FROM joy_identities').get().n, 0)
  assert.deepEqual(await session(), { authenticated: false })
})

test('first silent visit never registers; an explicit email-less login enables future silent visits', async (t) => {
  const { signIn, db, idp, visitor, session, send, config } = await fixture(t)
  idp.email = undefined
  idp.social = {
    provider: 'telegram',
    email: 'other@example.test',
    provider_user_id: '12345678909876543210',
  }
  assert.deepEqual((await signIn(true)).data, { authenticated: false })
  assert.equal(db.prepare('SELECT count(*) n FROM users').get().n, 0)
  assert.equal(db.prepare('SELECT count(*) n FROM joy_identities').get().n, 0)
  assert.equal((await signIn()).data.authenticated, true)
  const first = await session()
  assert.equal(first.user.email, null)
  await config()
  assert.equal((await send('/demo/guest', 'POST', {}, { email: 'other@example.test' })).status, 409)
  assert.deepEqual(await session(), first)
  const other = visitor()
  await other.config()
  assert.equal((await other.signIn(true)).data.authenticated, true)
  assert.deepEqual(await other.session(), first)
  assert.equal(db.prepare('SELECT count(*) n FROM users').get().n, 1)
})

test('a live guest never authenticates, transfers stamps or reopens a formal account', async (t) => {
  const { send, config, session, signIn, idp, db, logout } = await fixture(t)
  const guest = await send('/demo/guest', 'POST', {}, { email: idp.email })
  assert.equal(guest.status, 200)
  assert.deepEqual(await session(), { authenticated: false })
  assert.equal((await signIn()).data.authenticated, false)
  assert.equal((await config()).data.guest.id, guest.data.guest.id)
  idp.email = 'separate@example.test'
  assert.equal((await signIn(true)).data.authenticated, false)
  assert.equal((await signIn()).data.authenticated, true)
  assert.equal((await config()).data.guest, undefined)
  const formal = await session()
  assert.notEqual(formal.user.id, guest.data.guest.id)
  assert.equal(formal.user.stamps, 0)
  await logout()
  await config()
  assert.equal((await send('/demo/guest', 'POST', {}, { email: idp.email })).status, 409)
  assert.equal(db.prepare('SELECT stamps FROM users WHERE id=?').get(guest.data.guest.id).stamps, 1)
})

test('a different app, callback, denial or late flow never reaches token exchange', async (t) => {
  const { start, idp, db, send } = await fixture(t)
  const wrongApp = await start()
  db.prepare('UPDATE pending_signins SET client_id=?').run('unregistered')
  assert.equal((await send(wrongApp)).data.authenticated, false)
  const wrongRedirect = await start()
  db.prepare('UPDATE pending_signins SET redirect_uri=?').run(origin + '/wrong')
  assert.equal((await send(wrongRedirect)).data.authenticated, false)
  const denied = await start()
  const failure = await send(denied.replace(/code=[^&]+/, 'error=consent_required'))
  assert.equal(failure.status, 200)
  assert.equal(failure.headers['referrer-policy'], 'no-referrer')
  assert.equal(failure.headers['cache-control'], 'no-store')
  assert.equal(failure.data.error, 'SIGN_IN_FAILED')
  assert.equal((await send(denied)).data.authenticated, false)
  assert.equal((await send((await start()) + '&error=refused')).data.authenticated, false)
  assert.equal((await send((await start()).replace('callback?', 'callback/?'))).data.authenticated, false)
  assert.equal(idp.tokenCalls, 0)
})

test('grant type, lifetime, opaque handle and multiple audiences are validated', async (t) => {
  const { signIn, idp, db } = await fixture(t)
  for (const token of [
    { token_type: 'Basic' },
    { token_type: undefined },
    { expires_in: 0 },
    { expires_in: '300' },
    { expires_in: 301 },
    { joy_session: 'missing' },
    { access_token: '' },
    { id_token: undefined },
  ]) {
    idp.token = token
    assert.equal((await signIn()).data.authenticated, false)
  }
  idp.token = {}
  idp.claims = { aud: [env.JOY_CLIENT_ID, 'other'] }
  assert.equal((await signIn()).data.authenticated, false)
  assert.equal(db.prepare('SELECT count(*) n FROM users').get().n, 0)
  idp.claims.azp = env.JOY_CLIENT_ID
  assert.equal((await signIn()).data.authenticated, true)
})

test('status timeout denies access and never prevents local logout', async (t) => {
  const { signIn, send, logout, session, idp } = await fixture(t)
  await signIn()
  idp.statusTimeout = true
  assert.equal((await send('/auth/joy/session')).status, 503)
  const previous = idp.providerCalls.length
  assert.equal((await logout()).status, 204)
  assert.deepEqual(await session(), { authenticated: false })
  assert.equal(idp.providerCalls.length, previous)
})

test('disabled social permission blocks registration, missing Telegram number does not', async (t) => {
  const { send, signIn, session, idp } = await fixture(t)
  idp.socialFields.pop()
  assert.equal((await send('/login/joy?sdk=1')).status, 503)
  idp.socialFields.push('picture')
  idp.social = { provider: 'telegram', username: 'traveler' }
  assert.equal((await signIn()).data.authenticated, true)
  assert.equal((await session()).user.telegramPhone, null)
})

test(
  'a disconnected switch callback leaves the existing account intact',
  { timeout: 5000 },
  async (t) => {
    const { server, idp, send, db, signIn, startSwitch, session } = await fixture(t)
    await signIn()
    const first = await session()
    selectSecondAccount(idp)
    const url = await startSwitch()
    const started = Promise.withResolvers()
    const release = Promise.withResolvers()
    const closed = Promise.withResolvers()
    idp.onProfile = () => {
      started.resolve()
      return release.promise
    }
    server.once('request', (_req, res) => res.once('close', closed.resolve))
    const controller = new AbortController()
    const aborted = assert.rejects(send(url, 'GET', {}, undefined, controller.signal), {
      name: 'AbortError',
    })
    await started.promise
    controller.abort()
    await aborted
    await closed.promise
    release.resolve()
    await new Promise((resolve) => setImmediate(resolve))
    assert.deepEqual(await session(), first)
    assert.equal(db.prepare('SELECT count(*) n FROM users').get().n, 1)
  },
)
