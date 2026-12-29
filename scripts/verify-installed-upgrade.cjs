const assert = require('node:assert/strict')
const { execFileSync } = require('node:child_process')
const fs = require('node:fs/promises')
const http = require('node:http')
const os = require('node:os')
const path = require('node:path')
const { once } = require('node:events')
const { _electron: electron } = require('playwright-core')

const installers = {
  win32: /^Zipply-Setup-.*-x64\.exe$/i,
  linux: /^Zipply-.*-x86_64\.AppImage$/i,
  darwin: /^Zipply-mac-.*-universal\.zip$/i,
}

function selectInstaller(names, platform) {
  const pattern = installers[platform]
  assert.ok(pattern, 'Unsupported OS for release smoke test ' + platform)
  const matching = names.filter(name => pattern.test(name))
  assert.ok(matching.length <= 1, 'Multiple matching installers for ' + platform)
  return matching[0]
}

function execute(program, args, options = {}) {
  return execFileSync(program, args, { timeout: 120_000, encoding: 'utf8', ...options })
}

async function install(packageFile, location, platform, latest) {
  if (platform === 'win32') {
    // NSIS /D must be the last argument and expects an absolute path.
    execute(packageFile, ['/S', '/D=' + location], { windowsVerbatimArguments: true })
    return path.join(location, 'Zipply.exe')
  }
  await fs.rm(location, { recursive: true, force: true })
  await fs.mkdir(location)
  if (platform === 'darwin') {
    execute('/usr/bin/ditto', ['-x', '-k', packageFile, location])
    const bundle = path.join(location, 'Zipply.app')
    execute('/usr/bin/codesign', ['--verify', '--deep', '--strict', bundle])
    if (latest && !process.env.PREVIOUS_MAC_PACKAGE) execute('/usr/bin/xcrun', ['stapler', 'validate', bundle])
    return path.join(bundle, 'Contents', 'MacOS', 'Zipply')
  }
  // Exercise the released AppImage on an isolated runner without a FUSE mount.
  const portable = path.join(location, 'Zipply.AppImage')
  await fs.copyFile(packageFile, portable)
  await fs.chmod(portable, 0o755)
  execute(portable, ['--appimage-extract'], { cwd: location, stdio: 'ignore' })
  return path.join(location, 'squashfs-root', 'zipply')
}

function fakeAccount() {
  const auth = { starts: 0 }
  const server = http.createServer((request, response) => {
    request.resume()
    const send = (payload, status = 200) => {
      response.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(payload))
    }
    const route = request.url.split('?')[0]
    if (route === '/api/oauth/device/code' && request.method === 'POST') {
      auth.starts += 1
      return send({ device_code: 'ci-grant', user_code: 'CI00-TST0', verification_uri: 'about:blank', interval: 2 })
    }
    if (route === '/api/oauth/device/token' && request.method === 'POST') {
      return send({ access_token: 'ci-only-access', refresh_token: 'ci-only-refresh', expires_in: 3600 })
    }
    if (route === '/api/auth/me' && request.headers.authorization === 'Bearer ci-only-access') {
      return send({ id: 'release-upgrade-test', displayName: 'Release Test Account' })
    }
    if (route === '/api/code/models') return send({ data: [] })
    if (route === '/api/oauth/apps/zipply-code/update') return send({ autoDownload: false })
    if (route === '/api/auth/me/limits/history') return send({ days: [] })
    return send({}, 404)
  })
  return { auth, server }
}

async function inspect(executablePath, profile, origin, version, check) {
  const app = await electron.launch({
    executablePath,
    args: ['--user-data-dir=' + profile, ...(process.platform === 'linux' ? ['--password-store=gnome-libsecret'] : [])],
    env: { ...process.env, ZIPPLY_API_ORIGIN: origin, ZIPPLY_WEB_ORIGIN: origin, ZIPPLY_E2E_ROOT: profile },
    timeout: 60_000
  })
  try {
    assert.equal(await app.evaluate(({ app }) => app.getVersion()), version)
    const page = await app.firstWindow({ timeout: 60_000 })
    await page.waitForFunction(() => Boolean(window.api?.auth && window.api?.workspace))
    await check(page)
  } finally {
    await app.close()
  }
}

