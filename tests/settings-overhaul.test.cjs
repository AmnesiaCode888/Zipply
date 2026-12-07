const { test } = require('node:test')
const assert = require('node:assert/strict')
const { buildSync } = require('esbuild')
const EventEmitter = require('node:events')
const Module = require('node:module')
const path = require('node:path')

function loadSettingsOverhaulBundle() {
  const result = buildSync({
    stdin: {
      contents: `
        export { bindSettingsSearch } from './src/renderer/src/settings/settings-search.ts'
        export { bindCustomSelect, bindSegmentGroup, selectSegment } from './src/renderer/src/settings/settings-controls.ts'
        export { mountSystemDataSection } from './src/renderer/src/settings/sections/system-data.ts'
        export { mountProvidersModelsSection } from './src/renderer/src/settings/sections/providers-models.ts'
        export { initSttOnboarding, STT_ONBOARDING_DONE_KEY, RECOMMENDED_STT_MODEL_ID } from './src/renderer/src/voice/stt-onboarding.ts'
        export { loadAuthState } from './src/renderer/src/services/authService.ts'
      `,
      resolveDir: path.resolve(__dirname, '..'),
      loader: 'ts'
    },
    bundle: true,
    platform: 'node',
    format: 'cjs',
    write: false,
    packages: 'external',
    define: {
      'import.meta.url': '"file:///test"',
      '__APP_VERSION__': '"0.2.0-beta.1"'
    }
  })

  const mod = new Module(path.resolve(__dirname, 'virtual-settings-overhaul.cjs'), module)
  mod.filename = mod.id
  mod.paths = module.paths
  mod._compile(result.outputFiles[0].text, mod.filename)
  return mod.exports
}

function splitTopLevelSelectors(selector) {
  const parts = []
  let depth = 0
  let cur = ''
  for (let i = 0; i < selector.length; i++) {
    const ch = selector[i]
    if (ch === '(' || ch === '[') depth++
    else if ((ch === ')' || ch === ']') && depth > 0) depth--
    if (ch === ',' && depth === 0) {
      parts.push(cur.trim())
      cur = ''
    } else {
      cur += ch
    }
  }
  if (cur.trim()) parts.push(cur.trim())
  return parts
}

function matchSimpleToken(node, token) {
  let rest = token.trim()
  if (!rest) return false

  const isMatch = rest.match(/:is\(([^)]+)\)/)
  if (isMatch) {
    const inner = splitTopLevelSelectors(isMatch[1])
    const prefix = rest.slice(0, isMatch.index)
    const suffix = rest.slice(isMatch.index + isMatch[0].length)
    return inner.some(alt => matchSimpleToken(node, `${prefix}${alt}${suffix}`))
  }

  while (rest.length > 0) {
    if (rest.startsWith('#')) {
      const m = rest.match(/^#([a-zA-Z0-9_-]+)/)
      if (!m || node.id !== m[1]) return false
      rest = rest.slice(m[0].length)
    } else if (rest.startsWith('.')) {
      const m = rest.match(/^\.([a-zA-Z0-9_-]+)/)
      if (!m || !node.classList.contains(m[1])) return false
      rest = rest.slice(m[0].length)
    } else if (rest.startsWith('[')) {
      const m = rest.match(/^\[([^=\]]+)(?:=['"]?([^'"\]]*)['"]?)?\]/)
      if (!m) return false
      const attrName = m[1].trim()
      const actual = attrName.startsWith('data-')
        ? node.dataset[attrName.slice(5).replace(/-([a-z])/g, (_, c) => c.toUpperCase())]
        : node.getAttribute(attrName)
      if (m[2] !== undefined ? actual !== m[2] : actual == null) return false
      rest = rest.slice(m[0].length)
    } else {
      const m = rest.match(/^([a-zA-Z0-9_-]+)/)
      if (!m || node.tagName !== m[1].toUpperCase()) return false
      rest = rest.slice(m[0].length)
    }
  }
  return true
}

function matchCompoundSelector(node, selector) {
  return splitTopLevelSelectors(selector).some(branch => {
    const chain = branch.trim().split(/\s+/)
    if (!matchSimpleToken(node, chain[chain.length - 1])) return false
    let cur = node.parentNode
    for (let i = chain.length - 2; i >= 0; i--) {
      while (cur && !matchSimpleToken(cur, chain[i])) cur = cur.parentNode
      if (!cur) return false
      cur = cur.parentNode
    }
    return true
  })
}

