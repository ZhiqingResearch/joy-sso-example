import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { setImmediate as settle } from 'node:timers/promises'
import { Script } from 'node:vm'

const app = new Script(readFileSync(new URL('../public/app.js', import.meta.url), 'utf8'))
const guest = { authenticated: false }
const local = { authenticated: true, user: { id: 7, stamps: 2 } }
const other = { authenticated: true, user: { id: 9, stamps: 0 } }

// Run the actual page with a controlled SDK and clock. No live cookie, network or browser is used.
function createPage({ pathname = '/', hidden = false } = {}) {
  const fields = new Map()
  function byId(id) {
    if (!fields.has(id)) {
      fields.set(id, {
        hidden: id === 'profile',
        textContent: '',
        classList: { toggle() {} },
        focus() {},
        setAttribute() {},
        removeAttribute() {},
      })
    }
    return fields.get(id)
  }
  const timers = new Set()
  const calls = []
  const clients = []
  const requests = []
  const replies = {
    config: { enabled: true, csrf: 'first', webOrigin: 'https://sdk.example.test' },
    session: guest,
    autoLogin: guest,
    login: local,
    logout: true,
  }
  const window = new EventTarget()
  window.JoySSO = {
    init(options) {
      clients.push(options)
      return Object.fromEntries(
        ['autoLogin', 'login', 'logout', 'destroy', 'preload'].map((method) => [
          method,
          () => {
            calls.push(method)
            return replies[method]
          },
        ]),
      )
    },
  }
  const document = Object.assign(new EventTarget(), {
    hidden,
    getElementById: byId,
    querySelector: () => ({ decode: async () => {} }),
    createElement: () => ({ getContext: () => ({ drawImage() {} }), toDataURL: () => 'data:image/png,' }),
    head: { append: (script) => script.onload() },
  })
  app.runInNewContext({
    document,
    window,
    location: { pathname },
    AbortSignal,
    setTimeout: (callback) => {
      timers.add(callback)
      return callback
    },
    clearTimeout: (callback) => timers.delete(callback),
    fetch: async (url) => {
      requests.push(url)
      const json = url === '/example/config' ? replies.config : replies.session
      return { ok: true, json: () => json }
    },
  })

  function emit(type, properties) {
    window.dispatchEvent(Object.assign(new Event(type), properties))
  }
  function setHidden(value) {
    document.hidden = value
    document.dispatchEvent(new Event('visibilitychange'))
  }
  function resume() {
    setHidden(true)
    setHidden(false)
    emit('focus')
    emit('pageshow', { persisted: true })
  }
  async function tick() {
    for (const callback of [...timers]) {
      timers.delete(callback)
      callback()
    }
    await settle()
  }
  return { byId, calls, clients, requests, replies, document, emit, setHidden, resume, tick }
}

test('a foreground burst checks once and displays only the current site account', async () => {
  const { calls, replies, requests, byId, emit, resume, tick } = createPage()
  await settle()
  emit('focus')
  emit('pageshow', { persisted: false })
  await tick()
  assert.deepEqual(calls, ['autoLogin'])
  replies.autoLogin = other
  replies.session = local
  resume()
  emit('focus')
  await tick()
  assert.equal(byId('user-id').textContent, '#7')
  assert.equal(byId('profile').hidden, false)
  resume()
  await tick()
  assert.deepEqual(calls, ['autoLogin', 'autoLogin'])
  assert.deepEqual(requests, ['/example/config', '/example/config', '/auth/joy/session'])
})

test('hidden startup, page cache restore and focus-only return never poll or open a modal', async () => {
  const { calls, replies, byId, setHidden, emit, tick } = createPage({ hidden: true })
  emit('focus')
  await tick()
  assert.deepEqual(calls, [])
  setHidden(false)
  await tick()
  emit('pagehide')
  emit('pageshow', { persisted: true })
  replies.autoLogin = Promise.reject(new Error('offline'))
  await tick()
  emit('focus')
  await tick()
  assert.deepEqual(calls, ['autoLogin', 'autoLogin'])
  assert.equal(byId('notice').textContent, '')
  replies.autoLogin = other
  replies.session = guest
  emit('blur')
  emit('focus')
  await tick()
  assert.deepEqual(calls, ['autoLogin', 'autoLogin', 'autoLogin'])
  assert.equal(byId('profile').hidden, true)
  assert.equal(byId('sign-in').disabled, false)
})

