import { isIPv4 } from 'node:net'
import { resolve } from 'node:path'

function isPrivateIPv4(host: string) {
  if (!isIPv4(host)) return false
  const [first, second = 0] = host.split('.').map(Number)
  return (
    first === 10 || (first === 172 && second >= 16 && second <= 31) || (first === 192 && second === 168)
  )
}

function isSiteDomain(host: string) {
  return (
    host.length <= 253 &&
    !host.endsWith('.localhost') &&
    host.split('.').every((label) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label))
  )
}

function originOf(env: NodeJS.ProcessEnv, name: string, isUat = false) {
  const raw = env[name] ?? ''
  const isSite = name === 'APP_ORIGIN'
  if (isSite && /^https?:\/\/localhost(:\d+)?$/.test(raw) && URL.canParse(raw)) {
    // The existing localhost exception is for ordinary browser development only.
    return raw
  }
  if (URL.canParse(raw)) {
    const url = new URL(raw)
    const { hostname, protocol, port } = url
    // Compare before accepting: URL normalizes shorthand IPv4, ports, paths and case.
    if (url.origin === raw && port !== '0') {
      if (!isSite && protocol === 'https:') return raw
      if (isIPv4(hostname)) {
        const [first = 0, second] = hostname.split('.').map(Number)
        if (
          isUat &&
          first > 0 &&
          first < 224 &&
          first !== 127 &&
          !(first === 169 && second === 254) &&
          (protocol === 'https:' || (protocol === 'http:' && port))
        )
          return raw
      } else if (
        isSiteDomain(hostname) &&
        (protocol === 'https:' || (isUat && protocol === 'http:' && hostname.includes('.')))
      ) {
        return raw
      }
    }
  }
  throw Error('Invalid origin for ' + name)
}

export class Settings {
  readonly port: number
  readonly origin: string
  readonly lanAddress?: string
  readonly isUatSite: boolean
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
    this.joy = {
      clientId: env.JOY_CLIENT_ID ?? '',
      issuer: originOf(env, 'JOY_ISSUER'),
      webOrigin: originOf(env, 'JOY_WEB_ORIGIN'),
    }
    // Only this matched provider pair can opt into the extra test origins.
    const isUat =
      this.joy.issuer === 'https://joy-browser-api-uat.zhiqingresearch.com' &&
      this.joy.webOrigin === 'https://joy-browser-uat.zhiqingresearch.com'
    this.origin = originOf(env, 'APP_ORIGIN', isUat)
    const site = new URL(this.origin)
    this.isUatSite = site.hostname !== 'localhost' && (site.protocol === 'http:' || isIPv4(site.hostname))
    if (site.protocol === 'http:' && isPrivateIPv4(site.hostname)) {
      if (site.port !== String(this.port)) throw Error('APP_ORIGIN must match PORT for LAN access')
      this.lanAddress = site.hostname
    }
    if (!/^[\w-]{1,64}$/.test(this.joy.clientId)) throw Error('Invalid JOY_CLIENT_ID')
    if (env.JOY_SCOPE !== 'openid') throw Error('JOY_SCOPE must be openid')
    this.callback = env.JOY_REDIRECT_URI ?? ''
    if (this.callback !== this.origin + '/auth/joy/callback') throw Error('Check JOY_REDIRECT_URI')
    this.secret = env.JOY_CLIENT_SECRET ?? ''
    if (this.secret !== this.secret.trim()) throw Error('Check JOY_CLIENT_SECRET')
  }
}
