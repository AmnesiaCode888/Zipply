const { test } = require('node:test')
const assert = require('node:assert/strict')
const { buildSync } = require('esbuild')
const Module = require('node:module')
const path = require('node:path')
const fs = require('node:fs/promises')
const os = require('node:os')
const crypto = require('node:crypto')

function load(file) {
  const result = buildSync({
    entryPoints: [file],
    bundle: true,
    platform: 'node',
    format: 'cjs',
    write: false,
    packages: 'external'
  })
  const mod = new Module(path.resolve(file), module)
  mod.filename = path.resolve(file)
  mod.paths = module.paths
  mod._compile(result.outputFiles[0].text, mod.filename)
  return mod.exports
}

test('appStatus DTO normalization strips unsafe CTA URLs and preserves maintenance state', () => {
  const { normalizeAppStatusDto, formatEtaCountdown } = load('src/shared/appStatus.ts')
  const now = Date.now()
  const parsed = normalizeAppStatusDto({
    mode: 'maintenance',
    blockRequests: true,
    title: 'Плановые работы',
    message: 'Обновляем серверы',
    etaAt: now + 35 * 60_000,
    services: [{ id: 'api', label: 'API', status: 'maintenance' }],
    announcements: [
      { id: 'a1', severity: 'warning', title: 'Bad CTA', body: 'x', ctaLabel: 'Open', ctaUrl: 'javascript:alert(1)' },
      { id: 'a2', severity: 'info', title: 'Good CTA', body: 'y', ctaLabel: 'Site', ctaUrl: 'https://zipply.my' }
    ]
  }, now)
  assert.equal(parsed.mode, 'maintenance')
  assert.equal(parsed.blockRequests, true)
  assert.equal(parsed.announcements[0].ctaUrl, undefined)
  assert.equal(parsed.announcements[1].ctaUrl, 'https://zipply.my/')
  assert.match(formatEtaCountdown(parsed.etaAt, now), /35 мин/)
})

test('AppStatusService falls back across URLs and reports maintenance snapshot', async () => {
  const { AppStatusService } = load('src/main/services/AppStatusService.ts')
  const seen = []
  const service = new AppStatusService({
    currentVersion: '0.2.3-beta.1',
    getChannel: () => 'beta',
    statusApiUrls: ['https://api.zipply.my/api/app/status', 'https://zipply.my/api/app/status'],
    fetchFn: async (url) => {
      seen.push(String(url))
      if (String(url).startsWith('https://api.zipply.my')) throw new Error('offline')
      return Response.json({
        mode: 'degraded',
        blockRequests: false,
        title: 'Медленные ответы',
        services: [{ id: 'api', label: 'API', status: 'degraded' }],
        announcements: []
      })
    }
  })
  const state = await service.refresh()
  assert.equal(seen.length, 2)
  assert.equal(state.reachable, true)
  assert.equal(state.mode, 'degraded')
  assert.equal(state.title, 'Медленные ответы')
})

test('failed or malformed status checks leave the last confirmed maintenance in place until recovery', async () => {
  const { AppStatusService } = load('src/main/services/AppStatusService.ts')
  const { statusWarning } = load('src/shared/appStatus.ts')
  const responses = [
    new Response(null, {status:503}),
    Response.json({mode:'maintenance',blockRequests:true,updatedAt:123,title:'Плановые работы'}),
    new Response(null, {status:503}),
    Response.json({mode:'unknown'}),
    Response.json({mode:'maintenance'}),
    Response.json({mode:'operational',updatedAt:456})
  ]
  const service = new AppStatusService({
    currentVersion:'1.0.0', statusApiUrls:['https://example.test/status'], fetchFn:async () => responses.shift()
  })
  assert.equal(service.getState().reachable,false)
  assert.equal(service.getState().attemptedAt,null)
  assert.match(statusWarning(service.getState()), /Проверяем/)
  const first = await service.refresh()
  assert.equal(first.checkedAt,null)
  assert.ok(first.attemptedAt)
  assert.equal(first.error,'HTTP 503')
  assert.match(statusWarning(first), /Не удалось получить/)
  const confirmed = await service.refresh()
  assert.ok(confirmed.checkedAt)
  assert.equal(confirmed.attemptedAt,confirmed.checkedAt)
  for (let i=0; i<3; i++) {
    const stale = await service.refresh()
    assert.equal(stale.reachable,false)
    assert.equal(stale.checkedAt,confirmed.checkedAt)
    assert.ok(stale.attemptedAt >= stale.checkedAt)
    assert.equal(stale.updatedAt,123)
    assert.equal(stale.mode,'maintenance')
    assert.equal(stale.blockRequests,true)
    assert.match(statusWarning(stale), /Данные на/)
  }
  const recovered = await service.refresh()
  assert.equal(recovered.reachable,true)
  assert.equal(recovered.error,null)
  assert.equal(recovered.blockRequests,false)
  assert.equal(recovered.updatedAt,456)
  assert.equal(statusWarning(recovered),'')
})

