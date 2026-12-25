import { randomBytes, createHash } from 'node:crypto'

export const randomId = () => randomBytes(32).toString('base64url')
export const digest = (value: string) => createHash('sha256').update(value).digest('base64url')
export interface BrowserState {
  csrf: string
  guestId?: number
}
export interface User {
  id: number
  email: string | null
  stamps: number
}