function createDomEnv(t) {
  class FakeClassList {
    constructor(el) { this.el = el }
    _set() { return new Set((this.el.className || '').split(/\s+/).filter(Boolean)) }
    add(...names) { const s = this._set(); names.forEach(n => s.add(n)); this.el.className = [...s].join(' ') }
    remove(...names) { const s = this._set(); names.forEach(n => s.delete(n)); this.el.className = [...s].join(' ') }
    toggle(name, force) {
      const s = this._set()
      const next = force !== undefined ? Boolean(force) : !s.has(name)
      if (next) s.add(name); else s.delete(name)
      this.el.className = [...s].join(' ')
      return next
    }
    contains(name) { return this._set().has(name) }
  }

  class FakeElement {
    constructor(tagName, id = '', className = '') {
      this.tagName = (tagName || 'div').toUpperCase()
      this.id = id
      this.className = className
      this.classList = new FakeClassList(this)
      this.children = []
      this.parentNode = null
      this.dataset = {}
      this.attributes = new Map()
      this.style = { setProperty() {}, removeProperty() {} }
      this._emitter = new EventEmitter()
      this._textContent = ''
      this.value = ''
      this.disabled = false
      this.hidden = false
      this.inert = false
      this.open = false
      this.title = ''
      this.type = ''
    }
    get childElementCount() { return this.children.length }
    get textContent() {
      if (this.children.length === 0) return this._textContent
      return this._textContent + this.children.map(c => c.textContent || '').join('')
    }
    set textContent(v) {
      this._textContent = v == null ? '' : String(v)
      this.children = []
    }
    append(...nodes) {
      for (const n of nodes) {
        if (n == null) continue
        if (typeof n === 'string') { this._textContent += n; continue }
        n.parentNode = this
        this.children.push(n)
      }
    }
    appendChild(node) { this.append(node); return node }
    replaceChildren(...nodes) {
      this.children = []
      this._textContent = ''
      this.append(...nodes)
    }
    remove() {
      if (!this.parentNode) return
      const idx = this.parentNode.children.indexOf(this)
      if (idx !== -1) this.parentNode.children.splice(idx, 1)
      this.parentNode = null
    }
    setAttribute(k, v) {
      const val = String(v)
      this.attributes.set(k, val)
      if (k === 'id') this.id = val
      else if (k === 'hidden') this.hidden = true
      else if (k.startsWith('data-')) {
        const key = k.slice(5).replace(/-([a-z])/g, (_, ch) => ch.toUpperCase())
        this.dataset[key] = val
      }
    }
    getAttribute(k) {
      if (k === 'id') return this.id || null
      if (k.startsWith('data-')) {
        const key = k.slice(5).replace(/-([a-z])/g, (_, ch) => ch.toUpperCase())
        return this.dataset[key] ?? this.attributes.get(k) ?? null
      }
      return this.attributes.get(k) ?? null
    }
    hasAttribute(k) {
      if (k.startsWith('data-')) {
        const key = k.slice(5).replace(/-([a-z])/g, (_, ch) => ch.toUpperCase())
        return this.dataset[key] !== undefined || this.attributes.has(k)
      }
      return this.attributes.has(k)
    }
    removeAttribute(k) {
      this.attributes.delete(k)
      if (k === 'hidden') this.hidden = false
      else if (k.startsWith('data-')) {
        const key = k.slice(5).replace(/-([a-z])/g, (_, ch) => ch.toUpperCase())
        delete this.dataset[key]
      }
    }
    addEventListener(type, fn) { this._emitter.on(type, fn) }
    removeEventListener(type, fn) { this._emitter.removeListener(type, fn) }
    dispatchEvent(event) {
      event.target = event.target ?? this
      let cur = this
      while (cur) {
        event.currentTarget = cur
        cur._emitter.emit(event.type, event)
        cur = event.bubbles === false ? null : cur.parentNode
      }
      return !event.defaultPrevented
    }
    click() {
      this.dispatchEvent({ type: 'click', bubbles: true, target: this, preventDefault() {}, stopPropagation() {} })
    }
    focus() {}
    scrollIntoView() {}
    showModal() { this.open = true }
    close() { this.open = false }
    contains(other) {
      let cur = other
      while (cur) {
        if (cur === this) return true
        cur = cur.parentNode
      }
      return false
    }
    closest(sel) {
      let cur = this
      while (cur) {
        if (matchCompoundSelector(cur, sel)) return cur
        cur = cur.parentNode
      }
      return null
    }
    querySelectorAll(sel) {
      const out = []
      const walk = node => {
        for (const c of node.children) {
          if (matchCompoundSelector(c, sel)) out.push(c)
          walk(c)
        }
      }
      walk(this)
      return out
    }
    querySelector(sel) { return this.querySelectorAll(sel)[0] ?? null }
  }

  const body = new FakeElement('body')
  const docEmitter = new EventEmitter()
  const winEmitter = new EventEmitter()
  const storage = new Map()

  const documentMock = {
    body,
    createElement: tag => new FakeElement(tag),
    querySelector: sel => body.querySelector(sel),
    querySelectorAll: sel => body.querySelectorAll(sel),
    addEventListener: (type, fn) => docEmitter.on(type, fn),
    removeEventListener: (type, fn) => docEmitter.removeListener(type, fn)
  }
  const windowMock = {
    addEventListener: (type, fn) => winEmitter.on(type, fn),
    removeEventListener: (type, fn) => winEmitter.removeListener(type, fn),
    dispatchEvent: ev => { winEmitter.emit(ev.type, ev); return true },
    setTimeout,
    clearTimeout,
    location: { href: 'http://localhost/' }
  }
  const CustomEventShim = class {
    constructor(type, init = {}) {
      this.type = type
      this.detail = init.detail
      this.bubbles = Boolean(init.bubbles)
      this.defaultPrevented = false
    }
    preventDefault() { this.defaultPrevented = true }
  }
  const localStorageMock = {
    getItem: k => (storage.has(k) ? storage.get(k) : null),
    setItem: (k, v) => { storage.set(k, String(v)) },
    removeItem: k => { storage.delete(k) },
    clear: () => { storage.clear() }
  }

  const saved = {
    document: global.document,
    window: global.window,
    CustomEvent: global.CustomEvent,
    localStorage: global.localStorage,
    __APP_VERSION__: global.__APP_VERSION__
  }
  global.document = documentMock
  global.window = windowMock
  global.CustomEvent = CustomEventShim
  global.localStorage = localStorageMock
  global.__APP_VERSION__ = '0.2.0-beta.1'

  t.after(() => {
    global.document = saved.document
    global.window = saved.window
    global.CustomEvent = saved.CustomEvent
    global.localStorage = saved.localStorage
    global.__APP_VERSION__ = saved.__APP_VERSION__
  })

  return {
    el: (tag, id = '', className = '', attrs = {}, text = '') => {
      const node = new FakeElement(tag, id, className)
      for (const [k, v] of Object.entries(attrs)) {
        if (k === 'hidden') node.hidden = Boolean(v)
        else if (k === 'disabled') node.disabled = Boolean(v)
        else node.setAttribute(k, v)
      }
      if (text) node.textContent = text
      return node
    },
    body,
    windowMock,
    localStorageMock
  }
}

