const { test } = require('node:test')
const assert = require('node:assert/strict')
const { buildSync } = require('esbuild')
const Module = require('node:module')
const path = require('node:path')

function load(file) {
  const built = buildSync({
    entryPoints: [file],
    bundle: true,
    platform: 'node',
    format: 'cjs',
    write: false,
    packages: 'external',
    loader: { '.svg': 'dataurl' }
  })
  const mod = new Module(path.resolve(file), module)
  mod.filename = path.resolve(file)
  mod.paths = module.paths
  mod._compile(built.outputFiles[0].text, mod.filename)
  return mod.exports
}

test('semver comparison ignores prereleases and detects newer stable releases', () => {
  const { compareVersions, isUpdateAvailable } = load('src/shared/updates.ts')
  assert.equal(compareVersions('v0.2.0', '0.1.0'), 1)
  assert.equal(compareVersions('0.1.0', '0.1.0'), 0)
  assert.equal(compareVersions('0.5.0-beta', '0.5.0'), -1)
  assert.equal(isUpdateAvailable('0.1.0', 'v0.1.1'), true)
  assert.equal(isUpdateAvailable('0.1.0', 'v0.5.0-beta'), false)
  assert.equal(isUpdateAvailable('0.2.0', 'v0.1.9'), false)
})

test('UpdateService checks Zipply OAuth update API, preserves releaseNotes & downloadUrl, and handles errors', async () => {
  const { UpdateService } = load('src/main/services/UpdateService.ts')
  const opened = []
  let mode = 'up-to-date'
  const seenUrls = []

  const service = new UpdateService({
    currentVersion: '0.1.0',
    isPackaged: false,
    platform: 'win32',
    openExternal: async (url) => { opened.push(url) },
    fetchFn: async (url) => {
      seenUrls.push(String(url))
      if (mode === 'up-to-date') {
        return Response.json({
          clientId: 'zipply-code',
          displayName: 'Zipply Code',
          latestVersion: '0.1.0',
          downloadUrl: 'https://zipply.my/download',
          releaseNotes: null,
          releaseImageUrls: [],
          hasUpdate: false
        })
      }
      if (mode === 'available') {
        return Response.json({
          clientId: 'zipply-code',
          displayName: 'Zipply Code 0.2.0',
          latestVersion: '0.2.0',
          downloadUrl: 'https://zipply.my/releases/0.2.0',
          downloadUrlWindows: 'https://zipply.my/releases/0.2.0/win.exe',
          downloadUrlLinux: 'https://zipply.my/releases/0.2.0/linux.AppImage',
          releaseNotes: 'Поддержка OAuth и динамических моделей.',
          releaseImageUrls: ['https://zipply.my/img/0.2.0.png', 'http://insecure.example/x.png'],
          hasUpdate: true
        })
      }
      throw new Error('offline')
    }
  })

  const upToDate = await service.checkForUpdates({ manual: true })
  assert.match(seenUrls[0], /^https:\/\/zipply\.my\/api\/oauth\/apps\/zipply-code\/update\?currentVersion=0\.1\.0&platform=win32&arch=[^&]+&channel=stable$/)
  assert.equal(upToDate.status, 'up-to-date')
  assert.equal(upToDate.releaseNotes, null)
  assert.deepEqual(upToDate.releaseImages, [])

  mode = 'available'
  const available = await service.checkForUpdates({ manual: true })
  assert.equal(available.status, 'available')
  assert.equal(available.latestVersion, '0.2.0')
  assert.equal(available.releaseUrl, 'https://zipply.my/releases/0.2.0')
  assert.equal(available.downloadUrl, null)
  assert.equal(available.releaseNotes, 'Поддержка OAuth и динамических моделей.')
  assert.deepEqual(available.releaseImages, ['https://zipply.my/img/0.2.0.png'])

  mode = 'error'
  const bgError = await service.checkForUpdates({ manual: false })
  assert.equal(bgError.status, 'available')

  const manualError = await service.checkForUpdates({ manual: true })
  assert.equal(manualError.status, 'error')

  await service.openDownloadPage()
  assert.deepEqual(opened, ['https://zipply.my/releases/0.2.0'])
})

