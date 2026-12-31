import { Injectable, UnauthorizedException } from '@nestjs/common'
import { LoginError } from '../../common/diagnostics.js'
import { Settings } from '../../config/settings.js'
import { JoyClient, type VerifiedLogin } from '../joy/joy-client.js'
import { StoreService } from './store.service.js'
import { type LoginIntent, type Logout, randomId } from './types.js'

function isLoggedOutRound(identity: VerifiedLogin, marker: Logout | null | undefined, stored?: Logout) {
  const { loginId, loginTime } = identity
  if (!loginId || !loginTime || marker === null) throw new LoginError('ROUND')
  return [marker, stored].some(
    (logout) => logout && (loginTime <= logout.time || loginId === logout.loginId),
  )
}

@Injectable()
export class AuthService {
  constructor(
    private readonly store: StoreService,
    private readonly config: Settings,
    private readonly joy: JoyClient,
  ) {}

  async configuration(key: string, marker?: Logout | null) {
    let browser = this.store.readBrowser(key)
    let token: string | undefined
    if (!browser) {
      // Existing browsers must be able to fetch CSRF for local logout during an outage.
      if (this.config.isUatSite && this.config.secret) await this.joy.verifySetup()
      token = randomId()
      browser = this.store.newBrowser(this.store.browserKey(token), marker)
    }
    return {
      token,
      data: {
        ...this.config.joy,
        enabled: Boolean(this.config.secret),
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

  async session(key: string) {
    const browser = this.store.readBrowser(key)
    const auth = browser?.auth
    if (!browser || !auth) return { authenticated: false }
    if (this.config.isUatSite && auth.expires > Date.now()) await this.joy.verifySetup()
    const isValid = auth.expires > Date.now() && (await this.joy.verifyGrant(auth.grant))
    return this.store.transaction(() => {
      const latest = this.store.requireBrowser(key)
      if (browser.version !== latest.version || latest.auth?.userId !== auth.userId)
        throw new LoginError('SESSION_CHANGED')
      if (!isValid || auth.expires <= Date.now()) {
        delete latest.auth
        latest.version++
        this.store.saveBrowser(key, latest)
        return { authenticated: false }
      }
      const account = this.store.user(auth.userId)
      return {
        authenticated: true,
        user: {
          ...account,
          email: auth.profile?.email ?? account.email,
          nickname: auth.profile?.nickname ?? null,
          telegramPhone: auth.profile?.telegramPhone ?? null,
        },
      }
    })
  }

  async authorize(key: string, intent: LoginIntent) {
    if (intent === 'silent' && (await this.session(key)).authenticated) return { authenticated: true }
    let sequence: number | undefined
    if (intent === 'switch') {
      sequence = this.store.reserveSwitchSequence(key)
      if (sequence === undefined || !(await this.session(key)).authenticated)
        throw new UnauthorizedException()
    }
    // A manual sign-in also needs a fresh URL when the SDK only synchronizes the app.
    const attempt = this.store.issue(key, intent, sequence)
    await this.joy.verifySetup()
    return this.joy.createAuthorization(attempt)
  }

  async callback(
    key: string,
    params: URLSearchParams,
    isDisconnected: () => boolean,
    marker?: Logout | null,
  ) {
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
    // The original account's grant can expire or be revoked while the user is choosing.
    const isSwitch = attempt.intent === 'switch'
    if (isSwitch && !(await this.session(key)).authenticated) throw new LoginError('SESSION_CHANGED')
    return this.store.transaction(() => {
      const browser = this.store.requireBrowser(key)
      if (
        isDisconnected() ||
        browser.version !== attempt.version ||
        (browser.sequence ?? 0) !== attempt.sequence ||
        (browser.auth?.userId ?? null) !== attempt.originalUserId ||
        (isSwitch && (!browser.auth || browser.auth.expires <= Date.now())) ||
        attempt.deadline <= Date.now()
      )
        throw new LoginError('SESSION_CHANGED')
      const isSilent = attempt.intent === 'silent'
      // The callback is valid, but this Joy round cannot undo an explicit local sign-out.
      if (isSilent && isLoggedOutRound(identity, marker, browser.logout)) return null
      // A normal sign-in can only resume the same account. It cannot register a
      // different identity or replace an authenticated user, even with a valid code.
      const mustReuse = Boolean(browser.auth) && !isSwitch
      const userId = this.store.matchAccount(identity.sub, identity.email, isSilent || mustReuse)
      if (userId === null) {
        // A verified new identity needs an explicit sign-in before creating a journal.
        if (isSilent && !browser.auth) return null
        throw new LoginError('MANUAL_REQUIRED')
      }
      if (mustReuse && userId !== browser.auth?.userId) throw new LoginError('SESSION_CHANGED')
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

  logout(key: string, prior?: Logout | null) {
    return this.store.transaction(() => {
      const browser = this.store.requireBrowser(key)
      const logout: Logout = {
        time: Date.now(),
        loginId: browser.auth?.loginId ?? browser.logout?.loginId ?? prior?.loginId ?? null,
      }
      delete browser.auth
      delete browser.guestId
      browser.logout = logout
      return { token: this.store.replaceBrowser(key, browser), logout }
    })
  }
}
