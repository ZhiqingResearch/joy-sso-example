import { Injectable, OnModuleDestroy } from '@nestjs/common'
import { DatabaseSync } from 'node:sqlite'
import { mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import { Settings } from '../../config/settings.js'
import { LoginError } from '../../common/diagnostics.js'
import {
  randomId,
  digest,
  type BrowserState,
  type LoginIntent,
  type Logout,
  type SignIn,
  type User,
} from './types.js'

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
      // Only pending authorizations from the earlier protocol must be restarted.
      if (columns.length && !columns.some((column) => column.name === 'intent')) {
        this.db.exec('DROP TABLE pending_signins')
      }
      this.db.exec(`
        CREATE TABLE IF NOT EXISTS pending_signins (
          state_hash TEXT PRIMARY KEY, browser TEXT NOT NULL REFERENCES browsers(key) ON DELETE CASCADE,
          nonce TEXT NOT NULL, verifier TEXT NOT NULL, intent TEXT NOT NULL CHECK(intent IN ('manual','silent','switch')),
          version INTEGER NOT NULL, sequence INTEGER NOT NULL, original_user_id INTEGER,
          deadline INTEGER NOT NULL, client_id TEXT NOT NULL, redirect_uri TEXT NOT NULL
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
    const browser: BrowserState = { csrf: randomId(), version: 0, logout: marker ?? undefined }
    this.saveBrowser(key, browser)
    return browser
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

  // Order switches before asynchronous grant checks, without creating a pending sign-in.
  reserveSwitchSequence(key: string) {
    return this.transaction(() => {
      const browser = this.readBrowser(key)
      if (!browser?.auth || browser.auth.expires <= Date.now()) return
      browser.sequence = (browser.sequence ?? 0) + 1
      this.saveBrowser(key, browser)
      return browser.sequence
    })
  }

  issue(key: string, intent: LoginIntent, sequence?: number) {
    return this.transaction(() => {
      const browser = this.requireBrowser(key)
      if (
        intent === 'switch' &&
        (sequence === undefined ||
          browser.sequence !== sequence ||
          !browser.auth ||
          browser.auth.expires <= Date.now())
      )
        throw new LoginError('SESSION_CHANGED')
      this.db.prepare('DELETE FROM pending_signins WHERE deadline <= ?').run(Date.now())
      const attempt: SignIn = {
        clientId: this.settings.joy.clientId,
        redirectUri: this.settings.callback,
        state: randomId(),
        nonce: randomId(),
        verifier: randomId(),
        intent,
        sequence: browser.sequence ?? 0,
        originalUserId: browser.auth?.userId ?? null,
        version: browser.version,
        deadline: Date.now() + 300000,
      }
      this.db
        .prepare(
          `INSERT INTO pending_signins
          (state_hash,browser,nonce,verifier,intent,version,sequence,original_user_id,deadline,client_id,redirect_uri)
          VALUES(?,?,?,?,?,?,?,?,?,?,?)`,
        )
        .run(
          digest(attempt.state),
          key,
          attempt.nonce,
          attempt.verifier,
          intent,
          attempt.version,
          attempt.sequence,
          attempt.originalUserId,
          attempt.deadline,
          attempt.clientId,
          attempt.redirectUri,
        )
      return attempt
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
      row.redirect_uri !== this.settings.callback ||
      (row.intent !== 'manual' && row.intent !== 'silent' && row.intent !== 'switch')
    )
      throw new LoginError('CALLBACK')
    return {
      clientId: row.client_id,
      redirectUri: row.redirect_uri,
      state,
      intent: row.intent,
      sequence: Number(row.sequence),
      originalUserId: row.original_user_id === null ? null : Number(row.original_user_id),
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

  matchAccount(subject: string, email: string | undefined, mustReuse: boolean) {
    const { clientId, issuer } = this.settings.joy
    const linked = this.db
      .prepare('SELECT account FROM joy_identities WHERE app=? AND iss=? AND sub=?')
      .get(clientId, issuer, subject)
    if (linked) return Number(linked.account)
    if (mustReuse) throw new LoginError('MANUAL_REQUIRED')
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
