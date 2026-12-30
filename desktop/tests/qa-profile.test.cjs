'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { configureQaProfile, resolveBackendDataDirectory } = require('../dist/services/qa-profile.js')

function makeApp(normalUserData, calls = []) {
  const paths = {
    userData: normalUserData,
    appData: path.dirname(normalUserData),
    sessionData: normalUserData,
  }
  return {
    calls,
    getPath(name) { return paths[name] },
    setPath(name, value) {
      calls.push(`set:${name}`)
      paths[name] = value
    },
  }
}

function withTempDirectory(run) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bitt-profile-test-'))
  try {
    run(root)
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
}

test('valid QA profile sets userData and sessionData, and can be reused on restart', () => {
  withTempDirectory((root) => {
    const profile = path.join(root, 'profile')
    fs.mkdirSync(profile)
    const app = makeApp(path.join(root, 'normal', 'userData'))
    const args = [`--bitt-qa-profile=${profile}`]

    assert.equal(configureQaProfile(app, args), profile)
    assert.deepEqual(app.calls, ['set:userData', 'set:sessionData'])
    assert.equal(app.getPath('userData'), profile)
    assert.equal(app.getPath('sessionData'), path.join(profile, 'session-data'))
    assert.equal(fs.readFileSync(path.join(profile, '.bitt-qa-profile'), 'utf8'), 'BitT dedicated QA profile v1\n')

    const restartedApp = makeApp(path.join(root, 'normal', 'userData'))
    assert.equal(configureQaProfile(restartedApp, args), profile)
    assert.equal(restartedApp.getPath('userData'), profile)
  })
})

test('profile setup is synchronous and main startup orders it before lock and backend', () => {
  withTempDirectory((root) => {
    const profile = path.join(root, 'profile')
    fs.mkdirSync(profile)
    const order = []
    const app = makeApp(path.join(root, 'normal', 'userData'), order)
    configureQaProfile(app, [`--bitt-qa-profile=${profile}`])
    order.push('lock')
    order.push('backend')
    assert.deepEqual(order, ['set:userData', 'set:sessionData', 'lock', 'backend'])
  })

  const mainSource = fs.readFileSync(path.resolve(__dirname, '../dist/main.js'), 'utf8')
  assert.ok(mainSource.indexOf('configureQaProfile(app') < mainSource.indexOf('app.requestSingleInstanceLock()'))
  assert.ok(mainSource.indexOf('app.requestSingleInstanceLock()') < mainSource.indexOf('await (0, backend_manager_1.startBackend)()'))
})

test('rejects relative paths, filesystem roots, and normal data directory overlap', () => {
  withTempDirectory((root) => {
    const app = makeApp(path.join(root, 'normal', 'userData'))
    assert.equal(configureQaProfile(app, []), undefined)
    assert.throws(() => configureQaProfile(app, ['--bitt-qa-profile']), /absolute-path/)
    assert.throws(() => configureQaProfile(app, ['--bitt-qa-profile=relative']), /absolute directory path/)
    assert.throws(() => configureQaProfile(app, [`--bitt-qa-profile=${path.parse(root).root}`]), /filesystem root/)
    const profile = path.join(root, 'normal', 'userData', 'qa')
    fs.mkdirSync(profile, { recursive: true })
    assert.throws(() => configureQaProfile(app, [`--bitt-qa-profile=${profile}`]), /must not overlap/)
    assert.deepEqual(app.calls, [])

    const developmentData = path.join(root, 'repository', 'backend', 'data')
    const developmentQaProfile = path.join(root, 'repository', 'backend', 'data', 'qa')
    fs.mkdirSync(developmentQaProfile, { recursive: true })
    assert.throws(
      () => configureQaProfile(makeApp(path.join(root, 'normal', 'userData')), [`--bitt-qa-profile=${developmentQaProfile}`], [developmentData]),
      /must not overlap/,
    )
  })
})

test('rejects non-dedicated and redirected profile directories', () => {
  withTempDirectory((root) => {
    const normal = path.join(root, 'normal', 'userData')
    const nonEmpty = path.join(root, 'non-empty')
    fs.mkdirSync(nonEmpty)
    fs.writeFileSync(path.join(nonEmpty, 'unrelated.txt'), 'keep')
    assert.throws(() => configureQaProfile(makeApp(normal), [`--bitt-qa-profile=${nonEmpty}`]), /not empty/)

    const actual = path.join(root, 'actual')
    const redirected = path.join(root, 'redirected')
    fs.mkdirSync(actual)
    try {
      fs.symlinkSync(actual, redirected, process.platform === 'win32' ? 'junction' : 'dir')
    } catch (error) {
      if (process.platform === 'win32') return tSkipSymlink(error)
      throw error
    }
    const redirectedProfile = path.join(redirected, 'profile')
    fs.mkdirSync(path.join(actual, 'profile'))
    assert.throws(() => configureQaProfile(makeApp(normal), [`--bitt-qa-profile=${redirectedProfile}`]), /symbolic link or junction/)

    const profileWithDanglingData = path.join(root, 'profile-with-dangling-data')
    fs.mkdirSync(profileWithDanglingData)
    fs.writeFileSync(path.join(profileWithDanglingData, '.bitt-qa-profile'), 'BitT dedicated QA profile v1\n')
    fs.symlinkSync(path.join(root, 'missing-target'), path.join(profileWithDanglingData, 'data'), process.platform === 'win32' ? 'junction' : 'dir')
    assert.throws(() => configureQaProfile(makeApp(normal), [`--bitt-qa-profile=${profileWithDanglingData}`]), /data path must be an ordinary directory/)
  })
})

function tSkipSymlink(error) {
  assert.fail(`Could not create a junction for the redirected-path regression: ${error.message}`)
}

test('default packaged and development backend data paths remain unchanged', () => {
  const userDataPath = path.join(os.tmpdir(), 'normal-user-data')
  const developmentDataPath = path.join(os.tmpdir(), 'repository', 'backend', 'data')
  assert.equal(resolveBackendDataDirectory({ isPackaged: true, userDataPath, developmentDataPath }), path.join(userDataPath, 'data'))
  assert.equal(resolveBackendDataDirectory({ isPackaged: false, userDataPath, developmentDataPath }), developmentDataPath)
  assert.equal(resolveBackendDataDirectory({ isPackaged: false, userDataPath, developmentDataPath, qaDataDirectory: 'relative-qa-data' }), path.resolve('relative-qa-data'))
})

test('backend uses only the selected QA profile data directory and profile can be reused', () => {
  const profile = path.join(os.tmpdir(), 'bitt-qa-profile-reused')
  assert.equal(resolveBackendDataDirectory({ isPackaged: true, userDataPath: profile, developmentDataPath: '', qaProfilePath: profile }), path.join(profile, 'data'))
  assert.equal(resolveBackendDataDirectory({ isPackaged: false, userDataPath: profile, developmentDataPath: 'dev-data', qaDataDirectory: 'existing-dev-qa-data', qaProfilePath: profile }), path.join(profile, 'data'))
})

test('a profile validation failure cannot resolve to production data', () => {
  withTempDirectory((root) => {
    const normal = path.join(root, 'normal', 'userData')
    const occupied = path.join(root, 'occupied')
    fs.mkdirSync(occupied)
    fs.writeFileSync(path.join(occupied, 'unrelated.txt'), 'preserve')
    const app = makeApp(normal)
    assert.throws(() => configureQaProfile(app, [`--bitt-qa-profile=${occupied}`]), /not empty/)
    assert.deepEqual(app.calls, [])
    assert.equal(app.getPath('userData'), normal)
  })
})
