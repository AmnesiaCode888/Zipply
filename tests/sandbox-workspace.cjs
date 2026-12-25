const { after } = require('node:test')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

// Keep temporary integrity labels away from the source tree. On Windows,
// a shared system TEMP may deny writes to restricted child processes.
function createSandboxWorkspace() {
  const parent = process.platform === 'win32' && process.env.LOCALAPPDATA
    ? path.join(process.env.LOCALAPPDATA, 'Temp') : os.tmpdir()
  fs.mkdirSync(parent, { recursive: true })
  const workspace = fs.mkdtempSync(path.join(parent, 'zipply-test-workspace-'))
  after(() => fs.promises.rm(workspace, { recursive: true, force: true, maxRetries: 3 }))
  return workspace
}

module.exports = { createSandboxWorkspace }
