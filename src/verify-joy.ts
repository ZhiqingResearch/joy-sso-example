import { Settings } from './config/settings.js'
import { JoyClient } from './modules/joy/joy-client.js'
import { LoginError } from './common/diagnostics.js'

try {
  const config = new Settings(process.env)
  if (!config.secret) console.error('Set JOY_CLIENT_SECRET in .env and restart Folio.')
  const reference = await new JoyClient(config).verifySetup()
  console.log('Joy registration, callback, profile and social fields verified.', reference ?? '')
  const sdk = await fetch(config.joy.webOrigin + '/sdk/joy-sso.js', {
    signal: AbortSignal.timeout(15000),
    redirect: 'error',
  })
  if (!sdk.ok || !sdk.headers.get('content-type')?.includes('javascript')) throw Error()
  if (!(await sdk.text()).trim()) throw Error()
  console.log('SDK available. Verify sign-in, switching accounts and sign-out in the browser.')
} catch (error) {
  if (error instanceof LoginError) console.error('Check failed', error.reason, error.reference ?? '')
  else
    console.error(
      'Check .env, issuer connectivity and SDK availability.',
      error instanceof Error ? error.name : '',
    )
  process.exitCode = 1
}
