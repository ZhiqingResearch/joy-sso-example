import { Injectable } from '@nestjs/common'
import { LoginError } from '../../common/diagnostics.js'
import { Settings } from '../../config/settings.js'
import { JoyClient, type VerifiedLogin } from '../joy/joy-client.js'
import { StoreService } from './store.service.js'
import { type Logout, digest, randomId } from './types.js'

function mayRestore(identity: VerifiedLogin, marker: Logout | null | undefined) {
  const { loginId, loginTime } = identity
  if (!loginId || !loginTime || marker === null) return false
  if (!marker) return true
  return marker.time > 0 && loginTime > marker.time && loginId !== marker.loginId
}

@Injectable()
export class AuthService {
  constructor(
    private readonly store: StoreService,
    private readonly config: Settings,
    private readonly joy: JoyClient,
  ) {}

  configuration(key: string) {
    let browser = this.store.readBrowser(key)
    let token: string | undefined
    if (!browser) {
      token = randomId()
      browser = this.store.newBrowser(digest(token))
    }
    return {
      token,
      data: { ...this.config.joy, enabled: Boolean(this.config.secret), csrf: browser.csrf },
    }
  }

  async session(key: string) {
    const browser = this.store.readBrowser(key)
    const auth = browser?.auth
    if (!browser || !auth) return { authenticated: false }
    const isValid = auth.expires > Date.now() && (await this.joy.verifyGrant(auth.grant))
    const latest = this.store.requireBrowser(key)
    if (browser.version !== latest.version) throw new LoginError('SESSION_CHANGED')
    if (isValid && auth.expires > Date.now()) {
      const account = this.store.user(auth.userId)
      return {
        authenticated: true,
        user: {
          ...account,
          // Show the current verified address without changing the local account binding.
          email: auth.profile?.email ?? account.email,
          nickname: auth.profile?.nickname ?? null,
          phoneNumber: auth.profile?.phoneNumber ?? null,
        },
      }
    }
    delete latest.auth
    latest.version++
    this.store.saveBrowser(key, latest)
    return { authenticated: false }
  }

  async authorize(key: string, silent: boolean) {
    this.store.requireBrowser(key)
    if ((await this.session(key)).authenticated) return { authenticated: true }
    await this.joy.verifySetup()
    return this.joy.createAuthorization(this.store.issue(key, silent))
  }

  async callback(key: string, params: URLSearchParams, marker?: Logout | null) {
    const state = params.get('state')
    if (!state || params.getAll('state').length !== 1) throw new LoginError('CALLBACK')
    const attempt = this.store.consume(key, state)
    const code = params.get('code')
    if (
      !code?.trim() ||
      code.length > 256 ||
      params.size !== 3 ||
      params.get('iss') !== this.config.joy.issuer
    )
      throw new LoginError('CALLBACK')
    const identity = await this.joy.redeem(attempt, code)
    return this.store.transaction(() => {
      const browser = this.store.requireBrowser(key)
      if (browser.auth || browser.version !== attempt.version || attempt.deadline <= Date.now())
        throw new LoginError('SESSION_CHANGED')
      if (attempt.silent && (!mayRestore(identity, marker) || !mayRestore(identity, browser.logout)))
        throw new LoginError('ROUND')
      const userId = this.store.matchAccount(this.config.joy.issuer, identity.sub, identity.email)
      const { email, nickname, phoneNumber } = identity
      browser.auth = {
        userId,
        profile: { email, nickname, phoneNumber },
        grant: identity.grant,
        loginId: identity.loginId,
        expires: Date.now() + 86400000,
      }
      delete browser.logout
      return this.store.replaceBrowser(key, browser)
    })
  }

  cancel(key: string) {
    this.store.invalidateAttempt(key)
  }

  logout(key: string, prior?: Logout | null) {
    return this.store.transaction(() => {
      const browser = this.store.requireBrowser(key)
      const logout = {
        time: Date.now(),
        loginId: browser.auth?.loginId ?? browser.logout?.loginId ?? prior?.loginId ?? null,
      }
      delete browser.auth
      browser.logout = logout
      return { token: this.store.replaceBrowser(key, browser), logout }
    })
  }
}
