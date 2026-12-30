import { resolve } from 'node:path'

function originOf(env: NodeJS.ProcessEnv, name: string) {
  const raw = env[name] ?? ''
  if (name === 'APP_ORIGIN' && /^https?:\/\/localhost(:\d+)?$/.test(raw)) {
    // Keep explicit localhost ports in registered values, even for 80 and 443.
    if (URL.canParse(raw)) return raw
  }
  if (!raw.startsWith('https://') || !URL.canParse(raw) || new URL(raw).origin !== raw)
    throw Error('Expected an HTTPS origin for ' + name)
  return raw
}

export class Settings {
  readonly port: number
  readonly origin: string
  readonly database: string
  readonly joy: { clientId: string; issuer: string; webOrigin: string }
  readonly callback: string
  readonly secret: string
  readonly sso3SdkHash?: string

  constructor(env: NodeJS.ProcessEnv) {
    if (env.NODE_ENV === 'production' || (env.APP_MODE && env.APP_MODE !== 'demo'))
      throw Error('Folio is a demonstration application. Use a non-production environment.')
    this.port = Number(env.PORT ?? 3030)
    if (!Number.isInteger(this.port) || this.port < 1 || this.port > 65535) throw Error('Invalid PORT')
    this.database = resolve('data', 'demo.sqlite')
    this.origin = originOf(env, 'APP_ORIGIN')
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
    const hash = env.JOY_SSO3_SDK_SHA256
    if (this.secret && hash && /^[a-f0-9]{64}$/.test(hash)) this.sso3SdkHash = hash
    if (this.secret !== this.secret.trim()) throw Error('Check JOY_CLIENT_SECRET')
  }
}
