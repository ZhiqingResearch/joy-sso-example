import { isIPv4 } from 'node:net'
import { resolve } from 'node:path'

function isPrivateIPv4(host: string) {
  if (!isIPv4(host)) return false
  const [first, second = 0] = host.split('.').map(Number)
  return (
    first === 10 || (first === 172 && second >= 16 && second <= 31) || (first === 192 && second === 168)
  )
}

function originOf(env: NodeJS.ProcessEnv, name: string) {
  const raw = env[name] ?? ''
  if (name === 'APP_ORIGIN' && /^https?:\/\/localhost(:\d+)?$/.test(raw)) {
    // Keep explicit localhost ports in registered values, even for 80 and 443.
    if (URL.canParse(raw)) return raw
  }
  if (URL.canParse(raw)) {
    const url = new URL(raw)
    if (url.origin === raw) {
      if (url.protocol === 'https:') return raw
      if (name === 'APP_ORIGIN' && url.protocol === 'http:' && url.port && isPrivateIPv4(url.hostname))
        return raw
    }
  }
  throw Error('Invalid origin for ' + name)
}

export class Settings {
  readonly port: number
  readonly origin: string
  readonly lanAddress?: string
  readonly database: string
  readonly joy: { clientId: string; issuer: string; webOrigin: string }
  readonly callback: string
  readonly secret: string

  constructor(env: NodeJS.ProcessEnv) {
    if (env.NODE_ENV === 'production' || (env.APP_MODE && env.APP_MODE !== 'demo'))
      throw Error('Folio is a demonstration application. Use a non-production environment.')
    this.port = Number(env.PORT ?? 3030)
    if (!Number.isInteger(this.port) || this.port < 1 || this.port > 65535) throw Error('Invalid PORT')
    this.database = resolve('data', 'demo.sqlite')
    this.origin = originOf(env, 'APP_ORIGIN')
    const site = new URL(this.origin)
    if (site.protocol === 'http:' && site.hostname !== 'localhost') {
      if (site.port !== String(this.port)) throw Error('APP_ORIGIN must match PORT for LAN access')
      this.lanAddress = site.hostname
    }
    this.joy = {
      clientId: env.JOY_CLIENT_ID ?? '',
      issuer: originOf(env, 'JOY_ISSUER'),
      webOrigin: originOf(env, 'JOY_WEB_ORIGIN'),
    }
    if (!/^[\w-]{1,64}$/.test(this.joy.clientId)) throw Error('Invalid JOY_CLIENT_ID')
    if (env.JOY_SCOPE !== 'openid') throw Error('JOY_SCOPE must be openid')
    this.callback = env.JOY_REDIRECT_URI ?? ''
    if (this.callback !== this.origin + '/auth/joy/callback') throw Error('Check JOY_REDIRECT_URI')
    this.secret = env.JOY_CLIENT_SECRET ?? ''
    if (this.secret !== this.secret.trim()) throw Error('Check JOY_CLIENT_SECRET')
  }
}