test('old channel cannot overwrite new status or announce a release after concurrent refreshes', async () => {
  const { AppStatusService } = load('src/main/services/AppStatusService.ts')
  let channel = 'stable'
  const pending = [], releases = [], changes = []
  const service = new AppStatusService({
    currentVersion:'1.0.0', getChannel:() => channel, onRelease:v => releases.push(v),
    statusApiUrls:['https://example.test/status'],
    fetchFn:url => new Promise(resolve => pending.push({channel:new URL(url).searchParams.get('channel'),resolve}))
  })
  service.on('state-changed', state => changes.push(state.mode))
  const old = service.refresh()
  const same = service.refresh()
  channel = 'beta'
  const latest = service.refresh()
  assert.deepEqual(pending.map(x => x.channel),['stable','beta'])
  pending[1].resolve(Response.json({mode:'degraded',update:{latestVersion:'2.0.0-beta',updatedAtUtc:'today'}}))
  await latest
  pending[0].resolve(Response.json({mode:'operational',update:{latestVersion:'1.0.1',updatedAtUtc:'yesterday'}}))
  for (const state of await Promise.all([old,same])) assert.equal(state.mode,'degraded')
  assert.deepEqual(changes,['degraded'])
  assert.deepEqual(releases,['2.0.0-beta'])
})

test('a channel change during a failed poll starts a fresh check even without a second caller', async () => {
  const { AppStatusService } = load('src/main/services/AppStatusService.ts')
  let channel = 'stable'
  const service = new AppStatusService({
    currentVersion:'1.0.0', getChannel:() => channel, statusApiUrls:['https://example.test/status'],
    fetchFn:async url => {
      if (new URL(url).searchParams.get('channel') === 'beta') return Response.json({mode:'degraded'})
      channel = 'beta'
      return new Response(null,{status:503})
    }
  })
  assert.equal((await service.refresh()).mode,'degraded')
})

test('UpdateService supports beta channel from backend, verifies SHA-256, rejects bad hashes, and installs silently', async () => {
  const { UpdateService } = load('src/main/services/UpdateService.ts')
  const { compareVersions, isUpdateAvailable } = load('src/shared/updates.ts')
  assert.equal(compareVersions('0.2.3-beta.1', '0.2.2'), 1)
  assert.equal(compareVersions('0.2.2.1', '0.2.2'), 1)
  assert.equal(isUpdateAvailable('0.2.2', '0.2.3-beta.1', 'stable'), false)
  assert.equal(isUpdateAvailable('0.2.2', '0.2.3-beta.1', 'beta'), true)

  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'zipply-update-'))
  try {
    const payloadBytes = Buffer.from('MZ-fake-nsis-installer-payload')
    const validSha = crypto.createHash('sha256').update(payloadBytes).digest('hex')
    let spawned = null
    let quitCalled = false
    let serveCorrupt = false

    const service = new UpdateService({
      currentVersion: '0.2.2',
      isPackaged: true,
      platform: 'win32',
      userDataDir: dir,
      updateApiUrl: 'https://api.zipply.my/api/oauth/apps/zipply-code/update',
      openExternal: async () => {},
      onQuitForInstall: () => { quitCalled = true },
      spawnFn: (cmd, args, opts) => {
        spawned = { cmd, args, opts }
        const child = new (require('node:events').EventEmitter)()
        child.unref = () => {}
        queueMicrotask(() => child.emit('spawn'))
        return child
      },
      fetchFn: async (url) => {
        const s = String(url)
        if (s.includes('/api/oauth/apps/zipply-code/update')) {
          return Response.json({
            channel: 'beta',
            latestVersion: '0.2.3-beta.1',
            displayName: 'Zipply 0.2.2.1 Beta',
            downloadUrl: 'https://github.com/AmnesiaCode888/Zipply/releases/tag/v0.2.3-beta.1',
            downloadUrlWindows: 'https://api.zipply.my/releases/Zipply-Setup-0.2.3-beta.1-x64.exe',
            sha256Windows: validSha,
            autoInstall: true,
            hasUpdate: true
          })
        }
        if (s.endsWith('.exe')) {
          return new Response(serveCorrupt ? Buffer.alloc(payloadBytes.length, 0x78) : payloadBytes, {
            status: 200,
            headers: { 'content-length': String(payloadBytes.length) }
          })
        }
        return new Response('not found', { status: 404 })
      }
    })

    // Switch to beta and turn off background autoDownload for deterministic test flow
    service.setPreferences({ channel: 'beta', autoDownload: false })
    const checked = await service.checkForUpdates({ manual: true })
    assert.equal(checked.status, 'available')
    assert.equal(checked.channel, 'beta')
    assert.equal(checked.latestVersion, '0.2.3-beta.1')
    assert.equal(service.isAllowedDownloadUrl('https://evil.example/a.exe'), false)

    // Corrupt download fails SHA-256 verification and cleans up temp file
    serveCorrupt = true
    const bad = await service.downloadUpdate()
    assert.equal(bad.status, 'error')
    assert.match(bad.error, /Контрольная сумма/)

    // Valid download transitions to ready and spawns silent installer + relaunch
    serveCorrupt = false
    const ready = await service.downloadUpdate()
    assert.equal(ready.status, 'ready')
    assert.equal(ready.progressPercent, 100)
    const installRes = await service.installAndRestart()
    assert.equal(installRes.ok, true)
    assert.equal(quitCalled, true)
    assert.ok(spawned)
    assert.deepEqual(spawned.args, ['/S', '--force-run'])
  } finally {
    await fs.rm(dir, { recursive: true, force: true })
  }
})

