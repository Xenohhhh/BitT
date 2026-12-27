'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { spawnSync } = require('node:child_process')
const Database = require(path.resolve(__dirname, '../node_modules/better-sqlite3'))

const backendRoot = path.resolve(__dirname, '..')

function withLegacyDatabase(run) {
  const dataDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'bitt-legacy-db-'))
  const database = new Database(path.join(dataDirectory, 'bitt.db'))
  try {
    database.exec(`
      CREATE TABLE torrents (
        id TEXT PRIMARY KEY,
        engine_id INTEGER NOT NULL UNIQUE,
        name TEXT NOT NULL,
        torrent_path TEXT NOT NULL,
        save_path TEXT NOT NULL,
        info_hash_v1 TEXT,
        info_hash_v2 TEXT,
        desired_state TEXT NOT NULL DEFAULT 'paused'
          CHECK (desired_state IN ('paused', 'active')),
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
    `)
    database.prepare(`
      INSERT INTO torrents (
        id, engine_id, name, torrent_path, save_path, info_hash_v1,
        desired_state, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      'legacy-id', 7, 'Legacy torrent', 'legacy.torrent', 'downloads',
      'a'.repeat(40), 'paused', '2026-01-01T00:00:00.000Z',
      '2026-01-01T00:00:00.000Z',
    )
  } finally {
    database.close()
  }

  try {
    return run(dataDirectory)
  } finally {
    fs.rmSync(dataDirectory, { recursive: true, force: true, maxRetries: 5 })
  }
}

test('legacy schema migration preserves rows and adds nullable total size', () => withLegacyDatabase(dataDirectory => {
  const script = `
    const { db, closeDatabase } = require(${JSON.stringify(path.join(backendRoot, 'dist/database/connection.js'))});
    const repository = require(${JSON.stringify(path.join(backendRoot, 'dist/repositories/torrent.repository.js'))});
    const row = repository.findById('legacy-id');
    const columns = db.pragma('table_info(torrents)').map(column => column.name);
    process.stdout.write(JSON.stringify({ row, columns }));
    closeDatabase();
  `
  const result = spawnSync(process.execPath, ['-e', script], {
    cwd: dataDirectory,
    encoding: 'utf8',
    timeout: 20_000,
    windowsHide: true,
    env: { ...process.env, BITT_DATA_DIR: dataDirectory, NODE_ENV: 'test' },
  })

  assert.equal(result.status, 0, `Migration process failed:\n${result.stderr}`)
  const migrated = JSON.parse(result.stdout)
  assert.ok(migrated.columns.includes('total_size'))
  assert.equal(migrated.row.id, 'legacy-id')
  assert.equal(migrated.row.engine_id, 7)
  assert.equal(migrated.row.desired_state, 'paused')
  assert.equal(migrated.row.total_size, null)
}))
