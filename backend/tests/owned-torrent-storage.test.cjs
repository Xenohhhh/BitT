'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs/promises')
const os = require('node:os')
const path = require('node:path')
const storage = require('../dist/services/owned-torrent-storage.service.js')

const OWNER_MARKER = '.bitt-storage-owner'

async function makeOwnedRoot(t) {
  const parent = await fs.mkdtemp(path.join(os.tmpdir(), 'bitt-owned-files-'))
  const root = path.join(parent, 'isolated')
  const token = 'test-owner-token'
  await fs.mkdir(root)
  await fs.writeFile(path.join(root, OWNER_MARKER), token, { flag: 'wx' })
  t.after(() => fs.rm(parent, { recursive: true, force: true }))
  return { parent, root, token }
}

test('deletes only manifest files in nested folders and leaves unrelated files intact', async t => {
  const { root, token } = await makeOwnedRoot(t)
  await fs.mkdir(path.join(root, 'release', 'nested'), { recursive: true })
  await fs.writeFile(path.join(root, 'release', 'nested', 'payload.bin'), 'payload')
  await fs.writeFile(path.join(root, 'notes.txt'), 'unrelated')

  await storage.deleteOwnedTorrentFiles(root, token, JSON.stringify(['release/nested/payload.bin']))

  await assert.rejects(fs.access(path.join(root, 'release', 'nested', 'payload.bin')))
  assert.equal(await fs.readFile(path.join(root, 'notes.txt'), 'utf8'), 'unrelated')
})

test('accepts normalized nested manifest paths with spaces and safely deletes only those files', async t => {
  const { root, token } = await makeOwnedRoot(t)
  const manifestPaths = [
    'QA Multi File Release/disc one/nested folder/alpha payload.bin',
    'QA Multi File Release/disc two/deeply nested/beta payload with spaces.dat',
  ]
  const manifest = storage.serializeOwnedManifest(manifestPaths.map(filePath => ({ path: filePath })))
  assert.deepEqual(JSON.parse(manifest), manifestPaths)

  for (const [index, filePath] of manifestPaths.entries()) {
    const fullPath = path.join(root, ...filePath.split('/'))
    await fs.mkdir(path.dirname(fullPath), { recursive: true })
    await fs.writeFile(fullPath, `payload ${index}`)
  }
  const unrelatedPath = path.join(root, 'user note.txt')
  await fs.writeFile(unrelatedPath, 'preserve this file')

  await storage.deleteOwnedTorrentFiles(root, token, manifest)

  for (const filePath of manifestPaths) {
    await assert.rejects(fs.access(path.join(root, ...filePath.split('/'))))
  }
  assert.equal(await fs.readFile(unrelatedPath, 'utf8'), 'preserve this file')
  assert.equal(await fs.readFile(path.join(root, OWNER_MARKER), 'utf8'), token)
})

test('missing and partially downloaded manifest files are safe to remove', async t => {
  const { root, token } = await makeOwnedRoot(t)
  await fs.mkdir(path.join(root, 'disc-1'), { recursive: true })
  await fs.writeFile(path.join(root, 'disc-1', 'present.bin'), 'partial data')

  await storage.deleteOwnedTorrentFiles(root, token, JSON.stringify([
    'disc-1/present.bin',
    'disc-2/missing.bin',
  ]))

  await assert.rejects(fs.access(path.join(root, 'disc-1', 'present.bin')))
})

test('refuses traversal, absolute, drive, UNC, invalid Windows, and conflicting paths', async t => {
  const { root, token } = await makeOwnedRoot(t)
  const outside = path.join(path.dirname(root), 'outside.txt')
  await fs.writeFile(outside, 'keep')

  for (const badPath of [
    '../outside.txt',
    '/outside.txt',
    'C:/outside.txt',
    '//server/share/file.bin',
    'folder/CON.txt',
    'folder/name.',
  ]) {
    await assert.rejects(
      storage.deleteOwnedTorrentFiles(root, token, JSON.stringify([badPath])),
      /Unsafe torrent file path/,
      badPath,
    )
  }

  await assert.rejects(
    storage.deleteOwnedTorrentFiles(root, token, JSON.stringify(['x', 'x/child'])),
    /conflicting paths/,
  )
  assert.equal(await fs.readFile(outside, 'utf8'), 'keep')
})

test('rejects ownership-token mismatch without touching files', async t => {
  const { root } = await makeOwnedRoot(t)
  await fs.writeFile(path.join(root, 'payload.bin'), 'keep')

  await assert.rejects(
    storage.deleteOwnedTorrentFiles(root, 'wrong-token', JSON.stringify(['payload.bin'])),
    /token does not match/,
  )
  assert.equal(await fs.readFile(path.join(root, 'payload.bin'), 'utf8'), 'keep')
})

test('rejects symlink or reparse-point escapes without touching external targets', async t => {
  const { parent, root, token } = await makeOwnedRoot(t)
  const outside = path.join(parent, 'outside')
  await fs.mkdir(outside)
  await fs.writeFile(path.join(outside, 'secret.bin'), 'keep')

  try {
    await fs.symlink(outside, path.join(root, 'redirect'), 'junction')
  } catch (error) {
    if (['EPERM', 'EACCES', 'ENOTSUP'].includes(error.code)) {
      t.skip(`Symlink creation unavailable: ${error.code}`)
      return
    }
    throw error
  }

  await assert.rejects(
    storage.deleteOwnedTorrentFiles(root, token, JSON.stringify(['redirect/secret.bin'])),
    /link/,
  )
  assert.equal(await fs.readFile(path.join(outside, 'secret.bin'), 'utf8'), 'keep')
})

test('missing or malformed ownership metadata never authorizes deletion', async t => {
  const { root, token } = await makeOwnedRoot(t)
  await fs.writeFile(path.join(root, 'payload.bin'), 'keep')

  await assert.rejects(storage.deleteOwnedTorrentFiles(root, token, '{broken'))
  await assert.rejects(storage.deleteOwnedTorrentFiles(root, token, JSON.stringify([OWNER_MARKER])))
  assert.equal(await fs.readFile(path.join(root, 'payload.bin'), 'utf8'), 'keep')
})
