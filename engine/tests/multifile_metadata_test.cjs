'use strict'

const assert = require('node:assert/strict')
const crypto = require('node:crypto')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { spawnSync } = require('node:child_process')

function bencode(value) {
  if (Buffer.isBuffer(value)) return Buffer.concat([Buffer.from(`${value.length}:`), value])
  if (typeof value === 'string') return bencode(Buffer.from(value))
  if (Number.isSafeInteger(value)) return Buffer.from(`i${value}e`)
  if (Array.isArray(value)) return Buffer.concat([Buffer.from('l'), ...value.map(bencode), Buffer.from('e')])
  const keys = Object.keys(value).sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b)))
  return Buffer.concat([Buffer.from('d'), ...keys.flatMap(key => [bencode(key), bencode(value[key])]), Buffer.from('e')])
}

assert.ok(process.argv[2], 'Usage: node multifile_metadata_test.cjs <metadata_test.exe>')
const metadataExecutable = path.resolve(process.argv[2])
const tempDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'bitt-multifile-metadata-'))

try {
  const torrentName = 'QA Multi File Release'
  const sourceFiles = [
    { path: ['disc one', 'nested folder', 'alpha payload.bin'], size: 19001, seed: 17 },
    { path: ['disc two', 'deeply nested', 'beta payload with spaces.dat'], size: 27013, seed: 91 },
    { path: ['notes folder', 'gamma notes.txt'], size: 3077, seed: 143 },
  ].map(file => {
    const payload = Buffer.alloc(file.size)
    for (let i = 0; i < payload.length; i++) payload[i] = (i * 29 + file.seed) & 255
    return { ...file, payload }
  })

  const pieceLength = 16 * 1024
  const torrentPayload = Buffer.concat(sourceFiles.map(file => file.payload))
  const pieces = []
  for (let offset = 0; offset < torrentPayload.length; offset += pieceLength) {
    pieces.push(crypto.createHash('sha1').update(torrentPayload.subarray(offset, offset + pieceLength)).digest())
  }
  const info = {
    files: sourceFiles.map(file => ({ length: file.size, path: file.path })),
    name: torrentName,
    'piece length': pieceLength,
    pieces: Buffer.concat(pieces),
  }
  const torrentPath = path.join(tempDirectory, 'generated-multifile.torrent')
  fs.writeFileSync(torrentPath, bencode({ info }))

  const result = spawnSync(metadataExecutable, [torrentPath], {
    encoding: 'utf8',
    timeout: 10000,
    windowsHide: true,
  })
  assert.ifError(result.error)
  assert.equal(result.status, 0, `metadata_test failed: ${result.stderr || result.stdout}`)

  const inspected = JSON.parse(result.stdout)
  assert.equal(inspected.success, true)
  assert.equal(inspected.metadata.fileCount, sourceFiles.length)
  assert.equal(inspected.metadata.totalSize, String(sourceFiles.reduce((sum, file) => sum + file.size, 0)))
  const expectedPaths = sourceFiles.map(file => [torrentName, ...file.path].join('/'))
  assert.deepEqual(inspected.metadata.files.map(file => file.path), expectedPaths)
  assert.ok(inspected.metadata.files.every(file => !file.path.includes('\\')))
  assert.deepEqual(inspected.metadata.files.map(file => file.size), sourceFiles.map(file => String(file.size)))
  console.log(`Verified ${expectedPaths.length} generated nested file paths against libtorrent storage metadata`)
} finally {
  fs.rmSync(tempDirectory, { recursive: true, force: true })
}
