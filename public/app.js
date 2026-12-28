const byId = (id) => document.getElementById(id)
const signIn = byId('sign-in')
const leave = byId('leave')
const notice = byId('notice')
const hint = byId('hint')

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
const theme = {
  title: 'Sign in to Folio',
  description: 'Choose how to open your travel journal.',
  primaryColor: '#133b3b',
  backgroundColor: '#fffefa',
  textColor: '#162f31',
  width: 424,
  maxWidth: 480,
  borderRadius: 24,
  fontSize: 15,
  darkMode: false,
}

let sdk
let loadedScript
let currentCsrf
let revision = 0
let isManual = false
let isSignedIn = false
let preparing

function present(user) {
  isSignedIn = Boolean(user)
  byId('welcome').hidden = isSignedIn
  byId('profile').hidden = !isSignedIn
  for (const [id, value] of [
    ['nickname', user?.nickname],
    ['email', user?.email],
    ['phone-number', user?.phoneNumber],
  ]) {
    const field = byId(id)
    field.textContent = user ? value || 'Not provided by Joy' : ''
    field.classList.toggle('missing', !value)
  }
  byId('user-id').textContent = user ? '#' + user.id : ''
  byId('stamps').textContent = user ? String(user.stamps) : ''
  notice.textContent = ''
}

function showFailure(problem) {
  const message = isSignedIn
    ? 'Could not sign out. Try again.'
    : 'Sign-in is unavailable. Please try again.'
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

function prepareSdk() {
  // A fast click during page load must share the same browser cookie and SDK.
  preparing ??= initialize().finally(() => {
    preparing = undefined
  })
  return preparing
}

async function initialize() {
  const { enabled, csrf, clientId, issuer, webOrigin } = await getJson('/example/config')
  if (!enabled) {
    hint.textContent = 'Sign-in is unavailable. Select Sign in to retry.'
    return false
  }
  const [api, mark] = await Promise.all([loadScript(webOrigin), logo])
  // The SDK copies the CSRF headers at init. Replace the instance only after rotation.
  if (sdk && csrf === currentCsrf) return true
  sdk?.destroy()
  sdk = api.init({
    clientId,
    issuer,
    webOrigin,
    theme: { ...theme, logo: mark },
    loginMode: 'modal',
    loginUrl: '/login/joy',
    sessionUrl: '/auth/joy/session',
    logoutUrl: '/logout',
    csrfHeaders: { 'X-CSRF-Token': csrf },
    requestTimeoutMs: 15000,
    loginTimeoutMs: 300000,
    onClose() {
      if (!isSignedIn) signIn.focus({ preventScroll: true })
    },
    onError(error) {
      if (isManual && error.code !== 'cancelled') showFailure(error)
    },
  })
  currentCsrf = csrf
  hint.textContent = 'Sign in securely without leaving this page.'
  return true
}

async function cancelSignIn() {
  // Invalidate the pending grant on the server without signing out another tab.
  await fetch('/auth/joy/cancel', {
    method: 'POST',
    headers: { 'X-CSRF-Token': currentCsrf },
    credentials: 'same-origin',
    redirect: 'error',
    signal: AbortSignal.timeout(3000),
  }).catch(() => undefined)
}

async function enter(isAutomatic) {
  const run = ++revision
  isManual = !isAutomatic
  signIn.disabled = isManual
  if (isManual) {
    signIn.setAttribute('aria-busy', 'true')
    byId('sign-in-label').textContent = 'Opening sign-in…'
  }
  notice.textContent = ''
  try {
    if (!sdk && !(await prepareSdk())) return
    if (run !== revision) return
    const result = isAutomatic ? await sdk.autoLogin() : await sdk.login()
    if (run !== revision) return
    if (result.authenticated === true) {
      const user = result.user ?? (await getJson('/auth/joy/session')).user
      if (!user || run !== revision) return
      present(user)
      if (!isAutomatic) leave.focus({ preventScroll: true })
    } else if (!isAutomatic && ['cancelled', 'timeout'].includes(result.error)) {
      // A closed dialog consumes the SDK's initial preload. Only warm resources, never authorize.
      if (result.error === 'cancelled') void sdk.preload()
      await cancelSignIn()
      if (result.error === 'timeout') showFailure(result)
      else notice.textContent = ''
    } else if (!isAutomatic) {
      showFailure(result)
    }
  } catch (error) {
    if (run === revision) {
      if (!sdk) hint.textContent = 'Select Sign in to retry.'
      if (!isAutomatic || !sdk) showFailure(error)
    }
  } finally {
    if (run === revision) {
      isManual = false
      signIn.disabled = false
      signIn.removeAttribute('aria-busy')
      byId('sign-in-label').textContent = 'Sign in'
      if (!isAutomatic && !isSignedIn) signIn.focus({ preventScroll: true })
    }
  }
}

signIn.onclick = () => enter(false)
leave.onclick = async () => {
  ++revision
  leave.disabled = true
  notice.textContent = ''
  try {
    // Also covers a session rotated in a second tab.
    if (!(await prepareSdk()) || (await sdk.logout()) !== true) return showFailure()
    present(null)
    sdk.destroy()
    sdk = undefined
    signIn.disabled = false
    signIn.focus({ preventScroll: true })
    // Prepare the new CSRF-bound instance without attempting silent sign-in after logout.
    void prepareSdk().catch(() => undefined)
  } catch (error) {
    showFailure(error)
  } finally {
    leave.disabled = false
  }
}

if (location.pathname === '/') void enter(true)
else hint.textContent = ''
