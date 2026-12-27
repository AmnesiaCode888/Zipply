"use strict";
// Included before external requires by electron-vite. Built-ins only, even when node_modules is broken.
function zipplyBootFailure(error, stage = 'load') {
  try {
    const { app } = require('electron')
    const fs = require('node:fs')
    const path = require('node:path')
    const os = require('node:os')
    const root = app.getPath('userData')
    const preference = path.join(root, 'storage', 'zipply_telemetry_enabled_v1.json')
    try {
      if (JSON.parse(fs.readFileSync(preference, 'utf8')).value !== 'true') return
    } catch (e) { if (e.code !== 'ENOENT') return }
    const now = Date.now()
    const code = /^[A-Z][A-Z0-9_]{1,48}$/.test(error?.code) ? error.code : 'STARTUP_ERROR'
    const missing = String(error?.message).match(/^Cannot find module ['"]((?:@[a-z0-9-]+\/)?[a-z0-9._-]+)['"]/i)?.[1]
    const dependency = missing && !missing.startsWith('.') && missing.length < 90 ? missing : undefined
    const frames = String(error?.stack).split('\n').slice(1)
      .map(line => line.match(/(?:^|[\\/])((?:index|bootstrap|main)\.[cm]?js:\d+:\d+)\)?$/)?.[1])
      .filter(Boolean).slice(0, 10)
    const memory = process.memoryUsage()
    const message = 'Main process startup failed (' + stage + '): ' + code +
      (dependency ? ' — missing dependency ' + dependency : '')
    const payload = {
      kind: 'auto_crash', severity: 'critical', title: message.slice(0, 150), message,
      errorCode: code, stack: frames.join('\n') || undefined, appVersion: app.getVersion(),
      platform: process.platform, arch: process.arch, osVersion: os.release(),
      context: { stage, fatal: true, queuedAt: now, isPackaged: app.isPackaged,
        electron: process.versions.electron, node: process.versions.node,
        uptimeMs: Math.round(process.uptime()*1000), rssMiB: Math.round(memory.rss/1048576),
        heapMiB: Math.round(memory.heapUsed/1048576), freeMiB: Math.round(os.freemem()/1048576),
        inAsar: __filename.includes('app.asar'), requireDepth: error?.requireStack?.length || 0 }
    }
    const dir = path.join(root, 'pending-crashes')
    fs.mkdirSync(dir, {recursive:true})
    // Repeated failed launches overwrite the last boot failure only.
    fs.writeFileSync(path.join(dir, 'startup.json'), JSON.stringify(payload), {mode:0o600})
  } catch { /* Do not mask the actual startup error. */ }
}
