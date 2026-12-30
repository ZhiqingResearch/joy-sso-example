import { Injectable } from '@nestjs/common'
import { isEmail } from 'class-validator'
import { createRemoteJWKSet, jwtVerify } from 'jose'
import { Settings } from '../../config/settings.js'
import { LoginError, safeReference, type LoginIssue } from '../../common/diagnostics.js'
import { digest, type JoyProfile, type SignIn } from '../auth/types.js'

type JoyDocument = Record<string, unknown>

export interface VerifiedLogin extends JoyProfile {
  sub: string
  grant: string
  loginId: string | null
  loginTime: number | null
}

type Endpoint = 'authorization_endpoint' | 'token_endpoint' | 'jwks_uri' | 'userinfo_endpoint'

const ROUTES: Record<Endpoint, string> = {
  authorization_endpoint: '/api/auth/oauth2/authorize',
  token_endpoint: '/api/auth/oauth2/token',
  jwks_uri: '/api/auth/jwks',
  userinfo_endpoint: '/api/auth/oauth2/userinfo',
}

const PROFILE_FIELDS = ['email', 'name', 'picture', 'locale']
const SOCIAL_FIELDS = ['provider_user_id', 'username', 'display_name', 'email', 'phone_number', 'picture']
const HANDLE = /^[A-Za-z0-9_-]{43}$/

function hasSameFields(value: unknown, expected: string[]) {
  return (
    Array.isArray(value) &&
    value.length === expected.length &&
    expected.every((field) => value.includes(field))
  )
}

function readTelegramPhone(value: unknown) {
  if (
    !value ||
    typeof value !== 'object' ||
    !('provider' in value) ||
    value.provider !== 'telegram' ||
    !('phone_number' in value) ||
    typeof value.phone_number !== 'string'
  )
    return
  const phone = value.phone_number.trim()
  return /^\+?[0-9][0-9 ().-]{3,30}[0-9]$/.test(phone) ? phone : undefined
}

@Injectable()
export class JoyClient {
  private registration?: Promise<string | undefined>
  private verifiedUntil = 0
  private retryAfter = 0
  private readonly jwks
  private keyWarmup?: Promise<void>

  constructor(private readonly config: Settings) {
    this.jwks = createRemoteJWKSet(new URL(this._url('jwks_uri')), { timeoutDuration: 4000 })
  }

  private _url(name: Endpoint) {
    return this.config.joy.issuer + ROUTES[name]
  }

  private async _read(
    url: string,
    step: LoginIssue,
    post?: URLSearchParams | JoyDocument,
    bearer?: string,
  ) {
    const { joy, secret } = this.config
    if (!secret) throw new LoginError('CONFIGURATION')
    const headers = new Headers({ Accept: 'application/json' })
    if (bearer) headers.set('Authorization', 'Bearer ' + bearer)
    if (post) {
      const credentials = Buffer.from(joy.clientId + ':' + secret).toString('base64')
      headers.set('Authorization', 'Basic ' + credentials)
      headers.set(
        'Content-Type',
        post instanceof URLSearchParams ? 'application/x-www-form-urlencoded' : 'application/json',
      )
    }
    // Node's shared fetch dispatcher reuses connections. Keep credentials per request.
    const response = await fetch(url, {
      method: post ? 'POST' : 'GET',
      headers,
      body: post instanceof URLSearchParams ? post : JSON.stringify(post),
      redirect: 'error',
      // Keep the two sequential setup calls within the SDK's 15s request window.
      signal: AbortSignal.timeout(step === 'DISCOVERY' || step === 'CHECK' ? 6500 : 4500),
    }).catch((error: unknown) => {
      throw new LoginError(
        error instanceof Error && error.name === 'TimeoutError' ? 'NETWORK_TIMEOUT' : step,
      )
    })
    const data: JoyDocument | null = await response.json().catch(() => null)
    const ref = safeReference(response.headers.get('X-Request-Id')) ?? safeReference(data?.requestId)
    if (step === 'CHECK' && response.status === 429) {
      const raw = response.headers.get('retry-after') ?? ''
      this.retryAfter = /^\d+$/.test(raw)
        ? Date.now() + Number(raw) * 1000
        : Date.parse(raw) || Date.now() + 60000
      throw new LoginError('RATE_LIMITED', ref)
    }
    if (step === 'CHECK' && response.status === 400) {
      const issue = data?.error ?? data?.errorCode ?? data?.code
      if (issue === 'ORIGIN_MISMATCH' || issue === 'REDIRECT_URI_MISMATCH')
        throw new LoginError(issue, ref)
      throw new LoginError('INVALID_REQUEST', ref)
    }
    if (post && response.status === 401) throw new LoginError('INVALID_CLIENT', ref)
    if (
      response.status !== 200 ||
      !response.headers.get('content-type')?.toLowerCase().startsWith('application/json') ||
      !data ||
      typeof data !== 'object' ||
      Array.isArray(data)
    )
      throw new LoginError(step, ref)
    return { data, ref }
  }

