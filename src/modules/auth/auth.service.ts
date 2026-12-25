import { Injectable } from '@nestjs/common'
import { LoginError } from '../../common/diagnostics.js'
import { StoreService } from './store.service.js'
import type { BrowserState } from './types.js'

@Injectable()
export class AuthService {
  constructor(private readonly store: StoreService) {}
  browser(key: string): BrowserState {
    const browser = this.store.readBrowser(key)
    if (!browser) throw new LoginError('SESSION_CHANGED')
    return browser
  }
  configuration(key: string) {
    const { csrf, guestId } = this.browser(key)
    return { csrf, guest: guestId ? this.store.activeGuest(guestId) : undefined }
  }
  visit(key: string, email: string) {
    const current = this.browser(key)
    const guest = this.store.visitGuest(email)
    current.guestId = guest.id
    this.store.saveBrowser(key, current)
    return guest
  }
  logout(key: string) {
    const current = this.browser(key)
    delete current.guestId
    this.store.saveBrowser(key, current)
  }
}
