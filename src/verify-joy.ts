import { Settings } from './config/settings.js'
import { JoyClient } from './modules/joy/joy-client.js'
import { LoginError } from './common/diagnostics.js'

try {
  const config = new Settings(process.env)
  if (!config.secret) console.error('Set JOY_CLIENT_SECRET in .env and restart Folio.')
  const reference = await new JoyClient(config).verifySetup()
  console.log('Joy registration and email policy verified.', reference ?? '')
  const sdk = await fetch(config.joy.webOrigin + '/sdk/joy-sso.js', {
    signal: AbortSignal.timeout(5000),
    redirect: 'error',
  })
  await sdk.body?.cancel()
  if (!sdk.ok || !sdk.headers.get('content-type')?.includes('javascript')) throw Error()
  console.log('SDK available. Complete a browser sign-in to verify the callback.')
} catch (error) {
  if (error instanceof LoginError) console.error('Check failed', error.reason, error.reference ?? '')
  else console.error('Check .env, issuer connectivity and SDK URL.')
  process.exitCode = 1
}