  private async _validateClient() {
    const { joy, origin, callback } = this.config
    const discovery = await this._read(joy.issuer + '/.well-known/openid-configuration', 'DISCOVERY')
    if (discovery.data.issuer !== joy.issuer) throw new LoginError('DISCOVERY', discovery.ref)
    for (const endpoint of Object.keys(ROUTES) as Endpoint[]) {
      if (discovery.data[endpoint] !== this._url(endpoint))
        throw new LoginError('DISCOVERY', discovery.ref)
    }
    const { data, ref } = await this._read(joy.issuer + '/api/auth/sso/check', 'CHECK', {
      origin,
      redirect_uri: callback,
    })
    if (
      data.issuer !== joy.issuer ||
      data.client_id !== joy.clientId ||
      data.web_origin !== joy.webOrigin ||
      data.origin !== origin ||
      data.redirect_uri !== callback
    )
      throw new LoginError('CHECK', ref)
    if (
      !hasSameFields(data.profile_fields, PROFILE_FIELDS) ||
      !hasSameFields(data.social_fields, SOCIAL_FIELDS)
    )
      throw new LoginError('POLICY', ref)
    return ref
  }

  verifySetup() {
    if (Date.now() < this.retryAfter) return Promise.reject(new LoginError('RATE_LIMITED'))
    if (Date.now() >= this.verifiedUntil && !this.registration) {
      this.registration = this._validateClient()
        .then((reference) => {
          this.verifiedUntil = Date.now() + 300000
          // Start only after discovery and client registration have been verified.
          // The sign-in URL never waits for public keys. A failed warmup leaves
          // the normal JWKS lookup and signature checks to jwtVerify.
          if (!this.jwks.fresh && !this.jwks.reloading) {
            this.keyWarmup = this.jwks.reload().catch(() => undefined)
          }
          return reference
        })
        .finally(() => {
          this.registration = undefined
        })
    }
    if (!this.registration) return Promise.resolve(undefined)
    return this.registration
  }

  createAuthorization(attempt: SignIn) {
    const target = new URL(this._url('authorization_endpoint'))
    target.search = new URLSearchParams({
      response_type: 'code',
      client_id: attempt.clientId,
      redirect_uri: attempt.redirectUri,
      scope: 'openid',
      state: attempt.state,
      nonce: attempt.nonce,
      code_challenge: digest(attempt.verifier),
      code_challenge_method: 'S256',
      prompt: 'none',
    }).toString()
    return { authorizationUrl: target.href }
  }

  async verifyGrant(grant: string) {
    if (!HANDLE.test(grant)) throw new LoginError('STATUS')
    const { data, ref } = await this._read(this.config.joy.issuer + '/api/auth/sso/status', 'STATUS', {
      joy_session: grant,
    })
    if (typeof data.active !== 'boolean') throw new LoginError('STATUS', ref)
    return data.active
  }

