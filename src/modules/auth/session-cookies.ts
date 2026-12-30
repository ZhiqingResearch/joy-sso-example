import { Injectable } from '@nestjs/common'
import { createHmac, timingSafeEqual } from 'node:crypto'
import { parse, serialize } from 'cookie'
import type { Request, Response } from 'express'
import { Settings } from '../../config/settings.js'
import { StoreService } from './store.service.js'
import { digest, type Logout } from './types.js'

export interface SiteRequest extends Request {
  browserKey: string
  marker?: Logout | null
}

@Injectable()
export class SessionCookies {
  private readonly options
  private readonly name: string
  private readonly markerName: string

  constructor(
    config: Settings,
    private readonly store: StoreService,
  ) {
    const secure = config.origin.startsWith('https:')
    this.options = { secure, httpOnly: true, sameSite: 'lax' as const, path: '/', maxAge: 31536000 }
    const tag = digest(JSON.stringify([config.origin, config.joy.issuer, config.joy.clientId])).slice(
      0,
      16,
    )
    this.name = (secure ? '__Host-' : '') + 'folio-' + tag
    this.markerName = this.name + '-logout'
  }

  private _mac(payload: string) {
    return createHmac('sha256', this.store.markerKey)
      .update(this.markerName + ':' + payload)
      .digest('base64url')
  }

  private _decode(raw: string | undefined): Logout | null | undefined {
    if (raw === undefined) return undefined
    // Older signed cookies contain an extra field. Keep only the logout time and login round.
    const parts = /^(\d{1,16})\.([\w-]{43}|-)(?:\.[\w-]{43})?\.([\w-]{43})$/.exec(raw)
    if (!parts) return null
    const [, at, id, signature] = parts
    const time = Number(at)
    if (!signature || !id || !Number.isSafeInteger(time) || time <= 0 || time > Date.now()) return null
    const expected = this._mac(raw.slice(0, raw.lastIndexOf('.')))
    if (!timingSafeEqual(Buffer.from(signature), Buffer.from(expected))) return null
    return { time, loginId: id === '-' ? null : id }
  }

  read(req: SiteRequest) {
    const cookies = parse(req.headers.cookie ?? '')
    const token = cookies[this.name]
    req.browserKey = token ? this.store.browserKey(token) : ''
    req.marker = this._decode(cookies[this.markerName])
  }

  write(res: Response, token: string | undefined, logout?: Logout | null) {
    if (token) res.append('Set-Cookie', serialize(this.name, token, this.options))
    if (logout === undefined) return
    const payload = logout ? logout.time + '.' + (logout.loginId ?? '-') : ''
    const value = payload ? payload + '.' + this._mac(payload) : ''
    res.append(
      'Set-Cookie',
      serialize(this.markerName, value, logout ? this.options : { ...this.options, maxAge: 0 }),
    )
  }
}
