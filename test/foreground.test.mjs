import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { setImmediate as settle } from 'node:timers/promises'
import { Script } from 'node:vm'

const app = new Script(readFileSync(new URL('../public/app.js', import.meta.url), 'utf8'))
const html = readFileSync(new URL('../public/index.html', import.meta.url), 'utf8')
const css = readFileSync(new URL('../public/styles.css', import.meta.url), 'utf8')
const tokens = new Map(
  [...css.matchAll(/(--[\w-]+):\s*([^;]+);/g)].map(([, name, value]) => [name, value]),
)
const guest = { authenticated: false }
const local = { authenticated: true, user: { id: 7, stamps: 2 } }
const other = { authenticated: true, user: { id: 9, stamps: 0 } }

// The SDK owns page events. This fixture only delivers its public callbacks and method results.
function createPage(pathname = '/', initial = guest, width = 1440) {
  const fields = new Map()
  function byId(id) {
    if (!fields.has(id)) {
      fields.set(id, {
        hidden: id === 'profile',
        showModal() {
          this.open = true
        },
        close() {
          this.open = false
        },
        get disabled() {
          return this.isDisabled ?? false
        },
        set disabled(value) {
          assert.notEqual(id, 'sign-in')
          this.isDisabled = value
        },
        textContent: '',
        classList: { toggle() {} },
        focus() {},
        setAttribute() {
          assert.notEqual(id, 'sign-in')
        },
        removeAttribute() {},
      })
    }
    return fields.get(id)
  }
  const calls = []
  const clients = []
  const requests = []
  const logoutHeaders = []
  const logoutArgs = []
  const updates = []
  const replies = {
    config: { enabled: true, csrf: 'first', webOrigin: 'https://sdk.example.test' },
    session: guest,
    autoLogin: initial,
    login: local,
    logout: true,
  }
  const api = {
    init(options) {
      clients.push(options)
      let headers = { ...options.csrfHeaders }
      return {
        autoLogin() {
          calls.push('autoLogin')
          if (initial.authenticated) options.onSuccess(initial.user)
          return replies.autoLogin
        },
        login(button) {
          assert.equal(button, byId('sign-in'))
          calls.push('login')
          return replies.login
        },
        preload() {
          calls.push('preload')
        },
        setCsrfHeaders(next) {
          headers = { ...next }
          updates.push(headers)
        },
        logout(...args) {
          calls.push('logout')
          logoutArgs.push(JSON.parse(JSON.stringify(args)))
          if (replies.logout instanceof Error) throw replies.logout
          logoutHeaders.push(headers)
          if (headers['X-CSRF-Token'] !== replies.config.csrf) return false
          if (replies.afterLogout) replies.config = replies.afterLogout
          return replies.logout
        },
      }
    },
  }
  const addEventListener = (event) => assert.fail('Unexpected page listener: ' + event)
  app.runInNewContext({
    location: { pathname },
    AbortSignal,
    window: { JoySSO: api, addEventListener, innerWidth: width },
    getComputedStyle: () => ({ colorScheme: 'light', getPropertyValue: (name) => tokens.get(name) }),
    document: {
      addEventListener,
      getElementById: byId,
      querySelector: () => ({ decode: async () => {} }),
      createElement: () => ({
        getContext: () => ({ drawImage() {} }),
        toDataURL: () => 'data:image/png,',
      }),
      head: { append: (script) => script.onload() },
    },
    fetch: async (url, options) => {
      requests.push({ url, options })
      const json = url === '/example/config' ? replies.config : replies.session
      return { ok: true, json: () => json }
    },
  })
  return { byId, calls, clients, requests, replies, logoutHeaders, updates, logoutArgs }
}

