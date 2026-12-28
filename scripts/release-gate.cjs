const assert = require('node:assert/strict')
const { createHash } = require('node:crypto')
const { execFileSync } = require('node:child_process')
const { createReadStream, existsSync, readdirSync, statSync } = require('node:fs')
const path = require('node:path')

function releaseFiles(dir, tag, releaseVersion, requireMac) {
  assert.match(tag, /^v\d+(?:\.\d+){2,3}(?:-[a-zA-Z0-9.-]+)?$/)
  assert.equal(tag.slice(1), releaseVersion, 'Tag differs from package.json releaseVersion')
  const sources = [
    ['windows-latest', ['Zipply-Setup-' + releaseVersion + '-x64.exe', 'Zipply-Windows-' + tag + '-x64.zip']],
    ['ubuntu-latest', ['Zipply-' + releaseVersion + '-x86_64.AppImage', 'zipply_' + releaseVersion + '_amd64.deb']],
    ['macos-latest', ['Zipply-mac-' + releaseVersion + '-universal.zip', 'Zipply-mac-' + releaseVersion + '-universal.dmg']],
  ]
  const files = new Map()
  const platforms = ['Windows x64', 'Linux x64']
  for (const [platform, expected] of sources) {
    const source = path.join(dir, 'zipply-release-' + platform)
    if (platform === 'macos-latest') {
      if (!requireMac && !existsSync(source)) continue
      platforms.push('macOS universal')
    }
    const names = readdirSync(source)
    for (const name of expected) assert.ok(names.includes(name), 'Missing installer ' + name)
    const packages = platform === 'ubuntu-latest' ? names.filter(name => /\.pkg\.tar\.zst$/.test(name)) : []
    if (platform === 'ubuntu-latest') assert.equal(packages.length, 1, 'Expected one Arch Linux package')
    for (const name of [...expected, ...packages, ...names.filter(name => /^latest(?:-mac|-linux)?\.yml$|\.blockmap$/.test(name))]) {
      assert.match(name, /^[a-zA-Z0-9][a-zA-Z0-9._+-]+$/)
      assert.ok(!files.has(name), 'Duplicate release asset ' + name)
      const location = path.join(source, name)
      const info = statSync(location)
      assert.ok(info.isFile() && info.size > 0 && info.size <= 536870912, 'Invalid release asset ' + name)
      files.set(name, { path: location, size: info.size })
    }
  }
  return { files, platforms }
}

async function digest(file) {
  const sha = createHash('sha256')
  for await (const chunk of createReadStream(file)) sha.update(chunk)
  return 'sha256:' + sha.digest('hex')
}

function verifyUploaded(local, uploaded) {
  assert.equal(uploaded.length, local.size, 'Unexpected number of uploaded assets')
  const seen = new Set()
  for (const remote of uploaded) {
    assert.ok(!seen.has(remote.name), 'Duplicate uploaded asset ' + remote.name)
    seen.add(remote.name)
    const expected = local.get(remote.name)
    assert.ok(expected, 'Unexpected uploaded file ' + remote.name)
    assert.equal(remote.state, 'uploaded', 'Incomplete upload for ' + remote.name)
    assert.equal(remote.size, expected.size, 'Upload size mismatch for ' + remote.name)
    assert.equal(remote.digest, expected.digest, 'Upload digest mismatch for ' + remote.name)
  }
}

async function publishRelease({ files, platforms }, tag, repository, gh) {
  const prerelease = tag.includes('-')
  const manifest = new Map()
  for (const [name, local] of files) {
    manifest.set(name, { ...local, digest: await digest(local.path) })
  }
  const lookup = gh(['release', 'list', '--limit', '100', '--json', 'tagName,isDraft'], repository)
  const existing = JSON.parse(lookup).find(release => release.tagName === tag)
  if (existing) assert.equal(existing.isDraft, true, 'Refusing to replace a published release')
  else gh(['release', 'create', tag, '--verify-tag', '--draft', '--title', tag,
    '--generate-notes', ...(prerelease ? ['--prerelease'] : [])], repository)
  const current = JSON.parse(gh(['release', 'view', tag, '--json', 'url,isDraft,body,assets'], repository))
  assert.equal(current.isDraft, true, 'Release must be a draft during upload')
  for (const asset of current.assets) {
    if (!manifest.has(asset.name)) gh(['release', 'delete-asset', tag, asset.name, '--yes'], repository)
  }
  gh(['release', 'upload', tag, ...[...manifest.values()].map(file => file.path), '--clobber'], repository)
  const draftsUrl = 'repos/' + repository + '/releases?per_page=100'
  const rows = gh(['api', '--paginate', '--slurp', draftsUrl])
  const draft = JSON.parse(rows).flat().find(row => row.tag_name === tag && row.draft)
  assert.ok(draft, 'Draft disappeared before verification')
  verifyUploaded(manifest, draft.assets)
  const declaration = '**Platforms:** ' + platforms.join(', ')
  const notes = current.body.replace(/^\*\*Platforms:\*\* .*\n*/m, '').trim()
  gh(['release', 'edit', tag, '--draft=false', '--latest=' + !prerelease,
    '--notes', declaration + (notes ? '\n\n' + notes : '')], repository)
}

function gh(args, repo) {
  const finalArgs = repo ? [...args, '--repo', repo] : args
  return execFileSync('gh', finalArgs, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] })
}

async function main() {
  const [dir, tag] = process.argv.slice(2)
  const release = releaseFiles(dir, tag, require('../package.json').releaseVersion, process.env.REQUIRE_MAC === 'true')
  await publishRelease(release, tag, process.env.GITHUB_REPOSITORY, gh)
  console.log('Published ' + tag + ' (' + release.platforms.join(', ') + ')')
}

if (require.main === module) main().catch(error => {
  console.error(error.message)
  process.exitCode = 1
})

module.exports = { releaseFiles, verifyUploaded, publishRelease }