const fs = require('node:fs/promises')
const os = require('node:os')
const { createHash } = require('node:crypto')
const { EventEmitter } = require('node:events')

async function fixture(t, options = {}) {
  const { UpdateService } = load('src/main/services/UpdateService.ts')
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'zipply-updater-'))
  t.after(() => fs.rm(dir, { recursive: true, force: true }))
  const data = Buffer.from('new package')
  const sha = createHash('sha256').update(data).digest('hex')
  const payload = {
    latestVersion: '0.2.8.5', hasUpdate: true,
    downloadUrlWindows: 'https://zipply.my/Setup.exe', sha256Windows: sha,
    downloadUrlLinuxAppimage: 'https://zipply.my/Zipply.AppImage', sha256LinuxAppimage: sha,
    downloadUrlLinuxDeb: 'https://zipply.my/zipply.deb', sha256LinuxDeb: sha,
    downloadUrlMac: 'https://zipply.my/Zipply-mac-0.2.8.5-universal.zip', sha256Mac: sha,
  }
  let downloads = 0
  const create = (override = {}) => {
    const service = new UpdateService({
      currentVersion: '0.2.8', isPackaged: true, userDataDir: dir,
      platform: 'win32', openExternal: async () => {},
      fetchFn: async url => {
        if (String(url).includes('/update?')) return Response.json(payload)
        downloads++
        return new Response(data, { headers: { 'content-length': String(data.length) } })
      },
      ...options, ...override,
    })
    service.setPreferences({ autoDownload: false })
    return service
  }
  return { create, data, dir, payload, downloads: () => downloads }
}

test('unpacked Windows builds open the verified installer on demand without visiting GitHub or silently replacing the app', async t => {
  const { create, dir, payload } = await fixture(t)
  payload.downloadUrl = 'https://github.com/AmnesiaCode888/Zipply/releases/tag/v0.2.8.5'
  const opened = []
  const service = create({
    executablePath: path.join(dir, 'win-unpacked', 'Zipply.exe'),
    openExternal: async () => assert.fail('unexpected browser navigation'),
    openPath: async file => { opened.push(file); return '' },
    spawnFn: () => assert.fail('no unattended installation for portable builds'),
    onQuitForInstall: () => assert.fail('portable app must not quit')
  })
  const state = await service.checkForUpdates()
  assert.equal(state.downloadUrl, payload.downloadUrlWindows)
  assert.equal(state.installMode, 'external')
  assert.equal(state.autoInstall, false)
  const ready = await service.downloadUpdate()
  assert.equal(ready.status, 'ready')
  await service.installOnQuitIfReady()
  assert.deepEqual(opened, [])
  assert.equal((await service.installAndRestart()).ok, true)
  assert.deepEqual(opened, [await fs.realpath(ready.downloadPath)])
})

test('Windows waits for the installer launch before quitting and omits restart on normal quit', async t => {
  const calls = []
  let fail = true
  const { create } = await fixture(t, {
    onQuitForInstall: () => calls.push('quit'),
    spawnFn: (_, args) => {
      calls.push(args)
      const child = new EventEmitter()
      child.unref = () => calls.push('launched')
      queueMicrotask(() => fail ? child.emit('error', Error('installer unavailable')) : child.emit('spawn'))
      return child
    },
  })
  const service = create()
  await service.checkForUpdates()
  await service.downloadUpdate()
  assert.equal((await service.installAndRestart()).ok, false)
  assert.equal(service.getState().status, 'ready')
  assert.deepEqual(calls, [['/S', '--force-run']])
  fail = false
  await service.installOnQuitIfReady()
  assert.deepEqual(calls, [['/S', '--force-run'], ['/S'], 'launched'])
})

test('verified installer survives an app restart and corruption forces another download', async t => {
  const { create, downloads } = await fixture(t)
  const service = create()
  await service.checkForUpdates()
  const ready = await service.downloadUpdate()
  assert.equal(ready.status, 'ready')
  const second = create()
  await second.checkForUpdates()
  assert.equal((await second.downloadUpdate()).downloadPath, ready.downloadPath)
  assert.equal(downloads(), 1)
  await fs.writeFile(ready.downloadPath, 'corrupt')
  const third = create()
  await third.checkForUpdates()
  assert.equal((await third.downloadUpdate()).status, 'ready')
  assert.equal(downloads(), 2)
})

