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
  assert.match(seenUrls[0], /^https:\/\/api\.zipply\.my\/api\/oauth\/apps\/zipply-code\/update\?currentVersion=0\.1\.0&platform=win32&arch=[^&]+&channel=stable$/)
  assert.equal(upToDate.status, 'up-to-date')
  assert.equal(upToDate.releaseNotes, null)
  assert.deepEqual(upToDate.releaseImages, [])

  mode = 'available'
  const available = await service.checkForUpdates({ manual: true })
  assert.equal(available.status, 'available')
  assert.equal(available.latestVersion, '0.2.0')
  assert.equal(available.releaseUrl, 'https://zipply.my/releases/0.2.0/win.exe')
  assert.equal(available.releaseNotes, 'Поддержка OAuth и динамических моделей.')
  assert.deepEqual(available.releaseImages, ['https://zipply.my/img/0.2.0.png'])

  mode = 'error'
  const bgError = await service.checkForUpdates({ manual: false })
  assert.equal(bgError.status, 'available')

  const manualError = await service.checkForUpdates({ manual: true })
  assert.equal(manualError.status, 'error')

  await service.openDownloadPage()
  assert.deepEqual(opened, ['https://zipply.my/releases/0.2.0/win.exe'])
})
