import { Settings } from './config/settings.js'
import { JoyClient } from './modules/joy/joy-client.js'
import { LoginError } from './common/diagnostics.js'
import { findSdkFingerprint } from './modules/joy/sdk-check.js'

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
  const script = await sdk.text()
  if (!['JoySSO', 'autoLogin', 'setCsrfHeaders', 'loginButton'].every((key) => script.includes(key))) {
    console.error('The configured SDK must support loginButton and CSRF rotation.')
    process.exitCode = 1
  } else {
    console.log(
      'SDK available with login button support. Complete a browser sign-in to verify the callback.',
    )
    const fingerprint = findSdkFingerprint(script)
    if (fingerprint) console.log('SDK initialization function SHA-256', fingerprint)
    if (!config.sso3SdkHash) {
      console.log('Ordinary sign-out enabled. Verify SSO3 support before enabling account selection.')
    } else if (fingerprint !== config.sso3SdkHash) {
      console.error('The configured SDK fingerprint could not be confirmed. Check the SDK version.')
      process.exitCode = 1
    } else {
      console.log('SDK fingerprint matched. Verify account selection with a test account.')
    }
  }
} catch (error) {
  if (error instanceof LoginError) console.error('Check failed', error.reason, error.reference ?? '')
  else
    console.error(
      'Check .env, issuer connectivity and SDK availability.',
      error instanceof Error ? error.name : '',
    )
  process.exitCode = 1
}
