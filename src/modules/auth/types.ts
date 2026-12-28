import { randomBytes, createHash } from 'node:crypto'

export const randomId = () => randomBytes(32).toString('base64url')
export const digest = (value: string) => createHash('sha256').update(value).digest('base64url')

export interface SignIn {
  state: string
  nonce: string
  verifier: string
  silent: boolean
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
  phoneNumber?: string
}

export interface BrowserState {
  csrf: string
  version: number
  logout?: Logout
  auth?: {
    userId: number
    grant: string
    loginId: string | null
    expires: number
    profile?: JoyProfile
  }
}

export interface User {
  id: number
  email: string | null
  stamps: number
}
