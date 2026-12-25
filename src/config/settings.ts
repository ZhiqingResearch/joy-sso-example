import { resolve } from 'node:path'

export class Settings {
  readonly port: number
  readonly origin: string
  readonly database: string

  constructor(env: NodeJS.ProcessEnv) {
    if (env.APP_MODE && env.APP_MODE !== 'demo') throw Error('Guest demo is local only')
    this.port = Number(env.PORT ?? 3030)
    if (!Number.isInteger(this.port) || this.port < 1 || this.port > 65535) throw Error('Invalid PORT')
    this.origin = env.APP_ORIGIN ?? 'http://localhost:' + this.port
    if (!['http://localhost:' + this.port, 'http://127.0.0.1:' + this.port].includes(this.origin))
      throw Error('Demo is loopback only')
    this.database = resolve('data', 'demo.sqlite')
  }
}