function createSelectNode(el, id, defaultVal = '') {
  const root = el('div', id, 'zipply-select settings-model-select', { 'data-value': defaultVal })
  const trigger = el('button', '', 'zipply-select-trigger', { 'aria-expanded': 'false' })
  const valueEl = el('span', '', 'zipply-select-value', {}, defaultVal)
  trigger.append(valueEl)
  const menu = el('div', '', 'zipply-dropdown-menu', { role: 'listbox', hidden: true })
  root.append(trigger, menu)
  return root
}

test('bindSettingsSearch scans data-search-block elements in cardless Account layout and restores panels on clear', t => {
  const dom = createDomEnv(t)
  const { bindSettingsSearch } = loadSettingsOverhaulBundle()

  const input = dom.el('input', 'settings-search')
  const clearButton = dom.el('button', 'settings-search-clear', '', { hidden: true })
  const emptyState = dom.el('p', 'settings-search-empty', '', { hidden: true })
  const heading = dom.el('h2', 'settings-title', '', {}, 'Аккаунт')
  const subtitle = dom.el('p', 'settings-panel-subtitle', '', {}, '')

  const accountPanel = dom.el('section', 'settings-panel-account', 'settings-panel', { 'data-panel-label': 'Аккаунт' })
  const accountLabel = dom.el('p', '', 'settings-panel-section-label', { hidden: true }, 'Аккаунт')
  const accountHeader = dom.el('div', '', 'settings-account-header', { 'data-search-block': 'true' }, 'Алексей @alexey')
  const limitsCard = dom.el('div', 'settings-account-limits-card', 'settings-card', {}, 'Лимиты использования')
  const accountFooter = dom.el('div', 'settings-account-footer', 'settings-account-footer', { 'data-search-block': 'true' })
  accountFooter.append(dom.el('button', 'settings-account-web', 'settings-action-btn', {}, 'Кабинет'))
  accountFooter.append(dom.el('button', 'settings-account-signout', 'settings-action-btn', {}, 'Выйти'))
  accountPanel.append(accountLabel, accountHeader, limitsCard, accountFooter)

  const generalPanel = dom.el('section', 'settings-panel-general', 'settings-panel', { 'data-panel-label': 'Основные', hidden: true })
  generalPanel.append(
    dom.el('p', '', 'settings-panel-section-label', { hidden: true }, 'Основные'),
    dom.el('div', '', 'settings-card', {}, 'Диалоги и фон')
  )

  let restored = 0
  let searchLabel = ''
  const handle = bindSettingsSearch({
    input,
    clearButton,
    panels: [accountPanel, generalPanel],
    emptyState,
    heading,
    subtitle,
    onSearchLabel: label => { searchLabel = label },
    onRestoreTab: () => { restored++ }
  })

  input.value = 'кабинет'
  input.dispatchEvent({ type: 'input', bubbles: true })
  assert.equal(handle.isActive(), true)
  assert.equal(searchLabel, 'Поиск')
  assert.equal(accountFooter.dataset.searchHidden, undefined)
  assert.equal(accountHeader.dataset.searchHidden, 'true')
  assert.equal(limitsCard.dataset.searchHidden, 'true')
  assert.equal(generalPanel.dataset.searchHidden, 'true')
  assert.equal(emptyState.hidden, true)

  handle.clear()
  assert.equal(handle.isActive(), false)
  assert.equal(restored, 1)
  assert.equal(accountHeader.dataset.searchHidden, undefined)
  assert.equal(accountFooter.dataset.searchHidden, undefined)
  assert.equal(generalPanel.dataset.searchHidden, undefined)
})

test('bindCustomSelect renders badges and prevents selecting disabled locked options', t => {
  const dom = createDomEnv(t)
  const { bindCustomSelect } = loadSettingsOverhaulBundle()

  const root = createSelectNode(dom.el, 'settings-model-main-select', 'glm-5-3')
  dom.body.append(root)

  const changes = []
  const handle = bindCustomSelect(root, val => changes.push(val))
  assert.ok(handle)

  handle.setOptions([
    { value: 'glm-5-3', label: 'GLM 5.3 Flash', badge: 'Cybersec', title: 'Fast model' },
    { value: 'gpt-62', label: 'GPT-6.2 Astra', disabled: true, title: 'Pro plan required' },
    { value: 'claude-haiku', label: 'Claude Haiku 5.5' }
  ], 'glm-5-3')

  const opts = root.querySelectorAll('[role="option"]')
  assert.equal(opts.length, 3)
  assert.equal(opts[0].querySelector('.zipply-dropdown-badge').textContent, 'Cybersec')
  assert.equal(opts[1].dataset.locked, 'true')
  assert.equal(opts[1].getAttribute('aria-disabled'), 'true')

  // Clicking locked option must not change value or emit onChange
  opts[1].click()
  assert.equal(handle.getValue(), 'glm-5-3')
  assert.deepEqual(changes, [])

  // Clicking unlocked option updates value and emits onChange
  opts[2].click()
  assert.equal(handle.getValue(), 'claude-haiku')
  assert.equal(root.dataset.value, 'claude-haiku')
  assert.deepEqual(changes, ['claude-haiku'])
})

