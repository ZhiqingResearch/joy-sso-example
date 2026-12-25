import { createApp } from './app.js'
import { Settings } from './config/settings.js'

const settings = new Settings(process.env)
const app = await createApp(settings)
app.enableShutdownHooks()
await app.listen(settings.port, process.env.CONTAINER === '1' ? '0.0.0.0' : '127.0.0.1')
console.log('Folio · email guest · ' + settings.origin)
