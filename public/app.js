const byId = (id) => document.getElementById(id)
const loginButton = byId('sign-in')
const leave = byId('leave')
const switchButton = byId('switch-account')
const notice = byId('notice')
let sdk
let isSignedIn = false
let isSwitching = false
let isSigningOut = false
let isDestroyed = false
let revision = 0

// The remote login frame cannot fetch images from a loopback address.
async function getLogo() {
  const mark = document.querySelector('.wordmark img')
  await mark.decode()
  const canvas = document.createElement('canvas')
  canvas.width = canvas.height = 96
  canvas.getContext('2d').drawImage(mark, 0, 0, 96, 96)
  return canvas.toDataURL('image/png')
}

const logo = getLogo().catch(() => undefined)
function getLoginTheme(mark) {
  const styles = getComputedStyle(document.documentElement)
  const value = (name) => styles.getPropertyValue(name).trim()
  const maxWidth = parseInt(value('--dialog-max-width'), 10)
  // Keep the Folio dialog within the viewport and use integer pixels.
  return {
    title: 'Sign in to Folio',
    description: 'Choose how to open your travel journal.',
    logo: mark,
    primaryColor: value('--ink'),
    backgroundColor: value('--paper'),
    textColor: value('--text'),
    width: Math.min(maxWidth, Math.max(240, Math.round(window.innerWidth * 0.92))),
    maxWidth,
    borderRadius: parseInt(value('--dialog-radius'), 10),
    fontSize: parseInt(value('--dialog-font-size'), 10),
    darkMode: styles.colorScheme === 'dark',
  }
}

function showFailure(problem) {
  const message = 'Sign-in is unavailable. Please try again.'
  const reference = problem?.requestId
  notice.textContent =
    message +
    (typeof reference === 'string' && /^[\w-]{8,96}$/.test(reference) ? ' Reference ' + reference : '')
}

async function getJson(url) {
  const response = await fetch(url, {
    cache: 'no-store',
    redirect: 'error',
    credentials: 'same-origin',
    signal: AbortSignal.timeout(15000),
  })
  const data = await response.json()
  if (!response.ok || data.error) throw data
  return data
}

function loadScript(webOrigin) {
  return new Promise((resolve, reject) => {
    const tag = document.createElement('script')
    tag.fetchPriority = 'high'
    tag.src = webOrigin + '/sdk/joy-sso.js'
    tag.onload = () => resolve(window.JoySSO)
    tag.onerror = () => reject(new Error('Script unavailable'))
    document.head.append(tag)
  })
}

function clearAccountData() {
  for (const id of ['nickname', 'email', 'telegram-phone']) byId(id).textContent = ''
  for (const id of ['user-id', 'stamps']) byId(id).textContent = '—'
}

function renderActions() {
  loginButton.hidden = isSignedIn
  switchButton.hidden = leave.hidden = byId('hint').hidden = !isSignedIn
  switchButton.inert = isSigningOut
  leave.inert = isSwitching || isSigningOut
}

function applySession(session) {
  if (isDestroyed) return
  revision++
  isSignedIn = session?.authenticated === true
  renderActions()
  clearAccountData()
  byId('welcome').hidden = isSignedIn
  byId('profile').hidden = !isSignedIn
  if (!isSignedIn) return
  const user = session.user
  for (const [id, value] of [
    ['nickname', user?.nickname],
    ['email', user?.email],
    ['telegram-phone', user?.telegramPhone],
  ]) {
    const field = byId(id)
    field.textContent = value || 'Not provided'
    field.classList.toggle('missing', !value)
  }
  byId('user-id').textContent = user?.id == null ? '—' : '#' + user.id
  byId('stamps').textContent = user?.stamps == null ? '—' : String(user.stamps)
}

function csrfHeaders(config) {
  if (typeof config.csrf !== 'string' || !config.csrf.trim()) throw Error('Missing CSRF')
  return { 'X-CSRF-Token': config.csrf }
}

async function initialize(initialSession = null) {
  applySession(initialSession)
  const config = await getJson('/example/config')
  if (isDestroyed) return
  if (!config.enabled) throw Error('Login unavailable')
  const { clientId, issuer, webOrigin } = config
  const [api, mark] = await Promise.all([loadScript(webOrigin), logo])
  if (isDestroyed) return
  sdk = api.init({
    clientId,
    issuer,
    webOrigin,
    loginButton,
    theme: getLoginTheme(mark),
    loginMode: 'modal',
    loginUrl: '/login/joy',
    sessionUrl: '/auth/joy/session',
    logoutUrl: '/logout',
    csrfHeaders: csrfHeaders(config),
    requestTimeoutMs: 15000,
    loginTimeoutMs: 300000,
    onSuccess(user) {
      if (isDestroyed) return
      notice.textContent = ''
      applySession({ authenticated: true, user })
    },
    onSignedOut() {
      applySession({ authenticated: false })
    },
    onError(error) {
      if (
        !isDestroyed &&
        !isSigningOut &&
        !['cancelled', 'login_required', 'consent_required'].includes(error.code)
      )
        showFailure(error)
    },
  })
  // The SDK owns the login trigger, including clicks during the initial silent check.
  loginButton.onclick = () => {
    if (!isDestroyed && !isSignedIn && !isSigningOut && !isSwitching) return sdk.login(loginButton)
  }
  switchButton.onclick = switchAccount
  leave.onclick = signOut
  await sdk.autoLogin()
}

async function refreshSession(startedAt) {
  const session = await getJson('/auth/joy/session').catch(() => null)
  if (revision === startedAt && typeof session?.authenticated === 'boolean') applySession(session)
}

async function switchAccount() {
  if (isDestroyed || !isSignedIn || isSwitching || isSigningOut) return
  const startedAt = revision
  isSwitching = true
  renderActions()
  notice.textContent = ''
  try {
    const result = await sdk.switchAccount(switchButton)
    // A cancelled or failed switch can outlive the original site session.
    if (revision === startedAt && result?.authenticated !== true) await refreshSession(startedAt)
  } catch (error) {
    if (revision === startedAt) {
      showFailure(error)
      await refreshSession(startedAt)
    }
  } finally {
    isSwitching = false
    if (!isDestroyed) renderActions()
  }
}

async function signOut() {
  if (isDestroyed || !isSignedIn || isSwitching || isSigningOut) return
  const startedAt = revision
  isSigningOut = true
  renderActions()
  notice.textContent = ''
  try {
    const config = await getJson('/example/config')
    if (revision !== startedAt) return
    sdk.setCsrfHeaders(csrfHeaders(config))
    const ok = await sdk.logout()
    if (revision !== startedAt) return
    if (ok !== true) throw new Error('Unconfirmed sign-out')
    applySession({ authenticated: false })
    loginButton.focus({ preventScroll: true })
  } catch {
    if (revision === startedAt) {
      notice.textContent = 'Could not confirm sign-out. Please try again.'
      await refreshSession(startedAt)
    }
  } finally {
    isSigningOut = false
    if (!isDestroyed) renderActions()
  }
}

window.addEventListener('pagehide', (event) => {
  // A page in the back-forward cache is suspended and still owns its SDK instance.
  if (event.persisted) return
  isDestroyed = true
  revision++
  sdk?.destroy()
})

if (location.pathname === '/' || location.pathname === '/index.html') {
  initialize().catch((error) => {
    if (!isDestroyed) showFailure(error)
  })
}