test('mountSystemDataSection lists vector indexes individually, deletes single DB, and renders real app version from updates', async t => {
  const dom = createDomEnv(t)
  const { mountSystemDataSection } = loadSettingsOverhaulBundle()

  const panel = dom.el('section', 'settings-panel-data')
  const storageSize = dom.el('output', 'settings-storage-size')
  const appStorageSize = dom.el('output', 'settings-app-storage-size')
  const vectorStorageSize = dom.el('output', 'settings-vector-storage-size')
  const vectorStorageDesc = dom.el('p', 'settings-vector-storage-desc')
  const vectorList = dom.el('div', 'settings-vector-list', 'settings-vector-list', { hidden: true })
  const vectorClear = dom.el('button', 'settings-vector-clear', '', { 'data-confirm-label': 'Подтвердить очистку' })
  const resetBtn = dom.el('button', 'settings-reset', '', { 'data-confirm-label': 'Подтвердить сброс' })
  const appVersion = dom.el('span', 'settings-app-version')
  const appVersionStatus = dom.el('p', 'settings-app-version-status')
  const updateBtn = dom.el('button', 'settings-update-check')
  const updateDetails = dom.el('div', 'settings-update-details', '', { hidden: true })
  const updateNotes = dom.el('div', 'settings-update-notes')
  const updateDownload = dom.el('button', 'settings-update-download', '', { hidden: true })

  panel.append(
    storageSize, appStorageSize, vectorStorageSize, vectorStorageDesc,
    vectorList, vectorClear, resetBtn, appVersion, appVersionStatus,
    updateBtn, updateDetails, updateNotes, updateDownload
  )
  dom.body.append(panel)

  const clearCalls = []
  let workspaces = [
    { dbFileName: 'alpha.db', workspacePath: 'C:\\ws\\Alpha', projectName: 'Alpha', sizeBytes: 4096, chunkCount: 30, embeddedChunkCount: 25, lastIndexedAt: 1 },
    { dbFileName: 'beta.db', workspacePath: 'C:\\ws\\Beta', projectName: 'Beta', sizeBytes: 2048, chunkCount: 10, embeddedChunkCount: 10, lastIndexedAt: 1 }
  ]
  let onUpdateState = null

  dom.windowMock.api = {
    codeContext: {
      getStorageStats: async () => ({
        totalBytes: workspaces.reduce((s, w) => s + w.sizeBytes, 0),
        workspaceCount: workspaces.length,
        workspaces
      }),
      clearCache: async (workspacePath, dbFileName) => {
        clearCalls.push({ workspacePath, dbFileName })
        if (dbFileName) {
          workspaces = workspaces.filter(w => w.dbFileName !== dbFileName)
        } else {
          workspaces = []
        }
        return { ok: true, removedFiles: 1 }
      }
    },
    updates: {
      getState: async () => ({ status: 'up-to-date', currentVersion: '0.2.0-beta.1', latestVersion: '0.2.0-beta.1', checkedAt: 1 }),
      onStateChanged: cb => { onUpdateState = cb; return () => {} },
      check: async () => ({ status: 'up-to-date', currentVersion: '0.2.0-beta.1' })
    }
  }

  let clearedNotifications = 0
  const sys = mountSystemDataSection({
    root: dom.body,
    getAppSettings: () => ({ autoTitle: true, closeToTray: true, minimizeToTray: false, launchAtStartup: false, startMinimized: false, permissionMode: 'ask', systemPrompt: '', developerMode: false, terminalShell: 'auto', terminalFontSize: 13, terminalCursorBlink: true, terminalScrollback: 5000, terminalCopyOnSelect: false }),
    setAppSettings: () => {},
    showStatus: () => {},
    onResetAll: () => {},
    onCodeContextCleared: async () => { clearedNotifications++ }
  })

  sys.refreshStorageSize()
  await new Promise(resolve => setTimeout(resolve, 20))

  assert.equal(vectorList.hidden, false)
  const items = vectorList.querySelectorAll('.settings-vector-item')
  assert.equal(items.length, 2)
  assert.match(items[0].textContent, /Alpha/)
  assert.match(items[1].textContent, /Beta/)
  assert.equal(appVersion.textContent, 'Zipply 0.2.0-beta.1')
  assert.match(appVersionStatus.textContent, /Установлена актуальная версия 0\.2\.0-beta\.1/)

  // 2-click individual delete removes only Alpha
  const alphaRemoveBtn = items[0].querySelector('button')
  alphaRemoveBtn.click()
  alphaRemoveBtn.click()
  await new Promise(resolve => setTimeout(resolve, 20))

  assert.deepEqual(clearCalls, [{ workspacePath: 'C:\\ws\\Alpha', dbFileName: 'alpha.db' }])
  assert.equal(clearedNotifications, 1)
  assert.equal(vectorList.querySelectorAll('.settings-vector-item').length, 1)
  assert.match(vectorList.querySelector('.settings-vector-item').textContent, /Beta/)

  // Live update event updates version & status dynamically
  onUpdateState({ status: 'available', currentVersion: '0.2.0-beta.1', latestVersion: '0.3.0', releaseUrl: 'https://zipply.my/dl' })
  assert.match(appVersionStatus.textContent, /Доступна новая версия 0\.3\.0/)
  assert.equal(updateDetails.hidden, false)
  assert.equal(updateDownload.hidden, false)
})

