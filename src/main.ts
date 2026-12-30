import { createApp } from './app.js'
import { JoyClient } from './modules/joy/joy-client.js'
import { reportFailure } from './common/diagnostics.js'
import { Settings } from './config/settings.js'

const settings = new Settings(process.env)
const app = await createApp(settings)
app.enableShutdownHooks()
const host = settings.lanAddress ?? (process.env.CONTAINER === '1' ? '0.0.0.0' : '127.0.0.1')
await app.listen(settings.port, host)
console.log('Folio · ' + settings.origin)
// Start the registration check early. A failed check is retried on the next sign-in.
if (settings.secret) void app.get(JoyClient).verifySetup().catch(reportFailure)
else console.warn('Sign-in disabled. Set JOY_CLIENT_SECRET and restart the application.')
