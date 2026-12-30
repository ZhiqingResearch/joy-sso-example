import { randomBytes, createHash } from 'node:crypto'

export const randomId = () => randomBytes(32).toString('base64url')
export const digest = (value: string) => createHash('sha256').update(value).digest('base64url')

export type LoginIntent = 'manual' | 'silent' | 'switch'

export interface SignIn {
  clientId: string
  redirectUri: string
  state: string
  nonce: string
  verifier: string
  intent: LoginIntent
  sequence: number
  originalUserId: number | null
  version: number
  deadline: number
}

export interface Logout {
  time: number
  loginId: string | null
}

export interface JoyProfile {
  email?: string
  nickname?: string
  telegramPhone?: string
}

export interface BrowserState {
  guestId?: number
  csrf: string
  version: number
  sequence?: number
  logout?: Logout
  auth?: {
    userId: number
    grant: string
    loginId: string | null
    loginTime: number | null
    expires: number
    profile?: JoyProfile
  }
}

export interface User {
  id: number
  email: string | null
  stamps: number
}