async function run(currentDir, latestVersion) {
  const platform = process.platform
  const candidate = selectInstaller(await fs.readdir(currentDir), platform)
  assert.ok(candidate, 'No candidate installer for ' + platform)
  const previous = JSON.parse(execute('gh', ['release', 'view', '--json', 'tagName,assets']))
  assert.notEqual(previous.tagName, 'v' + latestVersion, 'Candidate is already published')
  const baseline = selectInstaller(previous.assets.map(asset => asset.name), platform)
  if (platform !== 'darwin') assert.ok(baseline, 'No previous stable installer for ' + platform)
  const stage = await fs.mkdtemp(path.join(os.tmpdir(), 'zipply-release-upgrade-'))
  const profile = path.join(stage, 'profile')
  const location = path.join(stage, 'installed')
  const { auth, server } = fakeAccount()
  const chat = {
    id: 'release-upgrade-chat', title: 'Release upgrade check', createdAt: 1, updatedAt: 2,
    messages: [{ id: 'release-upgrade-message', role: 'user', content: 'Keep this chat after an upgrade.' }]
  }
  try {
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    const origin = 'http://127.0.0.1:' + server.address().port
    const appearance = { scale: 105, accent: '#23ac56' }
    const signIn = async page => {
      const state = await page.evaluate(() => window.api.auth.signInDevice())
      assert.equal(state.sessionStatus, 'authenticated')
      assert.equal(state.profile?.id, 'release-upgrade-test')
      assert.deepEqual(await page.evaluate(data => window.api.workspace.saveSession(data), chat), { success: true })
      const stored = await page.evaluate(value => window.api.storage.set('zipply_appearance_v1', JSON.stringify(value)), appearance)
      assert.equal(stored.ok, true)
      await page.evaluate(() => window.api.updates.setPreferences({ autoDownload: false, autoInstallOnQuit: false }))
    }
    if (platform === 'darwin' && process.env.PREVIOUS_MAC_PACKAGE) {
      const old = await install(process.env.PREVIOUS_MAC_PACKAGE, location, platform, false)
      await inspect(old, profile, origin, previous.tagName.slice(1), signIn)
    } else if (baseline) {
      execute('gh', ['release', 'download', previous.tagName, '--pattern', baseline, '--dir', stage])
      const old = await install(path.join(stage, baseline), location, platform, false)
      await inspect(old, profile, origin, previous.tagName.slice(1), signIn)
    } else {
      console.log('No signed macOS installer in the previous stable release. Running a first-install and restart check.')
    }
    const next = await install(path.resolve(currentDir, candidate), location, platform, true)
    if (!baseline && !process.env.PREVIOUS_MAC_PACKAGE) await inspect(next, profile, origin, latestVersion, signIn)
    await inspect(next, profile, origin, latestVersion, async page => {
      await page.waitForFunction(async () => {
        const state = await window.api.auth.getState()
        return state.sessionStatus === 'authenticated' && state.profile?.id === 'release-upgrade-test'
      })
      const saved = await page.evaluate(() => window.api.workspace.initializeSessions(null))
      const restored = saved.sessions.find(session => session.id === 'release-upgrade-chat')
      assert.deepEqual(restored?.messages, chat.messages)
      const stored = await page.evaluate(() => window.api.storage.get('zipply_appearance_v1'))
      assert.deepEqual(JSON.parse(stored.value), appearance)
      const updates = await page.evaluate(() => window.api.updates.getState())
      assert.equal(updates.currentVersion, latestVersion)
      assert.equal(updates.autoDownload, false)
      assert.equal(updates.autoInstallOnQuit, false)
      assert.equal(auth.starts, 1, 'The app requested a new login during the upgrade')
    })
  } finally {
    if (server.listening) {
      await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()))
    }
    await fs.rm(stage, { recursive: true, force: true })
  }
}

if (require.main === module) {
  run(process.argv[2], require('../package.json').releaseVersion).catch(error => {
    console.error(error)
    process.exitCode = 1
  })
}

module.exports = { selectInstaller }
