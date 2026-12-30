const byId = (id) => document.getElementById(id)
const loginButton = byId('sign-in')
const leave = byId('leave')
const logoutDialog = byId('logout-dialog')
const logoutButton = byId('logout-normal')
const completeLogoutButton = byId('logout-complete')
const notice = byId('notice')
let loadedScript
let sdk
let isInitializing = false
let isSignedIn = false
let isSigningOut = false
let isManual = false
let shouldConfirmReturn = false
let revision = 0
let csrf
let sessionRequest
let csrfRefresh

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
  // Folio's original dialog uses min(92vw, 445px). The SDK expects integer pixels.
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
  if (loadedScript) return loadedScript
  loadedScript = new Promise((resolve, reject) => {
    const tag = document.createElement('script')
    tag.fetchPriority = 'high'
    tag.src = webOrigin + '/sdk/joy-sso.js'
    tag.onload = () => resolve(window.JoySSO)
    tag.onerror = () => {
      tag.remove()
      loadedScript = undefined
      reject(new Error('Script unavailable'))
    }
    document.head.append(tag)
  })
  return loadedScript
}

function present(authenticated, user) {
  shouldConfirmReturn = !authenticated
  isSignedIn = authenticated
  byId('welcome').hidden = authenticated
  byId('profile').hidden = !authenticated
  for (const [id, value] of [
    ['nickname', user?.nickname],
    ['email', user?.email],
    ['telegram-phone', user?.telegramPhone],
  ]) {
    const field = byId(id)
    field.textContent = authenticated ? value || 'Not provided' : ''
    field.classList.toggle('missing', !value)
  }
  byId('user-id').textContent = user?.id == null ? '—' : '#' + user.id
  byId('stamps').textContent = user?.stamps == null ? '—' : String(user.stamps)
  notice.textContent = ''
}

async function handleSuccess(user) {
  if (isSigningOut || isSignedIn) return
  // An SDK notification can race a cancellation or an explicit logout in this tab.
  if (shouldConfirmReturn || !user) {
    const current = revision
    const request = (sessionRequest ??= getJson('/auth/joy/session').catch(() => null))
    const session = await request
    if (sessionRequest === request) sessionRequest = undefined
    if (current !== revision || isSigningOut || isSignedIn || session?.authenticated !== true) return
    user = session.user
  }
  present(true, user)
}

function readCsrf(config) {
  if (typeof config.csrf !== 'string' || !config.csrf.trim()) throw Error('Missing CSRF')
  const headers = { 'X-CSRF-Token': config.csrf }
  if (sdk && config.csrf !== csrf) sdk.setCsrfHeaders(headers)
  csrf = config.csrf
  return headers
}

// Joy has no public SDK version property. An older script may accept the same
// arguments but silently perform ordinary logout. Check the loaded build.
async function supportsCompleteLogout(api, expectedHash) {
  if (!expectedHash) return false
  const source = Function.prototype.toString.call(api.init)
  const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(source))
  return (
    Array.from(new Uint8Array(hash), (byte) => byte.toString(16).padStart(2, '0')).join('') ===
    expectedHash
  )
}

async function initialize() {
  const config = await getJson('/example/config')
  if (!config.enabled) throw Error('Login unavailable')
  const { clientId, issuer, webOrigin } = config
  const [api, mark] = await Promise.all([loadScript(webOrigin), logo])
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
    csrfHeaders: readCsrf(config),
    requestTimeoutMs: 15000,
    loginTimeoutMs: 300000,
    onSuccess: handleSuccess,
    onClose() {
      if (!isSignedIn) loginButton.focus({ preventScroll: true })
    },
    onError(error) {
      if (
        isManual &&
        !isSignedIn &&
        !['cancelled', 'login_required', 'consent_required'].includes(error.code)
      )
        showFailure(error)
    },
  })
  const isVerified = await supportsCompleteLogout(api, config.sso3SdkHash).catch(() => false)
  completeLogoutButton.hidden = !isVerified
  if (isVerified) completeLogoutButton.onclick = () => signOut('complete')
  notice.textContent = ''
}

async function startHome() {
  if (sdk || isInitializing) return
  isInitializing = true
  try {
    await initialize()
    // The SDK owns foreground checks and notifies onSuccess on both initial and later returns.
    if (location.pathname === '/') await sdk.autoLogin()
  } catch (error) {
    if (!sdk) showFailure(error)
  } finally {
    isInitializing = false
  }
}

loginButton.onclick = async () => {
  if (isSignedIn || isSigningOut || isManual) return
  if (!sdk) {
    if (isInitializing) notice.textContent = 'Sign-in is starting. Please try again shortly.'
    else void startHome()
    return
  }
  const current = ++revision
  isManual = true
  notice.textContent = ''
  try {
    // Keep the user gesture. Only the SDK owns the button's busy state, including on return.
    const result = await sdk.login(loginButton)
    if (current !== revision || isSignedIn) return
    if (result.authenticated !== true) {
      if (['cancelled', 'timeout'].includes(result.error)) {
        shouldConfirmReturn = true
        if (result.error === 'cancelled') void sdk.preload()
        await csrfRefresh
        if (current !== revision || isSignedIn || !csrf) return
        await fetch('/auth/joy/cancel', {
          method: 'POST',
          credentials: 'same-origin',
          redirect: 'error',
          headers: { 'X-CSRF-Token': csrf },
          signal: AbortSignal.timeout(3000),
        }).catch(() => undefined)
      }
      if (!['cancelled', 'login_required', 'consent_required'].includes(result.error)) showFailure(result)
    }
  } catch (error) {
    if (current !== revision || isSignedIn) return
    showFailure(error)
  } finally {
    if (current === revision) isManual = false
  }
}

leave.onclick = () => {
  if (isSignedIn && !isSigningOut && !logoutDialog.open) logoutDialog.showModal()
}
byId('logout-cancel').onclick = () => logoutDialog.close()
logoutButton.onclick = () => signOut('normal')

async function signOut(mode) {
  if (!isSignedIn || isSigningOut) return
  logoutDialog.close()
  isSigningOut = true
  isManual = false
  ++revision
  sessionRequest = undefined
  leave.disabled = true
  notice.textContent = ''
  try {
    // Authentication and other tabs may have rotated both the session and CSRF.
    const config = await getJson('/example/config')
    if (mode === 'complete' && !(await supportsCompleteLogout(window.JoySSO, config.sso3SdkHash))) {
      completeLogoutButton.hidden = true
      throw new Error('Unverified SDK')
    }
    readCsrf(config)
    const ok = mode === 'complete' ? await sdk.logout({ mode: 'complete' }) : await sdk.logout()
    if (ok !== true) throw new Error('Unconfirmed sign-out')
    present(false)
  } catch {
    // The server may have rotated the session even if the confirmation was lost.
    const session = await getJson('/auth/joy/session').catch(() => null)
    if (session?.authenticated === true) present(true, session.user)
    else if (session?.authenticated === false) present(false)
    notice.textContent = 'Could not confirm sign-out. Please try again.'
  } finally {
    // A later manual cancellation must use the post-logout CSRF value, too.
    if (!isSignedIn) {
      csrf = undefined
      csrfRefresh = getJson('/example/config')
        .then(readCsrf)
        .catch(() => undefined)
    }
    leave.disabled = false
    isSigningOut = false
    const target = isSignedIn ? leave : loginButton
    target.focus({ preventScroll: true })
  }
}

if (location.pathname === '/' || location.pathname === '/index.html') void startHome()
