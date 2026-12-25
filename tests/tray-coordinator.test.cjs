const { test } = require('node:test')
const assert = require('node:assert/strict')
const { buildSync } = require('esbuild')
const Module = require('node:module')
const path = require('node:path')

function load(file, stubs = {}) {
  const out = buildSync({
    entryPoints: [file],
    bundle: true,
    platform: 'node',
    format: 'cjs',
    write: false,
    packages: 'external'
  })
  const m = new Module(path.resolve(file), module)
  m.filename = path.resolve(file)
  m.paths = module.paths
  const origRequire = m.require.bind(m)
  m.require = (id) => {
    if (id in stubs) return stubs[id]
    return origRequire(id)
  }
  m._compile(out.outputFiles[0].text, m.filename)
  return m.exports
}

function createMemoryStorage(initial = {}) {
  const map = new Map(Object.entries(initial))
  return {
    get(key) {
      return map.has(key) ? { exists: true, value: map.get(key) } : { exists: false, value: null }
    },
    set(key, value) {
      if (value === null) map.delete(key)
      else map.set(key, value)
    },
    dump() {
      return Object.fromEntries(map)
    }
  }
}

test('tray settings normalize defaults and sync between renderer and main', () => {
  const { DEFAULT_TRAY_SETTINGS, parseTraySettingsFromJson } = load('src/shared/tray.ts')
  assert.deepEqual(parseTraySettingsFromJson(null), DEFAULT_TRAY_SETTINGS)
  assert.deepEqual(parseTraySettingsFromJson('{invalid'), DEFAULT_TRAY_SETTINGS)

  const custom = parseTraySettingsFromJson(JSON.stringify({ closeToTray: false, launchAtStartup: true }))
  assert.equal(custom.closeToTray, false)
  assert.equal(custom.minimizeToTray, false)
  assert.equal(custom.backgroundVoiceEnabled, true)
  assert.equal(custom.agentTrayNotifications, true)
  assert.equal(custom.launchAtStartup, true)
})