test('home calls autoLogin once and renders subsequent SDK success without scheduling a check', async () => {
  const { byId, calls, clients, requests, replies } = createPage()
  replies.autoLogin = other
  await settle()
  assert.equal(byId('profile').hidden, true)
  await clients[0].onSuccess(local.user)
  await clients[0].onSuccess(other.user)
  assert.equal(byId('user-id').textContent, '#7')
  assert.equal(byId('profile').hidden, false)
  assert.deepEqual(calls, ['autoLogin'])
  assert.deepEqual(
    requests.map((request) => request.url),
    ['/example/config'],
  )
})

test('missing SDK user requires a current, authenticated site session', async () => {
  const { byId, clients, requests, replies } = createPage()
  await settle()
  replies.session = { authenticated: false, user: other.user }
  await clients[0].onSuccess()
  assert.equal(byId('profile').hidden, true)
  replies.session = { authenticated: true }
  await clients[0].onSuccess(null)
  assert.equal(byId('profile').hidden, false)
  assert.equal(byId('user-id').textContent, '—')

  assert.equal(requests.at(-1).url, '/auth/joy/session')
  assert.equal(requests.at(-1).options.credentials, 'same-origin')
})

test('one SDK instance follows both CSRF rotations, including an immediate post-logout cancellation', async () => {
  const { byId, calls, clients, replies, requests, updates, logoutHeaders } = createPage()
  await settle()
  const lateSession = Promise.withResolvers()
  replies.session = lateSession.promise
  const late = clients[0].onSuccess()
  await clients[0].onSuccess(local.user)
  replies.config = { ...replies.config, csrf: 'signed-in' }
  const guestConfig = Promise.withResolvers()
  replies.afterLogout = guestConfig.promise
  byId('leave').onclick()
  await byId('logout-normal').onclick()
  assert.deepEqual(logoutHeaders, [{ 'X-CSRF-Token': 'signed-in' }])
  assert.equal(byId('profile').hidden, true)
  lateSession.resolve(local)
  await late
  assert.equal(byId('profile').hidden, true)
  replies.login = { authenticated: false, error: 'cancelled' }
  const login = byId('sign-in').onclick()
  assert.deepEqual(calls, ['autoLogin', 'logout', 'login'])
  guestConfig.resolve({ enabled: true, csrf: 'after-logout' })
  await login
  assert.deepEqual(updates, [{ 'X-CSRF-Token': 'signed-in' }, { 'X-CSRF-Token': 'after-logout' }])
  assert.equal(requests.at(-1).url, '/auth/joy/cancel')
  assert.equal(requests.at(-1).options.headers['X-CSRF-Token'], 'after-logout')
  assert.deepEqual(calls, ['autoLogin', 'logout', 'login', 'preload'])
  assert.equal(clients.length, 1)
  replies.session = other
  await clients[0].onSuccess(other.user)
  assert.equal(byId('user-id').textContent, '#9')
})

test('a rejected logout keeps the account and the same SDK for retry', async () => {
  const { byId, calls, clients, replies, logoutHeaders, updates, logoutArgs } = createPage()
  await settle()
  await clients[0].onSuccess(local.user)
  replies.session = local
  replies.logout = false
  byId('leave').onclick()
  await byId('logout-normal').onclick()
  assert.equal(byId('user-id').textContent, '#7')
  assert.match(byId('notice').textContent, /Could not confirm sign-out/)
  assert.deepEqual(logoutHeaders, [{ 'X-CSRF-Token': 'first' }])
  assert.deepEqual(updates, [])
  replies.logout = true
  replies.config = { ...replies.config, csrf: 'rotated' }
  replies.afterLogout = { ...replies.config, csrf: 'guest' }
  byId('leave').onclick()
  await byId('logout-normal').onclick()
  await settle()
  assert.deepEqual(logoutHeaders.at(-1), { 'X-CSRF-Token': 'rotated' })
  assert.equal(byId('profile').hidden, true)
  assert.equal(byId('user-id').textContent, '—')
  assert.deepEqual(calls, ['autoLogin', 'logout', 'logout'])
  assert.deepEqual(logoutArgs, [[], []])
  assert.equal(clients.length, 1)
})

