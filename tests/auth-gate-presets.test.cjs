const { test } = require('node:test')
const assert = require('node:assert/strict')
const { buildSync } = require('esbuild')
const EventEmitter = require('node:events')
const Module = require('node:module')
const path = require('node:path')

function createAuthGateDom(t) {
  class FakeClassList {
    constructor(el) { this.el = el }
    _set() { return new Set((this.el.className || '').split(/\s+/).filter(Boolean)) }
    add(...names) { const s = this._set(); names.forEach(n => s.add(n)); this.el.className = [...s].join(' ') }
    remove(...names) { const s = this._set(); names.forEach(n => s.delete(n)); this.el.className = [...s].join(' ') }
    contains(name) { return this._set().has(name) }
  }

  class FakeElement {
    constructor(tagName, id = '', className = '') {
      this.tagName = tagName.toUpperCase()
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
      this.placeholder = ''
      this.disabled = false
      this.hidden = false
      this.title = ''
      this.type = ''
      this.offsetHeight = 120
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
    replaceChildren(...nodes) {
      this.children = []
      this._textContent = ''
      this.append(...nodes)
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
    removeAttribute(k) {
      this.attributes.delete(k)
      if (k === 'hidden') this.hidden = false
      else if (k.startsWith('data-')) {
        const key = k.slice(5).replace(/-([a-z])/g, (_, ch) => ch.toUpperCase())
        delete this.dataset[key]
      }
    }
    getBoundingClientRect() { return { height: 120, width: 320 } }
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
    contains(other) {
      let cur = other
      while (cur) {
        if (cur === this) return true
        cur = cur.parentNode
      }
      return false
    }
    _matches(sel) {
      return sel.split(',').some(branch => {
        let rest = branch.trim()
        while (rest.length > 0) {
          if (rest.startsWith('#')) {
            const m = rest.match(/^#([a-zA-Z0-9_-]+)/)
            if (!m || this.id !== m[1]) return false
            rest = rest.slice(m[0].length)
          } else if (rest.startsWith('.')) {
            const m = rest.match(/^\.([a-zA-Z0-9_-]+)/)
            if (!m || !this.classList.contains(m[1])) return false
            rest = rest.slice(m[0].length)
          } else if (rest.startsWith('[')) {
            const m = rest.match(/^\[([^=\]]+)(?:=['"]?([^'"\]]*)['"]?)?\]/)
            if (!m) return false
            const actual = this.getAttribute(m[1].trim())
            if (m[2] !== undefined ? actual !== m[2] : actual == null) return false
            rest = rest.slice(m[0].length)
          } else {
            const m = rest.match(/^([a-zA-Z0-9_-]+)/)
            if (!m || this.tagName !== m[1].toUpperCase()) return false
            rest = rest.slice(m[0].length)
          }
        }
        return true
      })
    }
    closest(sel) {
      let cur = this
      while (cur) {
        if (cur._matches(sel)) return cur
        cur = cur.parentNode
      }
      return null
    }
    querySelectorAll(sel) {
      const out = []
      const walk = node => {
        for (const c of node.children) {
          if (c._matches(sel)) out.push(c)
          walk(c)
        }
      }
      walk(this)
      return out
    }
    querySelector(sel) { return this.querySelectorAll(sel)[0] ?? null }
  }

  const body = new FakeElement('body')
  const el = (tag, id = '', className = '', attrs = {}) => {
    const node = new FakeElement(tag, id, className)
    for (const [k, v] of Object.entries(attrs)) {
      if (k === 'hidden') node.hidden = Boolean(v)
      else node.setAttribute(k, v)
    }
    return node
  }

  const gate = el('div', 'auth-gate')
  const card = el('div', '', 'auth-gate-card')
  const title = el('h1', 'auth-gate-title')
  const subtitle = el('p', 'auth-gate-subtitle')
  const error = el('div', 'auth-gate-error', '', { hidden: true })
  const stage = el('div', 'auth-gate-stage', 'auth-gate-stage')
  const choices = el('div', 'auth-gate-choices')
  const zipplyBtn = el('button', 'auth-gate-zipply')
  const openGuestBtn = el('button', 'auth-gate-guest')
  choices.append(zipplyBtn, openGuestBtn)

  const authorizing = el('div', 'auth-gate-authorizing', '', { hidden: true })
  const guestForm = el('form', 'auth-gate-guest-form', '', { hidden: true })

  const presetSelect = el('div', 'auth-guest-preset-select', 'zipply-select auth-gate-select', { 'data-value': 'custom' })
  const presetTrigger = el('button', 'auth-guest-preset-trigger', 'zipply-select-trigger', { 'aria-expanded': 'false' })
  presetTrigger.append(el('span', '', 'zipply-select-value'))
  const presetMenu = el('div', '', 'zipply-dropdown-menu', { role: 'listbox', hidden: true })
  presetSelect.append(presetTrigger, presetMenu)

  const baseUrlInput = el('input', 'auth-guest-base-url')
  const apiKeyInput = el('input', 'auth-guest-api-key')
  const modelInput = el('input', 'auth-guest-model')
  modelInput.value = 'gpt-4.1'
  const submitBtn = el('button', 'auth-guest-submit')
  const skipBtn = el('button', 'auth-guest-skip')
  const backBtn = el('button', 'auth-guest-back')

  guestForm.append(presetSelect, baseUrlInput, apiKeyInput, modelInput, submitBtn, skipBtn, backBtn)
  stage.append(choices, authorizing, guestForm)
  card.append(title, subtitle, error, stage)
  gate.append(card)
  body.append(gate)
  // The auth gate also syncs the account usage popover on guest transitions.
  const usageCard = el('div', 'usage-card')
  usageCard.hidePopover = () => { usageCard.hidden = true }
  usageCard.append(el('div', 'usage-title'), el('div', 'usage-rows'), el('div', 'usage-error'),
    el('button', 'usage-topup'), el('button', 'usage-settings'))
  body.append(el('button', 'sidebar-usage'), usageCard)

  const winEmitter = new EventEmitter()
  const storage = new Map()
  const windowMock = {
    matchMedia: () => ({ matches: true }),
    addEventListener: (type, fn) => winEmitter.on(type, fn),
    removeEventListener: (type, fn) => winEmitter.removeListener(type, fn),
    dispatchEvent: ev => { winEmitter.emit(ev.type, ev); return true },
    setTimeout,
    clearTimeout,
    api: null
  }
  const documentMock = {
    body,
    createElement: tag => new FakeElement(tag),
    getElementById: id => body.querySelector(`#${id}`),
    querySelector: sel => body.querySelector(sel),
    querySelectorAll: sel => body.querySelectorAll(sel)
  }
  const CustomEventShim = class {
    constructor(type, init = {}) {
      this.type = type
      this.detail = init.detail
    }
  }
  const localStorageMock = {
    getItem: k => (storage.has(k) ? storage.get(k) : null),
    setItem: (k, v) => storage.set(k, String(v)),
    removeItem: k => storage.delete(k)
  }

  const saved = {
    document: global.document,
    window: global.window,
    CustomEvent: global.CustomEvent,
    localStorage: global.localStorage
  }
  global.document = documentMock
  global.window = windowMock
  global.CustomEvent = CustomEventShim
  global.localStorage = localStorageMock

  t.after(() => {
    global.document = saved.document
    global.window = saved.window
    global.CustomEvent = saved.CustomEvent
    global.localStorage = saved.localStorage
  })

  return {
    windowMock,
    stage,
    openGuestBtn,
    guestForm,
    presetSelect,
    presetTrigger,
    baseUrlInput,
    apiKeyInput,
    modelInput
  }
}

test('auth-gate preset selector populates Base URL, model, dropdown overflow flag, and saves Anthropic apiMode', async t => {
  const dom = createAuthGateDom(t)
  const savedPayloads = []
  dom.windowMock.api = {
    auth: {
      getState: async () => ({ authMode: 'unselected', sessionStatus: 'signed_out', models: [], lastError: null }),
      onStateChanged: () => () => {},
      enterGuestMode: async () => ({ authMode: 'guest', sessionStatus: 'signed_out', models: [], lastError: null })
    },
    provider: {
      getStatus: async () => ({
        authMode: 'unselected',
        presetId: 'custom',
        baseUrl: '',
        apiMode: 'chat_completions',
        model: 'gpt-4.1',
        fastModel: 'gpt-4.1-mini',
        classifierModel: 'typesafe/jev-1.14',
        embeddingModel: 'text-embedding-3-small',
        voiceModel: 'gigaam-v4',
        hasKey: false,
        hasTavilyKey: false,
        hasFishAudioKey: false,
        fishAudioVoiceId: '',
        fishAudioEnabled: true
      }),
      save: async payload => {
        savedPayloads.push(payload)
        return payload
      }
    }
  }

  const built = buildSync({
    entryPoints: ['src/renderer/src/auth-gate.ts'],
    bundle: true,
    platform: 'node',
    format: 'cjs',
    write: false,
    packages: 'external',
    loader: { '.png': 'dataurl' }
  })
  const mod = new Module(path.resolve('src/renderer/src/auth-gate.ts'), module)
  mod.filename = path.resolve('src/renderer/src/auth-gate.ts')
  mod.paths = module.paths
  mod._compile(built.outputFiles[0].text, mod.filename)

  await new Promise(resolve => setTimeout(resolve, 20))
  dom.openGuestBtn.click()
  await new Promise(resolve => setTimeout(resolve, 20))

  const presetOptions = dom.presetSelect.querySelectorAll('[role="option"]')
  assert.equal(presetOptions.length, 16)

  dom.presetTrigger.click()
  assert.equal(dom.stage.dataset.dropdownOpen, 'true')

  dom.presetSelect.querySelector('[data-value="anthropic"]').click()
  assert.equal(dom.stage.dataset.dropdownOpen, 'false')
  assert.equal(dom.baseUrlInput.value, 'https://api.anthropic.com/v1')
  assert.equal(dom.apiKeyInput.placeholder, 'sk-ant-...')
  assert.equal(dom.modelInput.value, 'claude-sonnet-4-5')

  dom.apiKeyInput.value = 'sk-ant-gate-1'
  dom.guestForm.dispatchEvent({ type: 'submit', bubbles: true, preventDefault() {} })
  await new Promise(resolve => setTimeout(resolve, 20))

  assert.equal(savedPayloads.length, 1)
  assert.equal(savedPayloads[0].authMode, 'guest')
  assert.equal(savedPayloads[0].presetId, 'anthropic')
  assert.equal(savedPayloads[0].baseUrl, 'https://api.anthropic.com/v1')
  assert.equal(savedPayloads[0].apiMode, 'anthropic_messages')
  assert.equal(savedPayloads[0].model, 'claude-sonnet-4-5')
  assert.equal(savedPayloads[0].apiKey, 'sk-ant-gate-1')
})