test('AppImage replacement is atomic and relaunch is scheduled after quit', async t => {
  const calls = []
  const { create, dir, data } = await fixture(t, {
    platform: 'linux', relaunchAppImage: target => calls.push(target),
    onQuitForInstall: () => calls.push('quit'),
  })
  const target = path.join(dir, 'running.AppImage')
  await fs.writeFile(target, 'old')
  const service = create({ appImagePath: target })
  assert.equal((await service.checkForUpdates()).installMode, 'restart')
  await service.downloadUpdate()
  assert.equal((await service.installAndRestart()).ok, true)
  assert.deepEqual(await fs.readFile(target), data)
  assert.deepEqual(calls, [target, 'quit'])
  assert.deepEqual((await fs.readdir(dir)).sort(), ['running.AppImage', 'updates'])
})

test('DEB opens the system installer on request and does nothing on quit', async t => {
  const calls = []
  const { create } = await fixture(t, { platform: 'linux', linuxPackageManager: 'deb', appImagePath: '',
    openPath: async file => { calls.push(file); return '' },
  })
  const service = create()
  assert.equal((await service.checkForUpdates()).installMode, 'external')
  const ready = await service.downloadUpdate()
  await service.installOnQuitIfReady()
  assert.deepEqual(calls, [])
  assert.equal((await service.installAndRestart()).ok, true)
  assert.deepEqual(calls, [ready.downloadPath])
  assert.equal(service.getState().status, 'ready')
})

test('macOS stages the verified ZIP only when applying the update and defers the normal quit restart', async t => {
  const calls = []
  const { create, data } = await fixture(t, {
    platform: 'darwin', stageMacUpdate: async (file, version) => {
      assert.deepEqual(await fs.readFile(file), data)
      calls.push(['staged', version])
    }, restartMacUpdate: () => calls.push('restart'),
  })
  const service = create()
  assert.equal((await service.checkForUpdates()).installMode, 'restart')
  await service.downloadUpdate()
  assert.deepEqual(calls, [])
  service.setPreferences({ autoInstallOnQuit: false })
  await service.installOnQuitIfReady()
  assert.deepEqual(calls, [])
  assert.equal((await service.installAndRestart()).ok, true)
  assert.deepEqual(calls, [['staged', '0.2.8.5'], 'restart'])
  const second = create()
  await second.checkForUpdates()
  await second.downloadUpdate()
  await second.installOnQuitIfReady()
  assert.deepEqual(calls, [['staged', '0.2.8.5'], 'restart', ['staged', '0.2.8.5']])
})

test('GitHub fallback uses the latest eligible release, ignores unsigned files and chooses the installed package type', async t => {
  const { create } = await fixture(t)
  const service = create({ platform: 'linux', linuxPackageManager: 'deb', appImagePath: '', fetchFn: async url =>
    String(url).includes('/update?') ? new Response('', { status: 503 }) : Response.json([
      {tag_name:'v0.2.9', assets: []},
      {tag_name:'v1.0.0-beta.1', prerelease: true},
      {tag_name:'v0.3.0', assets: [
        {name:'file.deb', browser_download_url:'https://github.com/unverified.deb'},
        {name:'file.AppImage', browser_download_url:'https://github.com/valid.AppImage', digest:'sha256:'+'1'.repeat(64)},
        {name:'file.deb', browser_download_url:'https://github.com/valid.deb', digest:'sha256:'+'2'.repeat(64)},
      ]},
    ]) })
  const state = await service.checkForUpdates()
  assert.equal(state.latestVersion, '0.3.0')
  assert.equal(state.downloadUrl, 'https://github.com/valid.deb')
  assert.equal(state.installMode, 'external')
})

