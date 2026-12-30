const byId = (id) => document.getElementById(id)
const notice = byId('notice')
const guestEmail = byId('guest-email')
let isBusy = false
let config

function show(section) {
  for (const id of ['guest', 'profile']) byId(id).hidden = section !== id
  notice.textContent = ''
}

function display(user) {
  byId('identity').textContent = user.email
  byId('user-id').textContent = '#' + user.id
  byId('stamps').textContent = user.stamps
  show('profile')
}

async function request(path, data) {
  const response = await fetch(path, {
    credentials: 'same-origin',
    cache: 'no-store',
    redirect: 'error',
    ...(data || path === '/logout'
      ? {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': config.csrf },
          body: JSON.stringify(data),
        }
      : {}),
  })
  if (response.status === 204) return true
  const result = await response.json()
  if (!response.ok || result.error) {
    const error = new Error('Request failed')
    error.requestId = result.requestId
    throw error
  }
  return result
}

async function run(action) {
  if (isBusy) return
  isBusy = true
  const buttons = [...document.querySelectorAll('article button')]
  buttons.forEach((button) => (button.disabled = true))
  notice.textContent = ''
  try {
    await action()
  } catch (error) {
    notice.textContent =
      'Could not complete sign-in. Please try again.' +
      (error.requestId ? ' Reference: ' + error.requestId : '')
  } finally {
    isBusy = false
    buttons.forEach((button) => (button.disabled = false))
  }
}

byId('guest-form').onsubmit = (event) => {
  event.preventDefault()
  run(async () => {
    const result = await request('/demo/guest', { email: guestEmail.value })
    config = await request('/example/config')
    display(result.guest)
  })
}
byId('leave').onclick = () =>
  run(async () => {
    await request('/logout')
    config = await request('/example/config')
    guestEmail.value = ''
    show('guest')
  })
run(async () => {
  config = await request('/example/config')
  if (config.guest) display(config.guest)
  else show('guest')
})