test('an early click shares startup and only onSuccess can display an account', async () => {
  const { byId, calls, clients, replies, requests } = createPage()
  const pending = Promise.withResolvers()
  replies.autoLogin = pending.promise
  assert.equal(byId('sign-in').disabled, false)
  await byId('sign-in').onclick()
  await settle()
  assert.equal(byId('profile').hidden, true)
  assert.deepEqual(calls, ['autoLogin'])
  await byId('sign-in').onclick()
  await clients[0].onSuccess(other.user)
  pending.resolve(local)
  await settle()
  assert.equal(clients.length, 1)
  assert.equal(requests.length, 1)
  assert.deepEqual(calls, ['autoLogin', 'login'])
  assert.equal(byId('user-id').textContent, '#9')
})

test('logout after a success notification ignores a late cancellation from the same login', async () => {
  const { byId, clients, replies, calls, requests } = createPage()
  await settle()
  const pending = Promise.withResolvers()
  replies.login = pending.promise
  const login = byId('sign-in').onclick()
  await clients[0].onSuccess(local.user)
  byId('leave').onclick()
  await byId('logout-normal').onclick()
  await settle()
  pending.resolve({ authenticated: false, error: 'cancelled' })
  await login
  assert.deepEqual(calls, ['autoLogin', 'login', 'logout'])
  assert.equal(
    requests.some(({ url }) => url === '/auth/joy/cancel'),
    false,
  )
  assert.equal(byId('profile').hidden, true)
  assert.equal(byId('sign-in-label').textContent, '')
  assert.equal(byId('sign-in').disabled, false)
})

test('non-home pages only use manual login and cancellation uses the site CSRF header', async () => {
  const { byId, clients, calls, requests, replies } = createPage('/index.html')
  await settle()
  assert.equal(clients.length, 1)
  assert.equal(byId('sign-in').disabled, false)
  replies.login = { authenticated: false, error: 'cancelled' }
  await byId('sign-in').onclick()
  assert.equal(clients.length, 1)
  assert.deepEqual(calls, ['login', 'preload'])
  const { url, options } = requests.at(-1)
  assert.equal(url, '/auth/joy/cancel')
  assert.equal(options.method, 'POST')
  assert.equal(options.headers['X-CSRF-Token'], 'first')
  assert.equal(byId('sign-in').disabled, false)
})

test('the live button is present on load and receives no busy flags from Folio', async () => {
  const tag = html.match(/<button\b[^>]*id="sign-in"[^>]*>/)?.[0]
  assert.match(tag, /type="button"/)
  assert.match(tag, /data-sso-login/)
  assert.doesNotMatch(tag, /disabled|data-loading|aria-busy/)
  for (const [width, expected] of [
    [320, 294],
    [390, 359],
    [768, 445],
  ]) {
    const { clients, byId } = createPage('/index.html', guest, width)
    await settle()
    assert.equal(clients[0].loginButton, byId('sign-in'))
    assert.equal(clients[0].theme.width, expected)
    assert.equal(clients[0].theme.fontSize, 14)
    assert.equal(clients[0].theme.borderRadius, 18)
    assert.equal(clients[0].theme.primaryColor, '#133b3b')
    assert.equal(clients[0].theme.backgroundColor, '#fffefa')
    assert.equal(clients[0].theme.textColor, '#162f31')
    assert.equal(clients[0].theme.logo, 'data:image/png,')
    assert.equal(clients[0].redirectUri, undefined)
  }
})

test('slow login uses the actual button synchronously and suppresses duplicate clicks', async () => {
  const { byId, calls, replies, clients } = createPage()
  await settle()
  const pending = Promise.withResolvers()
  replies.login = pending.promise
  const button = byId('sign-in')
  const login = button.onclick()
  assert.deepEqual(calls, ['autoLogin', 'login'])
  await button.onclick()
  assert.deepEqual(calls, ['autoLogin', 'login'])
  pending.resolve({ authenticated: false, error: 'cancelled' })
  await login
  assert.equal(byId('notice').textContent, '')
  replies.login = local
  await button.onclick()
  assert.deepEqual(calls, ['autoLogin', 'login', 'preload', 'login'])
  assert.equal(clients[0].loginButton, button)
  assert.equal(clients.length, 1)
})