test('initSttOnboarding prompts on first run with GigaAM v4 recommended, streams download progress, and skips when installed', async t => {
  const dom = createDomEnv(t)
  const { initSttOnboarding, STT_ONBOARDING_DONE_KEY, RECOMMENDED_STT_MODEL_ID } = loadSettingsOverhaulBundle()

  const savedVoiceModels = []
  let progressCb = null
  let resolveDownload = null
  let sttList = [
    { id: 'gigaam-v4', label: 'GigaAM v4', languagesLabel: 'RU / EN', latencyLabel: '~100 мс', sizeMb: 130, tier: 'primary', recommended: true, installed: false, runtimeId: 'gigaam-v4-e2e-rnnt', repoId: 'istupakov/gigaam-v4-onnx', description: 'fast' },
    { id: 'faster-whisper-large-v3-turbo', label: 'Whisper v3 Turbo', languagesLabel: 'RU / EN', latencyLabel: '~260 мс', sizeMb: 810, tier: 'extra', installed: false, runtimeId: 'deepdml/faster-whisper-large-v3-turbo-ct2', repoId: 'deepdml/faster-whisper-large-v3-turbo-ct2', description: 'dict' }
  ]

  dom.windowMock.api = {
    isE2e: false,
    auth: { getState: async () => ({ authMode: 'guest', sessionStatus: 'signed_out', models: [] }) },
    provider: {
      setVoiceModel: async id => {
        savedVoiceModels.push(id)
        return { voiceModel: id }
      }
    },
    voice: {
      listSttModels: async () => sttList,
      downloadSttModel: async id => new Promise(res => { resolveDownload = () => res(sttList) }),
      onSttDownloadProgress: cb => { progressCb = cb; return () => {} }
    }
  }

  const handle = initSttOnboarding()
  await new Promise(resolve => setTimeout(resolve, 25))

  const dialog = dom.body.querySelector('#stt-onboarding-dialog')
  assert.ok(dialog, 'Expected STT onboarding modal to open')
  assert.equal(dialog.open, true)
  const recRadio = dialog.querySelector(`[data-model-id="${RECOMMENDED_STT_MODEL_ID}"]`)
  assert.equal(recRadio.getAttribute('aria-checked'), 'true')

  dialog.querySelector('#stt-onboarding-confirm').click()
  await new Promise(resolve => setTimeout(resolve, 10))
  assert.deepEqual(savedVoiceModels, ['gigaam-v4'])
  assert.equal(dialog.querySelector('#stt-onboarding-progress').hidden, false)

  progressCb({ modelId: 'gigaam-v4', percent: 62, downloadedMb: 80, totalMb: 130 })
  assert.match(dialog.querySelector('#stt-onboarding-progress').textContent, /62% · 80 МБ/)

  resolveDownload()
  await new Promise(resolve => setTimeout(resolve, 20))
  assert.equal(dom.localStorageMock.getItem(STT_ONBOARDING_DONE_KEY), '1')
  assert.equal(dom.body.querySelector('#stt-onboarding-dialog'), null)
  handle.destroy()

  // Second check with an already installed model must skip onboarding
  dom.localStorageMock.removeItem(STT_ONBOARDING_DONE_KEY)
  sttList = [{ ...sttList[0], installed: true }]
  const handle2 = initSttOnboarding()
  await new Promise(resolve => setTimeout(resolve, 25))
  assert.equal(dom.body.querySelector('#stt-onboarding-dialog'), null)
  assert.equal(dom.localStorageMock.getItem(STT_ONBOARDING_DONE_KEY), '1')
  handle2.destroy()
})

