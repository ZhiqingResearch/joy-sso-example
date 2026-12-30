import assert from 'node:assert/strict'
import { mkdtempSync, rmdirSync, unlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { StoreService } from '../dist/modules/auth/store.service.js'
import { digest } from '../dist/modules/auth/types.js'

test('upgrading a previous database preserves bindings and stamps and invalidates unbound attempts', (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'folio-upgrade-'))
  const database = join(directory, 'demo.sqlite')
  const cfg = {
    database,
    joy: { clientId: 'test', issuer: 'https://issuer.example.com' },
    callback: 'https://folio.example.com/auth/joy/callback',
  }
  const old = new DatabaseSync(database)
  old.exec(`
    CREATE TABLE pending_signins (
      state_hash TEXT PRIMARY KEY, browser TEXT UNIQUE NOT NULL REFERENCES browsers(key) ON DELETE CASCADE,
      nonce TEXT NOT NULL, verifier TEXT NOT NULL, silent INTEGER NOT NULL, version INTEGER NOT NULL,
      deadline INTEGER NOT NULL
    );
    CREATE TABLE browsers (key TEXT PRIMARY KEY, data TEXT NOT NULL, until INTEGER NOT NULL);
    INSERT INTO browsers VALUES ('browser','{"csrf":"test","version":2}',9000000000000),
      ('guest','{"guestId":12}',9000000000000);
    INSERT INTO pending_signins VALUES ('obsolete','browser','nonce','verifier',0,2,9000000000000);
    CREATE TABLE users (id INTEGER PRIMARY KEY, email TEXT UNIQUE, stamps INTEGER NOT NULL,eligible INTEGER NOT NULL);
    INSERT INTO users VALUES (42,NULL,7,0);
    CREATE TABLE joy_identities (app TEXT NOT NULL, iss TEXT NOT NULL, sub TEXT NOT NULL,
      account INTEGER NOT NULL UNIQUE REFERENCES users(id), PRIMARY KEY(app,iss,sub));
    INSERT INTO joy_identities VALUES ('test','https://issuer.example.com','person',42);
  `)
  old.close()
  let store = new StoreService(cfg)
  t.after(() => {
    store.onModuleDestroy()
    unlinkSync(database)
    rmdirSync(directory)
  })
  assert.equal(store.readBrowser('guest'), undefined)
  assert.equal(store.requireBrowser('browser').version, 2)
  assert.equal(store.db.prepare('SELECT COUNT(*) n FROM pending_signins').get().n, 0)
  assert.equal(store.matchAccount('person', undefined, true), 42)
  assert.equal(store.user(42).stamps, 7)
  const first = store.issue('browser', 'manual')
  const second = store.issue('browser', 'silent')
  store.onModuleDestroy()
  store = new StoreService(cfg)
  for (const { state } of [first, second]) {
    assert.equal(
      store.db.prepare('SELECT client_id FROM pending_signins WHERE state_hash=?').get(digest(state))
        .client_id,
      'test',
    )
    assert.equal(store.consume('browser', state).redirectUri, cfg.callback)
  }
})