test('release policy and user preference independently control automatic downloads', async () => {
  const { UpdateService } = load('src/main/services/UpdateService.ts')
  for (const [policy, preference] of [[false,true],[true,false],[true,true]]) {
    let calls = 0
    const service = new UpdateService({
      currentVersion: '1.0.0', isPackaged: true, platform: 'win32',
      openExternal: async () => {},
      fetchFn: async () => Response.json({
        latestVersion: '1.1.0', autoDownload: policy,
        downloadUrlWindows: 'https://zipply.my/setup.exe', sha256Windows: 'a'.repeat(64)
      })
    })
    service.downloadUpdate = async () => { calls++; return service.getState() }
    service.setPreferences({ autoDownload: preference })
    const state = await service.checkForUpdates()
    assert.equal(state.downloadUrl, 'https://zipply.my/setup.exe')
    assert.equal(state.autoDownload, preference)
    assert.equal(calls, policy && preference ? 1 : 0)
  }
})

test('status poll reports the release revision and a replacement installer invalidates ready state', async () => {
  const { AppStatusService } = load('src/main/services/AppStatusService.ts')
  const { UpdateService } = load('src/main/services/UpdateService.ts')
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'zipply-replace-'))
  try {
    const payload = {
      latestVersion: '1.2.0', updatedAtUtc: '2026-01-01T10:00:00Z',
      downloadUrlWindows: 'https://zipply.my/first.exe', autoDownload: false,
      sha256Windows: crypto.createHash('sha256').update('test installer').digest('hex')
    }
    const seen = []
    const status = new AppStatusService({
      currentVersion: '1.0.0', onRelease: (...args) => seen.push(args),
      fetchFn: async () => Response.json({mode:'operational',update:payload})
    })
    await status.refresh()
    assert.deepEqual(seen, [[payload.latestVersion, payload.updatedAtUtc]])
    const service = new UpdateService({
      currentVersion: '1.0.0', isPackaged: false, platform: 'win32', userDataDir: dir,
      openExternal: async () => {},
      fetchFn: async url => String(url).endsWith('.exe')
        ? new Response(Buffer.from('test installer')) : Response.json(payload)
    })
    await service.checkForUpdates()
    assert.equal((await service.downloadUpdate()).status, 'ready')
    assert.equal((await service.checkForUpdates()).status, 'ready')
    payload.downloadUrlWindows = 'https://zipply.my/replaced.exe'
    const changed = await service.checkForUpdates()
    assert.equal(changed.status, 'available')
    assert.equal(changed.downloadPath, null)
  } finally {
    await fs.rm(dir, {recursive: true, force: true})
  }
})