test('an SDK event after logout requires a new confirmed session, never stale profile data', async () => {
  const { clients, byId, replies } = createPage('/', local)
  await settle()
  byId('leave').onclick()
  await byId('logout-normal').onclick()
  await clients[0].onSuccess(local.user)
  assert.equal(byId('profile').hidden, true)
  replies.session = { authenticated: true, user: { id: 12, stamps: 0 } }
  await clients[0].onSuccess(local.user)
  assert.equal(byId('user-id').textContent, '#12')
})

test('both sign-out options are available by default and cancellation sends no request', async () => {
  assert.match(html, /<button[^>]*type="button"[^>]*data-sso-complete-logout>/)
  const { byId, requests, logoutArgs } = createPage('/', local)
  await settle()
  byId('leave').onclick()
  assert.equal(byId('logout-dialog').open, true)
  for (const id of ['logout-normal', 'logout-complete']) {
    assert.equal(byId(id).hidden, false)
    assert.equal(typeof byId(id).onclick, 'function')
  }
  byId('logout-cancel').onclick()
  assert.equal(byId('logout-dialog').open, false)
  assert.deepEqual(
    requests.map((item) => item.url),
    ['/example/config'],
  )
  assert.deepEqual(logoutArgs, [])
})

test('a cached SDK performing ordinary sign-out cannot confirm account selection', async () => {
  const { byId, requests, logoutArgs } = createPage('/', local)
  await settle()
  await byId('logout-complete').onclick()
  assert.match(byId('notice').textContent, /confirm sign-out/)
  assert.equal(byId('profile').hidden, true)
  assert.equal(requests.filter(({ url }) => url === '/auth/joy/session').length, 1)
  assert.deepEqual(logoutArgs, [[{ mode: 'complete' }]])
})

test('complete sign-out refreshes CSRF, sends one explicit mode and clears all profile fields', async () => {
  const user = { ...local.user, nickname: 'Traveler', email: 'a@example.test', telegramPhone: '123456' }
  const { byId, calls, replies, logoutArgs, logoutHeaders } = createPage('/', {
    authenticated: true,
    user,
  })
  replies.session = { authenticated: false, selectAccount: true }
  await settle()
  replies.config.csrf = 'rotated'
  byId('leave').onclick()
  const first = byId('logout-complete').onclick()
  await byId('logout-normal').onclick()
  await first
  assert.deepEqual(calls, ['autoLogin', 'logout'])
  assert.deepEqual(logoutHeaders, [{ 'X-CSRF-Token': 'rotated' }])
  assert.deepEqual(logoutArgs, [[{ mode: 'complete' }]])
  assert.equal(byId('notice').textContent, '')
  assert.equal(byId('profile').hidden, true)
  for (const id of ['nickname', 'email', 'telegram-phone']) assert.equal(byId(id).textContent, '')
  for (const id of ['user-id', 'stamps']) assert.equal(byId(id).textContent, '—')
})

test('unconfirmed complete logout always reconciles the session without retry or downgrade', async () => {
  for (const result of [false, undefined, 'true', new Error('timeout')]) {
    const { replies, byId, logoutArgs, requests } = createPage('/', local)
    await settle()
    replies.logout = result
    replies.session = result === false ? local : { ...guest, selectAccount: true }
    byId('leave').onclick()
    await byId('logout-complete').onclick()
    assert.equal(byId('profile').hidden, !replies.session.authenticated)
    assert.match(byId('notice').textContent, /confirm sign-out/)
    assert.equal(requests.filter(({ url }) => url === '/auth/joy/session').length, 1)
    assert.deepEqual(logoutArgs, [[{ mode: 'complete' }]])
  }
})