test('TrayCoordinator tracks agent runs, approvals, questions, notifications, and command roundtrips', async () => {
  const { TrayCoordinator } = load('src/main/services/TrayCoordinator.ts')
  const storage = createMemoryStorage()
  const commands = []
  const notifications = []
  const loginItems = []
  const rendererSettings = []
  let shownCount = 0
  let quitCount = 0
  let backgrounded = true
  let nowMs = 1_000_000

  const coord = new TrayCoordinator({
    storage,
    isWindowBackgrounded: () => backgrounded,
    showMainWindow: () => {
      shownCount++
      backgrounded = false
    },
    hideMainWindow: () => {
      backgrounded = true
    },
    toggleMainWindow: () => {
      backgrounded = !backgrounded
    },
    sendCommand: (cmd) => {
      commands.push(cmd)
      return true
    },
    sendSettingsToRenderer: (s) => rendererSettings.push(s),
    applyLoginItemSettings: (enabled) => loginItems.push(enabled),
    showDesktopNotification: (opts) => notifications.push(opts),
    requestQuit: () => {
      quitCount++
    },
    now: () => nowMs
  })

  // First-time tray hint shows once only
  coord.handleHiddenToTray()
  coord.handleHiddenToTray()
  assert.equal(notifications.length, 1)
  assert.match(notifications[0].title, /работает в фоне/i)

  // Renderer syncs chat titles and projects
  coord.syncRendererState({
    voice: {
      status: 'listening',
      micMuted: false,
      speakerMuted: false,
      backgroundEnabled: true,
      wakePhrase: 'Jarvis'
    },
    chats: [{ sessionId: 's1', title: 'Фикс трея', folderPath: 'C:/repo/Zipply', active: false }],
    projects: [{ name: 'Zipply', folderPath: 'C:/repo/Zipply' }],
    activeSessionId: 's1',
    activeSection: 'workspace'
  })

  // Agent starts, updates stage, asks approval, resolves, and finishes
  coord.onAgentRunStarted({ sessionId: 's1', requestId: 'r1', folderPath: 'C:/repo/Zipply' })
  coord.onAgentRunStage({ sessionId: 's1', requestId: 'r1', label: 'Запускает тесты' })
  assert.equal(coord.getSnapshot().agents[0].status, 'working')
  assert.equal(coord.getSnapshot().agents[0].statusLabel, 'Запускает тесты')

  coord.onApprovalRequested({
    sessionId: 's1',
    requestId: 'r1',
    approvalId: 'a1',
    command: 'npm test',
    reason: 'Run tests'
  })
  assert.equal(coord.getSnapshot().agents[0].status, 'waiting_approval')
  assert.equal(notifications.length, 2)
  assert.equal(notifications[1].urgency, 'critical')
  assert.match(notifications[1].title, /подтверждение/i)

  // Clicking approval notification focuses window and opens chat
  notifications[1].onClick()
  assert.equal(shownCount, 1)
  assert.deepEqual(commands.at(-1), { type: 'open_chat', sessionId: 's1' })

  coord.onApprovalResolved('a1')
  assert.equal(coord.getSnapshot().agents[0].status, 'working')

  // Question notification when session is not active (even if window is foreground)
  backgrounded = false
  coord.syncRendererState({
    voice: {
      status: 'listening',
      micMuted: false,
      speakerMuted: false,
      backgroundEnabled: true,
      wakePhrase: 'Jarvis'
    },
    chats: [
      { sessionId: 's1', title: 'Фикс трея', active: true },
      { sessionId: 's2', title: 'Другой чат', active: true }
    ],
    projects: [],
    activeSessionId: 's1',
    activeSection: 'workspace'
  })
  coord.onAgentRunStarted({ sessionId: 's2', requestId: 'r2' })
  coord.onQuestionRequested({ sessionId: 's2', requestId: 'r2', questionId: 'q1', title: 'Какую БД выбрать?' })
  assert.equal(notifications.length, 3)
  assert.match(notifications[2].title, /Другой чат/)

  coord.onQuestionResolved('q1')
  coord.onAgentRunFinished({ sessionId: 's2', requestId: 'r2', status: 'completed', summaryText: 'Готово!' })
  assert.equal(notifications.length, 4)
  assert.match(notifications[3].title, /завершил задачу/i)

  // Main settings toggle persists to storage and updates login item + renderer
  const updated = coord.updateSettingsFromMain({ launchAtStartup: true, backgroundVoiceEnabled: false })
  assert.equal(updated.launchAtStartup, true)
  assert.equal(updated.backgroundVoiceEnabled, false)
  assert.equal(loginItems.at(-1), true)
  assert.equal(rendererSettings.length, 1)
  assert.ok(commands.some((c) => c.type === 'toggle_background_voice' && c.enabled === false))

  // Command dispatch roundtrip
  const dispatchPromise = coord.dispatchCodingCommand({ op: 'dispatch', prompt: 'Почини билд' })
  const sentCmd = commands.find((c) => c.type === 'dispatch_coding_task')
  assert.ok(sentCmd)
  coord.handleCommandResult({
    correlationId: sentCmd.correlationId,
    ok: true,
    op: 'dispatch',
    sessionId: 's1',
    chatTitle: 'Фикс трея',
    message: 'Запущено'
  })
  const res = await dispatchPromise
  assert.equal(res.ok, true)
  assert.equal(res.chatTitle, 'Фикс трея')

  coord.requestQuit()
  assert.equal(quitCount, 1)
  coord.dispose()
})

test('tray failures keep the main window reachable and release the subscription', () => {
  let canCreate = false
  let shown = 0
  let subscribed = false
  let destroyed = false
  const icon = { isEmpty: () => false, resize: () => icon, setTemplateImage() {} }
  const { TrayManager } = load('src/main/services/TrayManager.ts', { electron: {
    nativeImage: { createFromPath: () => icon },
    Tray: class {
      constructor() { if (!canCreate) throw new Error('Tray unavailable') }
      on() {}
      isDestroyed() { return destroyed }
      destroy() { destroyed = true }
    }
  } })
  const manager = new TrayManager({
    subscribe() { subscribed = true; return () => { subscribed = false } },
    getSnapshot() { throw new Error('Tray snapshot unavailable') },
    showMainWindow() { shown++ }
  }, { iconPath: __filename, isWindowVisible: () => false, isPackaged: false })
  manager.start()
  assert.equal(manager.isAvailable(), false)
  assert.equal(subscribed, false)
  canCreate = true
  manager.start()
  assert.equal(manager.isAvailable(), true)
  manager.refresh()
  assert.equal(manager.isAvailable(), false)
  assert.equal(shown, 1)
  assert.equal(subscribed, false)
  assert.equal(destroyed, true)
})

