import { Injectable, OnModuleDestroy } from '@nestjs/common'
import { DatabaseSync } from 'node:sqlite'
import { mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import { Settings } from '../../config/settings.js'
import { LoginError } from '../../common/diagnostics.js'
import { randomId, digest, type BrowserState, type SignIn, type User } from './types.js'

@Injectable()
export class StoreService implements OnModuleDestroy {
  readonly db: DatabaseSync
  readonly markerKey: string
  private readonly appId: string

  constructor(settings: Settings) {
    mkdirSync(dirname(settings.database), { recursive: true })
    this.appId = settings.joy.clientId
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
      CREATE TABLE IF NOT EXISTS pending_signins (
        state_hash TEXT PRIMARY KEY, browser TEXT UNIQUE NOT NULL REFERENCES browsers(key) ON DELETE CASCADE,
        nonce TEXT NOT NULL, verifier TEXT NOT NULL, silent INTEGER NOT NULL, version INTEGER NOT NULL,
        deadline INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS app_keys (name TEXT PRIMARY KEY, value TEXT NOT NULL);
    `)
    this.db.prepare("INSERT OR IGNORE INTO app_keys VALUES('logout', ?)").run(randomId())
    this.markerKey = String(
      this.db.prepare("SELECT value FROM app_keys WHERE name='logout'").get()!.value,
    )
    // No guest session can be promoted, even if a client retained its cookie.
    this.db
      .prepare("DELETE FROM browsers WHERE until <= ? OR json_type(data, '$.version') IS NULL")
      .run(Date.now())
    this.db.prepare('DELETE FROM pending_signins WHERE deadline <= ?').run(Date.now())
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

  readBrowser(key: string): BrowserState | undefined {
    const row = this.db.prepare('SELECT data FROM browsers WHERE key=? AND until>?').get(key, Date.now())
    return row ? (JSON.parse(String(row.data)) as BrowserState) : undefined
  }

  requireBrowser(key: string) {
    const browser = this.readBrowser(key)
    if (!browser) throw new LoginError('SESSION_CHANGED')
    return browser
  }

  newBrowser(key: string) {
    const browser: BrowserState = { csrf: randomId(), version: 0 }
    this.saveBrowser(key, browser)
    return browser
  }

  replaceBrowser(key: string, browser: BrowserState) {
    const token = randomId()
    this.db.prepare('DELETE FROM browsers WHERE key = ?').run(key)
    this.saveBrowser(digest(token), { ...browser, version: browser.version + 1, csrf: randomId() })
    return token
  }

  issue(key: string, silent: boolean) {
    return this.transaction(() => {
      const browser = this.requireBrowser(key)
      if (browser.auth) throw new LoginError('SESSION_CHANGED')
      browser.version++
      this.saveBrowser(key, browser)
      const attempt: SignIn = {
        state: randomId(),
        nonce: randomId(),
        verifier: randomId(),
        silent,
        version: browser.version,
        deadline: Date.now() + 300000,
      }
      this.db
        .prepare('INSERT OR REPLACE INTO pending_signins VALUES(?,?,?,?,?,?,?)')
        .run(
          digest(attempt.state),
          key,
          attempt.nonce,
          attempt.verifier,
          Number(silent),
          attempt.version,
          attempt.deadline,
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
    if (!row || Number(row.deadline) <= Date.now()) throw new LoginError('CALLBACK')
    return {
      state,
      silent: Boolean(row.silent),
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

  // Called within the same BEGIN IMMEDIATE as the browser rotation.
  matchAccount(issuer: string, subject: string, email?: string) {
    const linked = this.db
      .prepare('SELECT account FROM joy_identities WHERE app=? AND iss=? AND sub=?')
      .get(this.appId, issuer, subject)
    if (linked) return Number(linked.account)
    const matches = this.db
      .prepare(
        `
      SELECT u.id, u.eligible, j.account FROM users u
      LEFT JOIN joy_identities j ON j.account=u.id
      WHERE u.email = ? COLLATE NOCASE OR EXISTS (
        SELECT 1 FROM legacy_emails e WHERE e.user_id=u.id AND e.email = ? COLLATE NOCASE
      ) LIMIT 2
    `,
      )
      .all(email ?? null, email ?? null)
    const candidate = matches[0]
    if (matches.length > 1 || (candidate && (candidate.account !== null || candidate.eligible !== 1)))
      throw new LoginError('RECOVERY_REQUIRED')
    const account = candidate
      ? Number(candidate.id)
      : Number(this.db.prepare('INSERT INTO users(email) VALUES(?)').run(email ?? null).lastInsertRowid)
    if (candidate) this.db.prepare('UPDATE users SET eligible=0 WHERE id=?').run(account)
    this.db
      .prepare('INSERT INTO joy_identities(app,iss,sub,account) VALUES(?,?,?,?)')
      .run(this.appId, issuer, subject, account)
    return account
  }
}
