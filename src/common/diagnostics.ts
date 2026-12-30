import { randomUUID } from 'node:crypto'

export type LoginIssue =
  | 'CONFIGURATION'
  | 'MANUAL_REQUIRED'
  | 'INVALID_REQUEST'
  | 'REDIRECT_URI_MISMATCH'
  | 'RATE_LIMITED'
  | 'DISCOVERY'
  | 'CHECK'
  | 'POLICY'
  | 'GRANT'
  | 'SIGNATURE'
  | 'PROFILE'
  | 'REVOKED'
  | 'STATUS'
  | 'SESSION_CHANGED'
  | 'RECOVERY_REQUIRED'
  | 'CALLBACK'
  | 'ROUND'
  | 'INVALID_CLIENT'
  | 'ORIGIN_MISMATCH'
  | 'NETWORK_TIMEOUT'

export class LoginError extends Error {
  constructor(
    readonly reason: LoginIssue,
    readonly reference?: string,
  ) {
    super(reason)
  }
}

export function safeReference(value: unknown) {
  return typeof value === 'string' && /^[a-zA-Z0-9_-]{8,96}$/.test(value) ? value : undefined
}

export function reportFailure(error: unknown) {
  const requestId = (error instanceof LoginError && safeReference(error.reference)) || randomUUID()
  const reason = error instanceof LoginError ? error.reason : 'LOGIN_UNAVAILABLE'
  console.warn(JSON.stringify({ requestId, reason }))
  return { authenticated: false, error: 'SIGN_IN_FAILED', requestId }
}