test('mountProvidersModelsSection separates Zipply catalog select from Custom API manual ID fallback and saves cleanly', async t => {
  const dom = createDomEnv(t)
  const { mountProvidersModelsSection, loadAuthState } = loadSettingsOverhaulBundle()

  const panel = dom.el('section', 'settings-panel-providers')
  const authModeGroup = dom.el('div', '', 'settings-segment-group', { 'data-setting': 'authMode', role: 'radiogroup' })
  const zipplyModeBtn = dom.el('button', 'settings-provider-mode-zipply', '', { role: 'radio', 'data-value': 'zipply', 'aria-checked': 'true' })
  const customModeBtn = dom.el('button', 'settings-provider-mode-custom', '', { role: 'radio', 'data-value': 'guest', 'aria-checked': 'false' })
  authModeGroup.append(zipplyModeBtn, customModeBtn)

  const zipplyInfo = dom.el('div', 'settings-provider-zipply-info')
  const zipplyAuthed = dom.el('div', 'settings-provider-zipply-authed')
  const zipplyUnauthed = dom.el('div', 'settings-provider-zipply-unauthed', '', { hidden: true })
  const zipplyUnauthedDesc = dom.el('p', 'settings-provider-zipply-unauthed-desc')
  const zipplySignin = dom.el('button', 'settings-provider-zipply-signin')
  const refreshModelsBtn = dom.el('button', 'settings-provider-refresh-models')
  const guestCard = dom.el('div', 'settings-guest-connection-card', '', { hidden: true })
  const importGuestBtn = dom.el('button', 'settings-guest-import-models')
  const tavilyCard = dom.el('div', 'settings-tavily-card', '', { hidden: true })
  const apiModeGroup = dom.el('div', '', 'settings-segment-group', { 'data-setting': 'apiMode', role: 'radiogroup' })
  apiModeGroup.append(
    dom.el('button', '', '', { role: 'radio', 'data-value': 'chat_completions', 'aria-checked': 'true' }),
    dom.el('button', '', '', { role: 'radio', 'data-value': 'responses', 'aria-checked': 'false' })
  )
  const baseUrlInput = dom.el('input', 'settings-router-base-url')
  const apiKeyInput = dom.el('input', 'settings-router-api-key')
  const keyBadge = dom.el('span', 'settings-router-key-badge')
  const tavilyKeyInput = dom.el('input', 'settings-tavily-api-key')
  const tavilyKeyBadge = dom.el('span', 'settings-tavily-key-badge')
  const modelsResetBtn = dom.el('button', 'settings-models-reset')
  const saveBtn = dom.el('button', 'settings-router-save')

  const mainSelect = createSelectNode(dom.el, 'settings-model-main-select')
  const mainCustomWrap = dom.el('div', 'settings-model-main-custom-wrap', '', { hidden: true })
  const mainCustomInput = dom.el('input', 'settings-model-main-custom')
  mainCustomWrap.append(mainCustomInput)
  const mainMeta = dom.el('div', 'settings-model-main-meta', '', { hidden: true })

  const fastSelect = createSelectNode(dom.el, 'settings-model-fast-select')
  const fastCustomWrap = dom.el('div', 'settings-model-fast-custom-wrap', '', { hidden: true })
  fastCustomWrap.append(dom.el('input', 'settings-model-fast-custom'))

  const classifierSelect = createSelectNode(dom.el, 'settings-model-classifier-select')
  const classifierCustomWrap = dom.el('div', 'settings-model-classifier-custom-wrap', '', { hidden: true })
  classifierCustomWrap.append(dom.el('input', 'settings-model-classifier-custom'))
  const classifierMeta = dom.el('div', 'settings-model-classifier-meta', '', { hidden: true })

  const embeddingSelect = createSelectNode(dom.el, 'settings-model-embedding-select')
  const embeddingCustomWrap = dom.el('div', 'settings-model-embedding-custom-wrap', '', { hidden: true })
  embeddingCustomWrap.append(dom.el('input', 'settings-model-embedding-custom'))
  const embeddingMeta = dom.el('div', 'settings-model-embedding-meta', '', { hidden: true })

  panel.append(
    authModeGroup, zipplyInfo, zipplyAuthed, zipplyUnauthed, zipplyUnauthedDesc, zipplySignin,
    refreshModelsBtn, guestCard, importGuestBtn, tavilyCard, apiModeGroup, baseUrlInput,
    apiKeyInput, keyBadge, tavilyKeyInput, tavilyKeyBadge, modelsResetBtn, saveBtn,
    mainSelect, mainCustomWrap, mainMeta, fastSelect, fastCustomWrap,
    classifierSelect, classifierCustomWrap, classifierMeta, embeddingSelect, embeddingCustomWrap, embeddingMeta
  )
  dom.body.append(panel)

  const savePayloads = []
  dom.windowMock.api = {
    auth: {
      getState: async () => ({
        authMode: 'zipply',
        sessionStatus: 'authenticated',
        profile: { displayName: 'Alex' },
        models: [
          { id: 'glm-5-3', display_name: 'GLM 5.3 Flash', category: 'chat', is_default: true },
          { id: 'jev-1-14', category: 'classifier' },
          { id: 'voyage-code-4', category: 'embeddings' }
        ]
      })
    },
    provider: {
      getStatus: async () => ({
        authMode: 'zipply',
        baseUrl: 'https://api.zipply.my/v1',
        apiMode: 'chat_completions',
        model: 'glm-5-3',
        fastModel: 'glm-5-3',
        classifierModel: 'jev-1-14',
        embeddingModel: 'voyage-code-4',
        voiceModel: 'gigaam-v4',
        hasKey: true,
        hasTavilyKey: false,
        customApi: {
          baseUrl: 'http://localhost:11434/v1',
          apiMode: 'chat_completions',
          model: 'qwen3-coder',
          fastModel: 'qwen3-flash',
          classifierModel: 'typesafe/jev-1.14',
          embeddingModel: 'text-embedding-3-small',
          hasKey: false,
          models: []
        }
      }),
      save: async payload => {
        savePayloads.push(payload)
        return {
          ...payload,
          hasKey: true,
          hasTavilyKey: false,
          customApi: { baseUrl: payload.baseUrl, apiMode: payload.apiMode, model: payload.model, fastModel: payload.fastModel, classifierModel: payload.classifierModel, embeddingModel: payload.embeddingModel, hasKey: true, models: [] }
        }
      }
    }
  }

  await loadAuthState()
  const section = mountProvidersModelsSection({
    root: dom.body,
    isOpen: () => true,
    showStatus: () => {},
    onStorageChanged: () => {},
    onCodeContextChanged: () => {}
  })
  await section.refresh()

  // Zipply mode hides Custom API cards and does NOT include manual custom sentinel in dropdown
  assert.equal(guestCard.hidden, true)
  assert.equal(mainCustomWrap.hidden, true)
  assert.equal(mainSelect.querySelector('[data-value="__custom__"]'), null)
  assert.equal(mainSelect.dataset.value, 'glm-5-3')

  // Switch to Custom API ("Свой API") -> restores saved customApi snapshot and enables manual ID option
  customModeBtn.click()
  assert.equal(guestCard.hidden, false)
  assert.equal(tavilyCard.hidden, false)
  assert.equal(baseUrlInput.value, 'http://localhost:11434/v1')
  assert.ok(mainSelect.querySelector('[data-value="__custom__"]'))

  mainSelect.querySelector('[data-value="__custom__"]').click()
  assert.equal(mainCustomWrap.hidden, false)
  mainCustomInput.value = 'local/my-custom-coder'

  saveBtn.click()
  await new Promise(resolve => setTimeout(resolve, 20))

  assert.equal(savePayloads.length, 1)
  assert.equal(savePayloads[0].authMode, 'guest')
  assert.equal(savePayloads[0].baseUrl, 'http://localhost:11434/v1')
  assert.equal(savePayloads[0].model, 'local/my-custom-coder')
})

