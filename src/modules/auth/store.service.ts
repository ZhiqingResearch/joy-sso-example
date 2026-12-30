import { Injectable, OnModuleDestroy } from '@nestjs/common'
import { DatabaseSync } from 'node:sqlite'
import { mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import { Settings } from '../../config/settings.js'
import { LoginError } from '../../common/diagnostics.js'
import { randomId, digest, type BrowserState, type Logout, type SignIn, type User } from './types.js'

@Injectable()
export class StoreService implements OnModuleDestroy {
  readonly db: DatabaseSync
  readonly markerKey: string
  constructor(private readonly settings: Settings) {
    mkdirSync(dirname(settings.database), { recursive: true })
    this.db = new DatabaseSync(settings.database)
    this.db.exec(`
      PRAGMA foreign_keys=ON;
      PRAGMA busy_timeout=3000;
      CREATE TABLE IF NOT EXISTS users (
        id INTEGER PRIMARY KEY, email TEXT UNIQUE, stamps INTEGER NOT NULL DEFAULT 0,
        eligible INTEGER NOT NULL DEFAULT 0 CHECK (eligible IN (0,1))
      );
      CREATE TABLE IF NOT EXISTS legacy_emails (
        user_id INTEGER NOT NULL REFERENCES users(id), email TEXT NOT NULL,
        PRIMARY KEY(email,user_id)
      );
      CREATE TABLE IF NOT EXISTS browsers (key TEXT PRIMARY KEY, data TEXT NOT NULL, until INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS joy_identities (
        app TEXT NOT NULL, iss TEXT NOT NULL, sub TEXT NOT NULL,
        account INTEGER NOT NULL UNIQUE REFERENCES users(id), PRIMARY KEY(app,iss,sub)
      );
      CREATE TABLE IF NOT EXISTS app_keys (name TEXT PRIMARY KEY, value TEXT NOT NULL);
    `)
    this._prepareSignIns()
    this.db.prepare("INSERT OR IGNORE INTO app_keys VALUES('logout', ?)").run(randomId())
    this.markerKey = String(
      this.db.prepare("SELECT value FROM app_keys WHERE name='logout'").get()!.value,
    )
    // A pre-SSO guest cookie must never become a signed-in session.
    this.db
      .prepare("DELETE FROM browsers WHERE until <= ? OR json_type(data, '$.version') IS NULL")
      .run(Date.now())
    this.db.prepare('DELETE FROM pending_signins WHERE deadline <= ?').run(Date.now())
  }

  private _prepareSignIns() {
    this.transaction(() => {
      const columns = this.db.prepare("PRAGMA table_info('pending_signins')").all()
      // Older flows had one slot per browser and did not bind the client or callback.
      // Only those short-lived attempts expire on upgrade. Accounts and sessions stay intact.
      if (columns.length && !columns.some((column) => column.name === 'client_id')) {
        this.db.exec('DROP TABLE pending_signins')
      } else if (columns.length && !columns.some((column) => column.name === 'selection_id')) {
        this.db.exec('ALTER TABLE pending_signins ADD COLUMN selection_id TEXT')
      }
      this.db.exec(`
        CREATE TABLE IF NOT EXISTS pending_signins (
          state_hash TEXT PRIMARY KEY, browser TEXT NOT NULL REFERENCES browsers(key) ON DELETE CASCADE,
          nonce TEXT NOT NULL, verifier TEXT NOT NULL, silent INTEGER NOT NULL, version INTEGER NOT NULL,
          deadline INTEGER NOT NULL, client_id TEXT NOT NULL, redirect_uri TEXT NOT NULL,
          selection_id TEXT
        );
        CREATE INDEX IF NOT EXISTS pending_browser ON pending_signins(browser);
      `)
    })
  }

  onModuleDestroy() {
    this.db.close()
  }

  transaction<T>(operation: () => T) {
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const value = operation()
      this.db.exec('COMMIT')
      return value
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
  }

  browserKey(token: string) {
    // LAN sessions share the account database but belong to their registered origin.
    return digest(this.settings.lanAddress ? this.settings.origin + '\0' + token : token)
  }

  readBrowser(key: string): BrowserState | undefined {
    const row = this.db.prepare('SELECT data FROM browsers WHERE key=? AND until>?').get(key, Date.now())
    return row ? (JSON.parse(String(row.data)) as BrowserState) : undefined
  }

  requireBrowser(key: string) {
    const browser = this.readBrowser(key)
    if (!browser) throw new LoginError('SESSION_CHANGED')
    return browser
  }

  newBrowser(key: string, marker?: Logout | null) {
    const browser: BrowserState = { csrf: randomId(), version: 0 }
    return this.transaction(() => {
      if (marker?.selectionId) {
        // Losing the session cookie must not leave a second, still usable selection flow.
        this.db
          .prepare("DELETE FROM browsers WHERE json_extract(data,'$.logout.selectionId')=?")
          .run(marker.selectionId)
        browser.logout = marker
      }
      this.saveBrowser(key, browser)
      return browser
    })
  }

  replaceBrowser(key: string, browser: BrowserState) {
    const token = randomId()
    this.db.prepare('DELETE FROM browsers WHERE key = ?').run(key)
    this.saveBrowser(this.browserKey(token), {
      ...browser,
      version: browser.version + 1,
      csrf: randomId(),
    })
    return token
  }

  issue(key: string, silent: boolean, marker?: Logout | null) {
    return this.transaction(() => {
      const browser = this.requireBrowser(key)
      if (browser.auth) throw new LoginError('SESSION_CHANGED')
      const selectionId = browser.logout?.selectionId
      if (selectionId !== marker?.selectionId) throw new LoginError('SESSION_CHANGED')
      if (selectionId) {
        if (silent) throw new LoginError('MANUAL_REQUIRED')
        // Each new selection gets an exclusive generation. The version check also
        // invalidates callbacks which have already consumed their state.
        browser.version++
        this.db.prepare('DELETE FROM pending_signins WHERE browser=?').run(key)
        this.saveBrowser(key, browser)
      }
      this.db.prepare('DELETE FROM pending_signins WHERE deadline <= ?').run(Date.now())
      const attempt: SignIn = {
        clientId: this.settings.joy.clientId,
        redirectUri: this.settings.callback,
        state: randomId(),
        nonce: randomId(),
        verifier: randomId(),
        silent,
        selectionId,
        version: browser.version,
        deadline: Date.now() + 300000,
      }
      this.db
        .prepare(
          `INSERT INTO pending_signins
          (state_hash,browser,nonce,verifier,silent,version,deadline,client_id,redirect_uri,selection_id)
          VALUES(?,?,?,?,?,?,?,?,?,?)`,
        )
        .run(
          digest(attempt.state),
          key,
          attempt.nonce,
          attempt.verifier,
          Number(silent),
          attempt.version,
          attempt.deadline,
          attempt.clientId,
          attempt.redirectUri,
          attempt.selectionId ?? null,
        )
      return attempt
    })
  }

  invalidateAttempt(key: string) {
    this.transaction(() => {
      const browser = this.requireBrowser(key)
      if (browser.auth) return
      this.db.prepare('DELETE FROM pending_signins WHERE browser=?').run(key)
      // A callback already exchanging its code must fail its version check too.
      browser.version++
      this.saveBrowser(key, browser)
    })
  }

  consume(key: string, state: string): SignIn {
    // One statement claims the attempt before the first network call.
    const row = this.db
      .prepare('DELETE FROM pending_signins WHERE browser=? AND state_hash=? RETURNING *')
      .get(key, digest(state))
    if (
      !row ||
      Number(row.deadline) <= Date.now() ||
      row.client_id !== this.settings.joy.clientId ||
      row.redirect_uri !== this.settings.callback
    )
      throw new LoginError('CALLBACK')
    return {
      clientId: row.client_id,
      redirectUri: row.redirect_uri,
      state,
      silent: Boolean(row.silent),
      selectionId: row.selection_id === null ? undefined : String(row.selection_id),
      version: Number(row.version),
      deadline: Number(row.deadline),
      nonce: String(row.nonce),
      verifier: String(row.verifier),
    }
  }

  saveBrowser(key: string, state: BrowserState) {
    this.db
      .prepare(
        'INSERT INTO browsers(key,data,until) VALUES(?,?,?) ON CONFLICT(key) DO UPDATE SET data=excluded.data, until=excluded.until',
      )
      .run(key, JSON.stringify(state), Date.now() + 365 * 86400000)
  }

  user(id: number): User {
    const row = this.db.prepare('SELECT id,email,stamps FROM users WHERE id=?').get(id)
    if (!row) throw new LoginError('SESSION_CHANGED')
    return {
      id: Number(row.id),
      email: row.email === null ? null : String(row.email),
      stamps: Number(row.stamps),
    }
  }

  activeGuest(id: number) {
    const row = this.db.prepare('SELECT id FROM users WHERE id=? AND eligible=1').get(id)
    return row ? this.user(id) : undefined
  }

  // Both account paths are called inside the session rotation transaction.
  visitGuest(email: string): User {
    const row = this.db.prepare('SELECT id,eligible FROM users WHERE email=? COLLATE NOCASE').get(email)
    if (
      (row && !row.eligible) ||
      this.db.prepare('SELECT 1 FROM legacy_emails WHERE email=? COLLATE NOCASE').get(email)
    )
      throw new LoginError('RECOVERY_REQUIRED')
    if (row) {
      this.db.prepare('UPDATE users SET stamps=stamps+1 WHERE id=? AND eligible=1').run(row.id!)
      return this.user(Number(row.id))
    }
    const guest = this.db.prepare('INSERT INTO users(email,eligible,stamps) VALUES(?,1,1)').run(email)
    return this.user(Number(guest.lastInsertRowid))
  }

  matchAccount(subject: string, email: string | undefined, isSilent: boolean) {
    const { clientId, issuer } = this.settings.joy
    const linked = this.db
      .prepare('SELECT account FROM joy_identities WHERE app=? AND iss=? AND sub=?')
      .get(clientId, issuer, subject)
    if (linked) return Number(linked.account)
    if (isSilent) throw new LoginError('MANUAL_REQUIRED')
    // All legacy profiles are self-asserted guests. Email can block, never grant ownership.
    if (
      email &&
      this.db
        .prepare(
          `
      SELECT id FROM users WHERE email=? COLLATE NOCASE
      UNION ALL SELECT user_id FROM legacy_emails WHERE email=? COLLATE NOCASE LIMIT 1
    `,
        )
        .get(email, email)
    )
      throw new LoginError('RECOVERY_REQUIRED')
    const account = Number(
      this.db.prepare('INSERT INTO users(email,eligible) VALUES(?,0)').run(email ?? null).lastInsertRowid,
    )
    this.db
      .prepare('INSERT INTO joy_identities(app,iss,sub,account) VALUES(?,?,?,?)')
      .run(clientId, issuer, subject, account)
    return account
  }
}