  async redeem(attempt: SignIn, code: string): Promise<VerifiedLogin> {
    await this.verifySetup()
    const { clientId, issuer } = this.config.joy
    if (
      attempt.clientId !== clientId ||
      attempt.redirectUri !== this.config.callback ||
      attempt.deadline <= Date.now()
    )
      throw new LoginError('CALLBACK')
    const form = new URLSearchParams({
      code,
      grant_type: 'authorization_code',
      redirect_uri: attempt.redirectUri,
      code_verifier: attempt.verifier,
    })
    const exchangedAt = Date.now()
    const { data, ref } = await this._read(this._url('token_endpoint'), 'GRANT', form)
    const { id_token, access_token, joy_session, joy_login_id, joy_login_at } = data
    // Only the token endpoint can attest to a user-selected account for this state.
    if (
      attempt.intent === 'switch'
        ? data.joy_account_selected !== true
        : Object.hasOwn(data, 'joy_account_selected')
    )
      throw new LoginError('GRANT', ref)
    if (
      typeof id_token !== 'string' ||
      typeof access_token !== 'string' ||
      !access_token.trim() ||
      typeof joy_session !== 'string' ||
      !HANDLE.test(joy_session) ||
      data.token_type !== 'Bearer' ||
      typeof data.expires_in !== 'number' ||
      !Number.isSafeInteger(data.expires_in) ||
      data.expires_in <= 0 ||
      data.expires_in > 300
    )
      throw new LoginError('GRANT', ref)
    const accessDeadline = exchangedAt + data.expires_in * 1000
    // The token exchange overlaps a pending key fetch. Let it settle before
    // verification so even an in-flight warmup failure can be retried.
    await this.keyWarmup
    const { payload } = await jwtVerify(id_token, this.jwks, {
      algorithms: ['RS256'],
      audience: clientId,
      issuer,
      requiredClaims: ['sub', 'iat', 'exp', 'nonce'],
      maxTokenAge: 300,
    }).catch(() => {
      throw new LoginError('SIGNATURE', ref)
    })
    if (
      typeof payload.sub !== 'string' ||
      !payload.sub.trim() ||
      typeof payload.iat !== 'number' ||
      typeof payload.exp !== 'number' ||
      !Number.isSafeInteger(payload.iat) ||
      !Number.isSafeInteger(payload.exp) ||
      payload.iat > Date.now() / 1000 ||
      payload.exp <= payload.iat ||
      payload.exp - payload.iat > 300 ||
      accessDeadline <= Date.now() ||
      payload.nonce !== attempt.nonce ||
      (payload.azp !== undefined && payload.azp !== clientId) ||
      (Array.isArray(payload.aud) && payload.aud.length > 1 && !payload.azp)
    )
      throw new LoginError('SIGNATURE', ref)
    const [info, isActive] = await Promise.all([
      this._read(this._url('userinfo_endpoint'), 'PROFILE', undefined, access_token),
      this.verifyGrant(joy_session),
    ])
    if (!isActive) throw new LoginError('REVOKED', ref)
    if (Date.now() >= Math.min(accessDeadline, payload.exp * 1000)) throw new LoginError('GRANT', ref)
    if (info.data.sub !== payload.sub) throw new LoginError('PROFILE', info.ref)
    const { email, email_verified, name, social_account } = info.data
    if (
      email !== undefined &&
      (email_verified !== true || typeof email !== 'string' || email.length > 254 || !isEmail(email))
    )
      throw new LoginError('PROFILE', info.ref)
    const nickname = typeof name === 'string' ? name.trim() : ''
    return {
      sub: payload.sub,
      grant: joy_session,
      email: email?.toLowerCase(),
      nickname: nickname && nickname.length <= 128 && !nickname.includes('@') ? nickname : undefined,
      telegramPhone: readTelegramPhone(social_account),
      loginId: typeof joy_login_id === 'string' && HANDLE.test(joy_login_id) ? joy_login_id : null,
      loginTime:
        typeof joy_login_at === 'number' &&
        Number.isSafeInteger(joy_login_at) &&
        joy_login_at > 0 &&
        joy_login_at <= Date.now()
          ? joy_login_at
          : null,
    }
  }
}