test('a real return during an older silent check queues one fresh check and discards stale results', async () => {
  const { calls, replies, byId, resume, tick } = createPage()
  const pending = Promise.withResolvers()
  replies.autoLogin = pending.promise
  await settle()
  resume()
  resume()
  await tick()
  assert.deepEqual(calls, ['autoLogin'])
  replies.autoLogin = guest
  pending.resolve(other)
  await settle()
  assert.equal(byId('profile').hidden, true)
  await tick()
  await tick()
  assert.deepEqual(calls, ['autoLogin', 'autoLogin'])
  assert.equal(byId('profile').hidden, true)
})

test('window blur during an initial check waits for real focus and ignores iframe focus', async () => {
  const { calls, replies, document, byId, emit, tick } = createPage()
  const pending = Promise.withResolvers()
  replies.autoLogin = pending.promise
  await settle()
  emit('blur')
  pending.resolve(other)
  await settle()
  await tick()
  assert.equal(byId('profile').hidden, true)
  assert.deepEqual(calls, ['autoLogin'])
  replies.autoLogin = guest
  emit('focus')
  await tick()
  document.activeElement = { tagName: 'IFRAME' }
  emit('blur')
  emit('focus')
  await tick()
  assert.deepEqual(calls, ['autoLogin', 'autoLogin'])
})

test('manual login supersedes a running check; its late result cannot undo login or logout', async () => {
  const { calls, replies, clients, byId, resume, tick } = createPage()
  await settle()
  const silent = Promise.withResolvers()
  const manual = Promise.withResolvers()
  replies.autoLogin = silent.promise
  replies.login = manual.promise
  resume()
  await tick()
  const clicked = byId('sign-in').onclick()
  await settle()
  clients[0].onError({ code: 'offline' })
  assert.equal(byId('notice').textContent, '')
  resume()
  await tick()
  assert.deepEqual(calls, ['autoLogin', 'autoLogin', 'destroy', 'login'])
  manual.resolve(local)
  await clicked
  assert.equal(byId('user-id').textContent, '#7')
  const leaving = Promise.withResolvers()
  replies.logout = leaving.promise
  const logout = byId('leave').onclick()
  await settle()
  resume()
  await tick()
  leaving.resolve(true)
  await logout
  silent.resolve(other)
  await settle()
  await tick()
  assert.equal(byId('profile').hidden, true)
  assert.equal(byId('user-id').textContent, '')
  assert.deepEqual(calls.slice(4), ['logout', 'destroy'])
})

test('a click during foreground configuration shares it and uses the rotated CSRF value', async () => {
  const { calls, clients, replies, byId, resume, tick } = createPage()
  await settle()
  const pending = Promise.withResolvers()
  replies.config = pending.promise
  resume()
  await tick()
  const clicked = byId('sign-in').onclick()
  assert.deepEqual(calls, ['autoLogin'])
  pending.resolve({ enabled: true, csrf: 'next' })
  await clicked
  assert.deepEqual(calls, ['autoLogin', 'destroy', 'login'])
  assert.equal(clients[1].csrfHeaders['X-CSRF-Token'], 'next')
  assert.equal(byId('user-id').textContent, '#7')
})

test('a pending return yields to a click, and non-home documents never auto-login', async () => {
  const home = createPage()
  const callback = createPage({ pathname: '/auth/joy/callback' })
  await settle()
  home.resume()
  await home.byId('sign-in').onclick()
  await home.tick()
  assert.deepEqual(home.calls, ['autoLogin', 'login'])
  callback.resume()
  await callback.tick()
  assert.deepEqual(callback.calls, [])
  assert.deepEqual(callback.requests, [])
})