test('macOS updater serves only the verified local archive and tears down its loopback feed', async t => {
  const { stageMacUpdate } = load('src/main/services/macUpdate.ts')
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'zipply-mac-feed-'))
  t.after(() => fs.rm(dir, {recursive:true, force:true}))
  const file = path.join(dir,'update.zip')
  await fs.writeFile(file, 'local archive')
  const updater = new EventEmitter()
  let feed
  updater.setFeedURL = x => { feed = x.url }
  updater.checkForUpdates = () => {
    void (async () => {
      const wrong = await fetch(new URL('/other',feed))
      assert.equal(wrong.status,404)
      const metadata = await (await fetch(feed)).json()
      assert.equal(metadata.name,'0.2.8.5')
      assert.equal(await (await fetch(metadata.url)).text(),'local archive')
      updater.emit('update-downloaded')
    })().catch(error => updater.emit('error', error))
  }
  await stageMacUpdate(updater,file,'0.2.8.5')
  assert.match(feed,/^http:\/\/127\.0\.0\.1:/)
  await assert.rejects(() => fetch(feed))
})

function interruptedResponse(data, etag, offset) {
  return new Response(new ReadableStream({
    start(controller) { controller.enqueue(data.subarray(0, offset)) }
  }), { headers: { 'content-length': String(data.length), etag, 'accept-ranges': 'bytes' } })
}

async function pauseAtFirstProgress(service) {
  let paused
  const pause = state => {
    if (!paused && state.status === 'downloading' && state.downloadedBytes > 0) paused = service.pauseDownload()
  }
  service.on('state-changed', pause)
  try {
    assert.equal((await service.downloadUpdate()).status, 'paused')
    assert.ok(paused)
    return await paused
  } finally { service.removeListener('state-changed', pause) }
}

test('resumes a paused update after restart using the stored range and verifies the whole file', {timeout: 4000}, async t => {
  const { create, data, payload } = await fixture(t)
  const offset = data.length - 1
  const etag = '"release-001"'
  const requests = []
  const fetchFn = async (url, init) => {
    if (String(url).includes('/update?')) return Response.json(payload)
    const headers = new Headers(init.headers)
    requests.push([headers.get('range'), headers.get('if-range')])
    if (!headers.has('range')) return interruptedResponse(data, etag, offset)
    assert.equal(headers.get('range'), `bytes=${offset}-`)
    assert.equal(headers.get('if-range'), etag)
    return new Response(data.subarray(offset), {status:206, headers:{
      etag, 'content-range': `bytes ${offset}-${data.length-1}/${data.length}`
    }})
  }
  const first = create({ fetchFn })
  await first.checkForUpdates()
  const paused = await pauseAtFirstProgress(first)
  assert.equal(paused.downloadedBytes, offset)
  const restarted = create({ fetchFn })
  restarted.setPreferences({autoDownload:true})
  const restored = await restarted.checkForUpdates()
  assert.equal(restored.status, 'paused')
  assert.equal(restored.downloadedBytes, offset)
  assert.deepEqual(requests, [[null, null]])
  const ready = await restarted.downloadUpdate()
  assert.equal(ready.status, 'ready')
  assert.deepEqual(await fs.readFile(ready.downloadPath), data)
  assert.deepEqual(requests, [[null, null], [`bytes=${offset}-`, etag]])
  assert.deepEqual(await fs.readdir(path.dirname(ready.downloadPath)), [path.basename(ready.downloadPath)])
})

test('a truncated response can resume after the app restarts', { timeout: 4000 }, async t => {
  const { create, data, payload } = await fixture(t)
  const offset = 4
  const etag = '"release-001"'
  const first = create({
    fetchFn: async url => String(url).includes('/update?')
      ? Response.json(payload)
      : new Response(data.subarray(0, offset), { headers: { etag, 'content-length': String(data.length) } })
  })
  await first.checkForUpdates()
  const interrupted = await first.downloadUpdate()
  assert.equal(interrupted.status, 'error')
  assert.equal(interrupted.downloadedBytes, offset)

  const restarted = create({
    fetchFn: async (url, init) => {
      if (String(url).includes('/update?')) return Response.json(payload)
      const headers = new Headers(init.headers)
      assert.equal(headers.get('range'), `bytes=${offset}-`)
      assert.equal(headers.get('if-range'), etag)
      return new Response(data.subarray(offset), {
        status: 206,
        headers: { etag, 'content-range': `bytes ${offset}-${data.length - 1}/${data.length}` }
      })
    }
  })
  await restarted.checkForUpdates()
  const ready = await restarted.downloadUpdate()
  assert.equal(ready.status, 'ready')
  assert.deepEqual(await fs.readFile(ready.downloadPath), data)
})

