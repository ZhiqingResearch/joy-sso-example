import { Injectable, OnModuleDestroy } from '@nestjs/common'
import { DatabaseSync } from 'node:sqlite'
import { mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import { Settings } from '../../config/settings.js'
import { LoginError } from '../../common/diagnostics.js'
import { randomId, type BrowserState, type User } from './types.js'

@Injectable()
export class StoreService implements OnModuleDestroy {
  readonly db: DatabaseSync

  constructor(settings: Settings) {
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
    `)
    this.db.prepare('DELETE FROM browsers WHERE until<=?').run(Date.now())
    {
      // A primary email and a third-party record refer to two different accounts.
      this.db.exec(`
        INSERT OR IGNORE INTO users(id,email,stamps,eligible) VALUES
          (8,NULL,5,1),(9,'conflict@example.test',3,1);
        INSERT OR IGNORE INTO legacy_emails VALUES (8,'conflict@example.test');
      `)
    }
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

  newBrowser(key: string) {
    const data = { csrf: randomId() }
    this.saveBrowser(key, data)
    return data
  }

  rotateBrowser(previous: string, key: string) {
    const result = this.db.prepare('UPDATE browsers SET key=? WHERE key=?').run(key, previous)
    if (result.changes !== 1) throw new LoginError('SESSION_CHANGED')
  }

  activeGuest(id: number) {
    const row = this.db.prepare('SELECT id FROM users WHERE id=? AND eligible=1').get(id)
    return row ? this.user(id) : undefined
  }

  saveBrowser(key: string, state: BrowserState) {
    this.db
      .prepare('INSERT OR REPLACE INTO browsers(key,data,until) VALUES(?,?,?)')
      .run(key, JSON.stringify(state), Date.now() + 365 * 86400000)
  }

  user(id: number) {
    const row = this.db.prepare('SELECT id,email,stamps FROM users WHERE id=?').get(id)
    if (!row) throw new LoginError('SESSION_CHANGED')
    return {
      id: Number(row.id),
      email: row.email === null ? null : String(row.email),
      stamps: Number(row.stamps),
    }
  }

  // Never reopen a profile that has left guest mode.
  visitGuest(email: string): User {
    return this.transaction(() => {
      const row = this.db.prepare('SELECT id,eligible FROM users WHERE email=?').get(email)
      if (row && !row.eligible) throw new LoginError('RECOVERY_REQUIRED')
      this.db
        .prepare(
          `INSERT INTO users(email,eligible,stamps) VALUES(?,1,1)
        ON CONFLICT(email) DO UPDATE SET stamps=stamps+1`,
        )
        .run(email)
      return this.user(Number(this.db.prepare('SELECT id FROM users WHERE email=?').get(email)!.id))
    })
  }
}