test('mountProvidersModelsSection switches between API presets with isolated drafts, Anthropic mode, and embedding hint', async t => {
  const dom = createDomEnv(t)
  const { mountProvidersModelsSection, loadAuthState } = loadSettingsOverhaulBundle()

  const panel = dom.el('section', 'settings-panel-providers')
  const authModeGroup = dom.el('div', '', 'settings-segment-group', { 'data-setting': 'authMode', role: 'radiogroup' })
  authModeGroup.append(
    dom.el('button', 'settings-provider-mode-zipply', '', { role: 'radio', 'data-value': 'zipply', 'aria-checked': 'false' }),
    dom.el('button', 'settings-provider-mode-custom', '', { role: 'radio', 'data-value': 'guest', 'aria-checked': 'true' })
  )
  const zipplyInfo = dom.el('div', 'settings-provider-zipply-info', '', { hidden: true })
  const zipplyAuthed = dom.el('div', 'settings-provider-zipply-authed')
  const zipplyUnauthed = dom.el('div', 'settings-provider-zipply-unauthed', '', { hidden: true })
  const zipplyUnauthedDesc = dom.el('p', 'settings-provider-zipply-unauthed-desc')
  const zipplySignin = dom.el('button', 'settings-provider-zipply-signin')
  const refreshModelsBtn = dom.el('button', 'settings-provider-refresh-models')
  const guestCard = dom.el('div', 'settings-guest-connection-card')
  const presetSelect = createSelectNode(dom.el, 'settings-router-preset-select', 'openrouter')
  const importGuestBtn = dom.el('button', 'settings-guest-import-models')
  const tavilyCard = dom.el('div', 'settings-tavily-card')
  const apiModeGroup = dom.el('div', '', 'settings-segment-group', { 'data-setting': 'apiMode', role: 'radiogroup' })
  const chatSeg = dom.el('button', '', '', { role: 'radio', 'data-value': 'chat_completions', 'aria-checked': 'true' })
  const respSeg = dom.el('button', '', '', { role: 'radio', 'data-value': 'responses', 'aria-checked': 'false' })
  const antSeg = dom.el('button', '', '', { role: 'radio', 'data-value': 'anthropic_messages', 'aria-checked': 'false' })
  apiModeGroup.append(chatSeg, respSeg, antSeg)
  const baseUrlInput = dom.el('input', 'settings-router-base-url')
  const apiKeyInput = dom.el('input', 'settings-router-api-key')
  const keyBadge = dom.el('span', 'settings-router-key-badge')
  const tavilyKeyInput = dom.el('input', 'settings-tavily-api-key')
  const tavilyKeyBadge = dom.el('span', 'settings-tavily-key-badge')
  const modelsResetBtn = dom.el('button', 'settings-models-reset', '', { hidden: true })
  const saveBtn = dom.el('button', 'settings-router-save')

  const mainSelect = createSelectNode(dom.el, 'settings-model-main-select')
  const mainCustomWrap = dom.el('div', 'settings-model-main-custom-wrap', '', { hidden: true })
  mainCustomWrap.append(dom.el('input', 'settings-model-main-custom'))
  const mainMeta = dom.el('div', 'settings-model-main-meta', '', { hidden: true })
  const fastSelect = createSelectNode(dom.el, 'settings-model-fast-select')
  const fastCustomWrap = dom.el('div', 'settings-model-fast-custom-wrap', '', { hidden: true })
  fastCustomWrap.append(dom.el('input', 'settings-model-fast-custom'))
  const classifierSelect = createSelectNode(dom.el, 'settings-model-classifier-select')
  const classifierCustomWrap = dom.el('div', 'settings-model-classifier-custom-wrap', '', { hidden: true })
  classifierCustomWrap.append(dom.el('input', 'settings-model-classifier-custom'))
  const classifierMeta = dom.el('div', 'settings-model-classifier-meta', '', { hidden: true })
  const embeddingSelect = createSelectNode(dom.el, 'settings-model-embedding-select')
  const embeddingCustomWrap = dom.el('div', 'settings-model-embedding-custom-wrap', '', { hidden: true })
  embeddingCustomWrap.append(dom.el('input', 'settings-model-embedding-custom'))
  const embeddingNote = dom.el('p', 'settings-model-embedding-note', 'settings-row-desc settings-model-note', { hidden: true })
  const embeddingMeta = dom.el('div', 'settings-model-embedding-meta', '', { hidden: true })

  guestCard.append(presetSelect, importGuestBtn, baseUrlInput, apiModeGroup, apiKeyInput, keyBadge)
  panel.append(
    authModeGroup, zipplyInfo, zipplyAuthed, zipplyUnauthed, zipplyUnauthedDesc, zipplySignin,
    refreshModelsBtn, guestCard, tavilyCard, modelsResetBtn, saveBtn,
    mainSelect, mainCustomWrap, mainMeta, fastSelect, fastCustomWrap,
    classifierSelect, classifierCustomWrap, classifierMeta,
    embeddingSelect, embeddingCustomWrap, embeddingNote, embeddingMeta
  )
  dom.body.append(panel)

  const savePayloads = []
  dom.windowMock.api = {
    auth: {
      getState: async () => ({ authMode: 'guest', sessionStatus: 'signed_out', models: [] })
    },
    provider: {
      getStatus: async () => ({
        authMode: 'guest',
        presetId: 'openrouter',
        baseUrl: 'https://openrouter.ai/api/v1',
        apiMode: 'chat_completions',
        model: 'anthropic/claude-sonnet-4',
        fastModel: 'google/gemini-2.5-flash',
        classifierModel: 'openai/gpt-4.1-nano',
        embeddingModel: 'openai/text-embedding-3-small',
        voiceModel: 'gigaam-v4',
        hasKey: true,
        hasTavilyKey: false,
        models: [],
        customApi: {
          presetId: 'openrouter',
          baseUrl: 'https://openrouter.ai/api/v1',
          apiMode: 'chat_completions',
          model: 'anthropic/claude-sonnet-4',
          fastModel: 'google/gemini-2.5-flash',
          classifierModel: 'openai/gpt-4.1-nano',
          embeddingModel: 'openai/text-embedding-3-small',
          hasKey: true,
          models: [],
          presetProfiles: {
            openrouter: {
              baseUrl: 'https://openrouter.ai/api/v1',
              apiMode: 'chat_completions',
              model: 'anthropic/claude-sonnet-4',
              fastModel: 'google/gemini-2.5-flash',
              classifierModel: 'openai/gpt-4.1-nano',
              embeddingModel: 'openai/text-embedding-3-small',
              hasKey: true,
              models: []
            }
          }
        }
      }),
      save: async payload => {
        savePayloads.push(payload)
        return {
          ...payload,
          hasKey: true,
          hasTavilyKey: false,
          customApi: {
            presetId: payload.presetId,
            baseUrl: payload.baseUrl,
            apiMode: payload.apiMode,
            model: payload.model,
            fastModel: payload.fastModel,
            classifierModel: payload.classifierModel,
            embeddingModel: payload.embeddingModel,
            hasKey: true,
            models: [],
            presetProfiles: {}
          }
        }
      }
    }
  }

  await loadAuthState()
  const section = mountProvidersModelsSection({
    root: dom.body,
    isOpen: () => true,
    showStatus: () => {},
    onStorageChanged: () => {},
    onCodeContextChanged: () => {}
  })
  await section.refresh()

  const presetOptions = presetSelect.querySelectorAll('[role="option"]')
  assert.equal(presetOptions.length, 16)
  assert.equal(presetSelect.dataset.value, 'openrouter')
  assert.match(presetSelect.querySelector('[data-value="openrouter"]').textContent, /Ключ/)
  assert.equal(antSeg.hidden, true)

  // Switch to Anthropic -> URL, native format, placeholder, embedding hint, and starter model update
  presetSelect.querySelector('[data-value="anthropic"]').click()
  assert.equal(presetSelect.dataset.value, 'anthropic')
  assert.equal(baseUrlInput.value, 'https://api.anthropic.com/v1')
  assert.equal(apiKeyInput.placeholder, 'sk-ant-...')
  assert.equal(antSeg.getAttribute('aria-checked'), 'true')
  assert.equal(chatSeg.hidden, true)
  assert.equal(respSeg.hidden, true)
  assert.equal(antSeg.hidden, false)
  assert.equal(embeddingNote.hidden, false)
  assert.equal(mainSelect.dataset.value, 'claude-sonnet-4-5')

  // Unsaved draft preserved across preset switch
  apiKeyInput.value = 'sk-ant-draft-key'
  presetSelect.querySelector('[data-value="openrouter"]').click()
  assert.equal(baseUrlInput.value, 'https://openrouter.ai/api/v1')
  presetSelect.querySelector('[data-value="anthropic"]').click()
  assert.equal(apiKeyInput.value, 'sk-ant-draft-key')

  saveBtn.click()
  await new Promise(resolve => setTimeout(resolve, 20))
  assert.equal(savePayloads[0].presetId, 'anthropic')
  assert.equal(savePayloads[0].apiMode, 'anthropic_messages')
  assert.equal(savePayloads[0].embeddingModel, '')

  // Typing a custom Base URL auto-switches preset dropdown to 'custom'
  baseUrlInput.value = 'https://proxy.custom.local/v1'
  baseUrlInput.dispatchEvent({ type: 'input', bubbles: true })
  assert.equal(presetSelect.dataset.value, 'custom')
  assert.equal(chatSeg.hidden, false)
  assert.equal(antSeg.hidden, false)
})
