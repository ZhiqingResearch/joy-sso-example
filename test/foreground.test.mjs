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
        hidden: ['profile', 'leave', 'switch-account', 'hint'].includes(id),
        get disabled() {
          return this.isDisabled ?? false
        },
        set disabled(value) {
          assert(!['sign-in', 'switch-account'].includes(id))
          this.isDisabled = value
        },
        textContent: '',
        classList: { toggle() {} },
        focus() {},
        setAttribute() {
          assert(!['sign-in', 'switch-account'].includes(id))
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
        destroy() {
          calls.push('destroy')
        },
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
        switchAccount(button) {
          assert.equal(button, byId('switch-account'))
          calls.push('switch')
          return replies.switchResult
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
  const events = new Map()
  const addEventListener = (event, listener) => {
    assert.equal(event, 'pagehide')
    events.set(event, listener)
  }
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
  return { byId, calls, clients, requests, replies, logoutHeaders, updates, logoutArgs, events }
}

test('unknown and guest sessions only expose sign-in, even with the SDK ready', async () => {
  assert.match(html, /<button[^>]*id="switch-account"[^>]* hidden>/)
  assert.match(html, /<button[^>]*id="leave"[^>]* hidden>/)
  for (const path of ['/', '/index.html']) {
    const { clients, byId, requests, calls } = createPage(path)
    assert.equal(byId('switch-account').hidden, true)
    await settle()
    assert.equal(clients.length, 1)
    assert.equal(byId('profile').hidden, true)
    assert.equal(byId('sign-in').hidden, false)
    assert.equal(byId('switch-account').hidden, true)
    assert.equal(byId('hint').hidden, true)
    assert.equal(byId('leave').hidden, true)
    await byId('switch-account').onclick()
    await byId('leave').onclick()
    assert.deepEqual(calls, ['autoLogin'])
    assert.deepEqual(
      requests.map((r) => r.url),
      ['/example/config'],
    )
    clients[0].onSuccess()
    assert.equal(byId('switch-account').hidden, false)
    assert.equal(byId('leave').hidden, false)
    assert.equal(byId('sign-in').hidden, true)
    await byId('sign-in').onclick()
    assert.deepEqual(calls, ['autoLogin'])
  }
})

test('one click during an unfinished silent check reaches the SDK immediately', async () => {
  const { byId, calls, replies, clients } = createPage()
  const silent = Promise.withResolvers()
  replies.autoLogin = silent.promise
  await settle()
  const signIn = byId('sign-in').onclick()
  assert.deepEqual(calls, ['autoLogin', 'login'])
  clients[0].onSuccess(local.user)
  silent.resolve(guest)
  await signIn
  await settle()
  assert.equal(byId('user-id').textContent, '#7')
  assert.equal(byId('notice').textContent, '')
})

test('switching keeps A visible, blocks conflicting actions and accepts only SDK session updates', async () => {
  const { byId, clients, replies, calls } = createPage('/', local)
  await settle()
  const pending = Promise.withResolvers()
  replies.switchResult = pending.promise
  const first = byId('switch-account').onclick()
  assert.equal(byId('leave').inert, true)
  assert.equal(byId('user-id').textContent, '#7')
  await byId('switch-account').onclick()
  await byId('leave').onclick()
  assert.deepEqual(calls, ['autoLogin', 'switch'])
  clients[0].onSuccess(other.user)
  pending.resolve(local)
  await first
  assert.equal(byId('user-id').textContent, '#9')
  assert.equal(byId('leave').inert, false)
})

test('a late session response after switch cancellation cannot reverse a cross-tab update', async () => {
  const { byId, clients, replies } = createPage('/', local)
  await settle()
  const check = Promise.withResolvers()
  replies.session = check.promise
  replies.switchResult = { authenticated: false, error: 'cancelled' }
  const pending = byId('switch-account').onclick()
  await settle()
  clients[0].onSignedOut()
  check.resolve(local)
  await pending
  assert.equal(byId('profile').hidden, true)
  assert.equal(byId('notice').textContent, '')
})

test('new session state wins over a pending CSRF read or an old sign-out response', async () => {
  for (const stage of ['config', 'logout', 'failure']) {
    const { clients, byId, replies, logoutArgs } = createPage('/', local)
    await settle()
    const pending = Promise.withResolvers()
    if (stage === 'failure') {
      replies.logout = false
      replies.session = pending.promise
    } else replies[stage] = pending.promise
    const result = byId('leave').onclick()
    await settle()
    assert.equal(byId('switch-account').inert, true)
    await byId('switch-account').onclick()
    clients[0].onSuccess(other.user)
    pending.resolve(stage === 'config' ? { csrf: 'new' } : stage === 'failure' ? guest : true)
    await result
    assert.equal(logoutArgs.length, stage === 'config' ? 0 : 1)
    assert.equal(byId('user-id').textContent, '#9')
    assert.equal(byId('switch-account').inert, false)
    assert.equal(byId('notice').textContent, '')
  }
})

test('page teardown destroys the SDK and invalidates in-flight UI work', async () => {
  const { byId, events, clients, replies, calls } = createPage('/', local)
  await settle()
  const pending = Promise.withResolvers()
  replies.config = pending.promise
  const logout = byId('leave').onclick()
  events.get('pagehide')({ persisted: false })
  pending.resolve({ csrf: 'late' })
  clients[0].onSuccess(other.user)
  clients[0].onSignedOut()
  clients[0].onError({ code: 'request_failed' })
  await logout
  assert.deepEqual(calls, ['autoLogin', 'destroy'])
  assert.equal(byId('user-id').textContent, '#7')
  assert.equal(byId('notice').textContent, '')
})

test('the SDK receives real buttons synchronously and owns waiting, cancellation and the result', async () => {
  assert.match(html, /<button[^>]+type="button"[^>]*data-sso-switch hidden>/)
  assert.doesNotMatch(html, /logout-dialog|data-sso-complete-logout/)
  const { byId, clients, calls, replies, requests, logoutArgs } = createPage()
  await settle()
  const pending = Promise.withResolvers()
  replies.login = pending.promise
  const result = byId('sign-in').onclick()
  assert.equal(result, pending.promise)
  assert.deepEqual(calls, ['autoLogin', 'login'])
  pending.resolve(local)
  clients[0].onSuccess(local.user)
  replies.session = local
  replies.switchResult = { authenticated: false, error: 'cancelled' }
  await byId('switch-account').onclick()
  clients[0].onError({ code: 'cancelled' })
  assert.deepEqual(calls, ['autoLogin', 'login', 'switch'])
  assert.equal(byId('notice').textContent, '')
  assert.equal(byId('user-id').textContent, '#7')
  assert.deepEqual(
    requests.map((r) => r.url),
    ['/example/config', '/auth/joy/session'],
  )
  assert.deepEqual(logoutArgs, [])
})

test('SDK notifications replace the displayed profile across tabs and clear account data on sign-out', async () => {
  const { byId, clients, requests } = createPage('/', local)
  await settle()
  const sdk = clients[0]
  sdk.onSuccess({
    ...local.user,
    nickname: 'Casey',
    email: 'casey@example.test',
    telegramPhone: '+12025550123',
  })
  assert.equal(byId('nickname').textContent, 'Casey')
  sdk.onSuccess(other.user)
  assert.equal(byId('user-id').textContent, '#9')
  assert.equal(byId('stamps').textContent, '0')
  for (const id of ['nickname', 'email', 'telegram-phone'])
    assert.equal(byId(id).textContent, 'Not provided')
  sdk.onSignedOut()
  sdk.onSignedOut()
  assert.equal(byId('profile').hidden, true)
  assert.equal(byId('leave').hidden, true)
  for (const id of ['nickname', 'email', 'telegram-phone']) assert.equal(byId(id).textContent, '')
  for (const id of ['user-id', 'stamps']) assert.equal(byId(id).textContent, '—')
  sdk.onSuccess(null)
  assert.equal(byId('profile').hidden, false)
  assert.equal(byId('user-id').textContent, '—')
  assert.equal(requests.length, 1)
})

test('a failed switch or full-page return retains the signed-in account and shows a safe reference', async () => {
  const { byId, clients } = createPage('/', local)
  await settle()
  clients[0].onError({
    code: 'request_failed',
    message: 'private details',
    requestId: 'demo-reference-123',
  })
  assert.match(byId('notice').textContent, /demo-reference-123/)
  assert.doesNotMatch(byId('notice').textContent, /private/)
  assert.equal(byId('user-id').textContent, '#7')
  clients[0].onError({ requestId: '<private>' })
  assert.doesNotMatch(byId('notice').textContent, /private/)
})

test('a sign-out from another tab during CSRF refresh cancels the local logout', async () => {
  const { byId, clients, replies, logoutArgs, updates } = createPage('/', local)
  await settle()
  const config = Promise.withResolvers()
  replies.config = config.promise
  const result = byId('leave').onclick()
  clients[0].onSignedOut()
  config.resolve({ csrf: 'rotated' })
  await result
  assert.deepEqual(logoutArgs, [])
  assert.deepEqual(updates, [])
  assert.equal(byId('profile').hidden, true)
  assert.equal(byId('sign-in').hidden, false)
})

test('sign out refreshes CSRF, calls logout once without arguments, then clears the site profile', async () => {
  const { byId, clients, replies, logoutArgs, logoutHeaders, updates } = createPage('/', local)
  await settle()
  replies.config.csrf = 'rotated'
  const pending = Promise.withResolvers()
  replies.logout = pending.promise
  const result = byId('leave').onclick()
  await byId('leave').onclick()
  await settle()
  assert.deepEqual(logoutArgs, [[]])
  clients[0].onSignedOut()
  assert.equal(byId('profile').hidden, true)
  pending.resolve(true)
  await result
  assert.deepEqual(logoutArgs, [[]])
  assert.deepEqual(updates, [{ 'X-CSRF-Token': 'rotated' }])
  assert.deepEqual(logoutHeaders, updates)
  assert.equal(byId('profile').hidden, true)
  assert.equal(byId('leave').disabled, false)
})

test('unconfirmed sign-out reconciles the session without a second logout', async () => {
  for (const value of [false, 'true', undefined, new Error('network')]) {
    const { byId, requests, replies, logoutArgs } = createPage('/', local)
    await settle()
    replies.logout = value
    replies.session = value === false ? local : guest
    await byId('leave').onclick()
    assert.equal(byId('profile').hidden, !replies.session.authenticated)
    assert.match(byId('notice').textContent, /Could not confirm/)
    assert.equal(requests.filter((r) => r.url === '/auth/joy/session').length, 1)
    assert.deepEqual(logoutArgs, [[]])
  }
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