test('TrayManager menu, tooltip, badge priority, and VoiceOverlayWindow non-voice exposure work cleanly', () => {
  const electronStub = {
    Menu: { buildFromTemplate: (t) => t },
    Tray: class {},
    nativeImage: { createEmpty: () => ({ isEmpty: () => true }) }
  }
  const {
    resolveTrayBadgeKind,
    formatTrayTooltip,
    buildTrayMenuTemplate
  } = load('src/main/services/TrayManager.ts', { electron: electronStub })

  const baseSnap = {
    voice: {
      status: 'listening',
      micMuted: false,
      speakerMuted: false,
      backgroundEnabled: true,
      wakePhrase: 'Jarvis'
    },
    agents: [],
    projects: []
  }
  assert.equal(resolveTrayBadgeKind(baseSnap), 'listening')
  assert.match(formatTrayTooltip(baseSnap), /Слушает «Jarvis»/)

  const workingSnap = {
    ...baseSnap,
    agents: [{ sessionId: 's1', title: 'Задача 1', status: 'working', statusLabel: 'Читает файл…', updatedAt: 1 }]
  }
  assert.equal(resolveTrayBadgeKind(workingSnap), 'working')
  assert.match(formatTrayTooltip(workingSnap), /Агентов в работе: 1/)

  const attentionSnap = {
    ...baseSnap,
    agents: [
      { sessionId: 's1', title: 'Задача 1', status: 'working', updatedAt: 1 },
      { sessionId: 's2', title: 'Задача 2', status: 'waiting_approval', statusLabel: 'Ждёт подтверждения', updatedAt: 2 }
    ]
  }
  assert.equal(resolveTrayBadgeKind(attentionSnap), 'attention')
  assert.match(formatTrayTooltip(attentionSnap), /Ждут ответа: 1/)

  const menu = buildTrayMenuTemplate({
    snapshot: attentionSnap,
    settings: {
      closeToTray: true,
      minimizeToTray: false,
      backgroundVoiceEnabled: true,
      agentTrayNotifications: true,
      launchAtStartup: false
    },
    isMainWindowVisible: false,
    isPackaged: true,
    onShowOrHide: () => {},
    onToggleMic: () => {},
    onToggleBackgroundVoice: () => {},
    onOpenVoice: () => {},
    onOpenChat: () => {},
    onCancelChat: () => {},
    onToggleCloseToTray: () => {},
    onToggleLaunchAtStartup: () => {},
    onQuit: () => {}
  })
  assert.ok(menu.some((item) => item.label === 'Открыть Zipply'))
  assert.ok(menu.some((item) => item.label && item.label.includes('Задача 2')))
  assert.ok(menu.some((item) => item.label === 'Остановить активного агента'))
  assert.ok(menu.some((item) => item.label === 'Выход из Zipply'))

  // VoiceOverlayWindow non-voice exposure check
  const { shouldExposeVoiceOverlay } = load('src/main/services/VoiceOverlayWindow.ts', {
    electron: { app: {}, BrowserWindow: class {}, screen: {} }
  })
  const visibleFocusedWindow = {
    isDestroyed: () => false,
    isVisible: () => true,
    isMinimized: () => false,
    isFocused: () => true
  }
  assert.equal(shouldExposeVoiceOverlay(visibleFocusedWindow, 'voice'), false)
  assert.equal(shouldExposeVoiceOverlay(visibleFocusedWindow, 'workspace'), true)
  assert.equal(shouldExposeVoiceOverlay(visibleFocusedWindow, 'settings'), true)
})
