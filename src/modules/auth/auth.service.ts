import { ForbiddenException, Injectable } from '@nestjs/common'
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

  configuration(key: string, marker?: Logout | null) {
    let browser = this.store.readBrowser(key)
    let token: string | undefined
    if (!browser) {
      token = randomId()
      browser = this.store.newBrowser(digest(token), marker)
    }
    return {
      token,
      restoreMarker:
        browser.logout?.selectionId && browser.logout.selectionId !== marker?.selectionId
          ? browser.logout
          : undefined,
      data: {
        ...this.config.joy,
        enabled: Boolean(this.config.secret),
        sso3SdkHash: this.config.sso3SdkHash,
        csrf: browser.csrf,
        guest: browser.guestId && !browser.auth ? this.store.activeGuest(browser.guestId) : undefined,
      },
    }
  }

  visit(key: string, email: string) {
    return this.store.transaction(() => {
      const browser = this.store.requireBrowser(key)
      if (browser.auth) throw new LoginError('RECOVERY_REQUIRED')
      const guest = this.store.visitGuest(email)
      browser.guestId = guest.id
      return { guest, token: this.store.replaceBrowser(key, browser) }
    })
  }

  async session(key: string, marker?: Logout | null) {
    const browser = this.store.readBrowser(key)
    if (browser?.logout?.selectionId || marker?.selectionId)
      return { authenticated: false, selectAccount: true }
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
          telegramPhone: auth.profile?.telegramPhone ?? null,
        },
      }
    }
    delete latest.auth
    latest.version++
    this.store.saveBrowser(key, latest)
    return { authenticated: false }
  }

  async authorize(key: string, silent: boolean, marker?: Logout | null) {
    const browser = this.store.requireBrowser(key)
    if (browser.logout?.selectionId || marker?.selectionId) {
      if (silent) throw new ForbiddenException()
      // Invalidate the previous selection before waiting on the issuer.
      const attempt = this.store.issue(key, false, marker)
      await this.joy.verifySetup()
      return this.joy.createAuthorization(attempt)
    }
    if ((await this.session(key, marker)).authenticated) return { authenticated: true }
    await this.joy.verifySetup()
    return this.joy.createAuthorization(this.store.issue(key, silent, marker))
  }

  async callback(key: string, params: URLSearchParams, marker?: Logout | null) {
    const state = params.get('state')
    if (!state || !/^[\w-]{43}$/.test(state) || params.getAll('state').length !== 1)
      throw new LoginError('CALLBACK')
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
      if (
        browser.logout?.selectionId !== attempt.selectionId ||
        marker?.selectionId !== attempt.selectionId ||
        (attempt.selectionId && (attempt.silent || !identity.isAccountSelected))
      )
        throw new LoginError('MANUAL_REQUIRED')
      if (attempt.silent && (!mayRestore(identity, marker) || !mayRestore(identity, browser.logout)))
        throw new LoginError('ROUND')
      const userId = this.store.matchAccount(identity.sub, identity.email, attempt.silent)
      const { email, nickname, telegramPhone } = identity
      delete browser.guestId
      browser.auth = {
        userId,
        profile: { email, nickname, telegramPhone },
        grant: identity.grant,
        loginId: identity.loginId,
        loginTime: identity.loginTime,
        expires: Date.now() + 86400000,
      }
      delete browser.logout
      return this.store.replaceBrowser(key, browser)
    })
  }

  cancel(key: string) {
    this.store.invalidateAttempt(key)
  }

  logout(key: string, isComplete: boolean, prior?: Logout | null) {
    return this.store.transaction(() => {
      const browser = this.store.requireBrowser(key)
      const logout: Logout = {
        time: Date.now(),
        loginId: browser.auth?.loginId ?? browser.logout?.loginId ?? prior?.loginId ?? null,
        selectionId: isComplete ? randomId() : (browser.logout?.selectionId ?? prior?.selectionId),
      }
      delete browser.auth
      delete browser.guestId
      browser.logout = logout
      return { token: this.store.replaceBrowser(key, browser), logout }
    })
  }
}