test('If-Range returning a replacement body discards old bytes', {timeout:4000}, async t => {
  const { create, data, payload } = await fixture(t)
  let calls = 0
  const service = create({ fetchFn: async (url, init) => {
    if (String(url).includes('/update?')) return Response.json(payload)
    calls++
    if (calls === 1) return interruptedResponse(Buffer.alloc(data.length, 'x'), '"old"', 3)
    assert.equal(new Headers(init.headers).get('if-range'), '"old"')
    return new Response(data, { headers:{etag:'"new"'} })
  }})
  await service.checkForUpdates()
  await pauseAtFirstProgress(service)
  const ready = await service.downloadUpdate()
  assert.equal(ready.status, 'ready')
  assert.deepEqual(await fs.readFile(ready.downloadPath), data)
  assert.equal(calls, 2)
})

test('range with changed validator restarts and a bad final checksum can never become ready', {timeout:4000}, async t => {
  const { create, data, payload } = await fixture(t)
  const requests = []
  const service = create({ fetchFn: async (url, init) => {
    if (String(url).includes('/update?')) return Response.json(payload)
    const range = new Headers(init.headers).get('range')
    requests.push(range)
    if (requests.length === 1) return interruptedResponse(data, '"expected"', 3)
    if (requests.length === 2) {
      return new Response(data.subarray(3), {status:206,headers:{
        etag:'"different"', 'content-range':`bytes 3-${data.length-1}/${data.length}`
      }})
    }
    return new Response(Buffer.alloc(data.length, 'x'), {headers:{etag:'"different"'}})
  }})
  await service.checkForUpdates()
  await pauseAtFirstProgress(service)
  const failed = await service.downloadUpdate()
  assert.equal(failed.status, 'error')
  assert.match(failed.error, /Контрольная сумма/)
  assert.equal(failed.downloadPath, null)
  assert.deepEqual(requests, [null, 'bytes=3-', null])
})

test('GitHub selects an older compatible package before a newer foreign architecture or package type', async t => {
  const { create } = await fixture(t)
  const asset = name => ({name, browser_download_url:'https://github.com/releases/'+name, digest:'sha256:'+'1'.repeat(64)})
  const service = create({ platform:'linux', arch:'arm64', linuxPackageManager:'deb', appImagePath:'',
    fetchFn: async url => String(url).includes('/update?') ? new Response('', {status:503}) : Response.json([
      {tag_name:'v0.3.2', assets:[asset('pkg-amd64.deb'), asset('pkg-arm64.AppImage')]},
      {tag_name:'v0.3.1', assets:[asset('pkg-aarch64.deb')]},
    ])
  })
  const ready = await service.checkForUpdates()
  assert.equal(ready.latestVersion, '0.3.1')
  assert.equal(ready.downloadUrl, 'https://github.com/releases/pkg-aarch64.deb')
})

test('offline checks retain ready state and the last successful check time', async t => {
  const opened = []
  const { create, data, payload } = await fixture(t)
  let offline = false
  const service = create({ platform:'linux', linuxPackageManager:'deb', appImagePath:'',
    openPath:async file => {opened.push(file);return ''},
    fetchFn:async url => {
      if (offline) throw Error('offline')
      return String(url).includes('/update?') ? Response.json(payload) : new Response(data)
    }
  })
  const available = await service.checkForUpdates()
  assert.ok(available.checkedAt)
  const ready = await service.downloadUpdate()
  offline = true
  const checking = service.checkForUpdates({manual:true})
  assert.equal(service.getState().status,'ready')
  const checked = await checking
  assert.equal(checked.status,'ready')
  assert.equal(checked.checkedAt,available.checkedAt)
  assert.ok(checked.checkError)
  assert.equal(checked.downloadPath,ready.downloadPath)
  assert.equal((await service.installAndRestart()).ok,true)
  assert.deepEqual(opened,[ready.downloadPath])
})
