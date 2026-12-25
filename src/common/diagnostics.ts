import { randomUUID } from 'node:crypto'
export class LoginError extends Error {
  constructor(readonly reason: 'RECOVERY_REQUIRED' | 'SESSION_CHANGED') {
    super(reason)
  }
}
export function reportFailure(error: unknown) {
  const requestId = randomUUID()
  const reason = error instanceof LoginError ? error.reason : 'LOGIN_UNAVAILABLE'
  console.warn(JSON.stringify({ requestId, reason }))
  return { error: 'SIGN_IN_FAILED', requestId }
}
