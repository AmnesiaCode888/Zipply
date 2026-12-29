const { test } = require('node:test')
const assert = require('node:assert/strict')
const { buildSync } = require('esbuild')
const Module = require('node:module')
const path = require('node:path')

function loadPluginsUiBundle() {
  const result = buildSync({
    stdin: {
      contents: `
        export { bindSectionSwitcher } from './src/renderer/src/section-switcher.ts'
        export { mountPluginsWorkspace } from './src/renderer/src/plugins/plugins-view.ts'
        export * as mcpService from './src/renderer/src/services/mcpService.ts'
      `,
      resolveDir: path.resolve(__dirname, '..'),
      loader: 'ts'
    },
    bundle: true,
    platform: 'node',
    format: 'cjs',
    write: false,
    packages: 'external'
  })
  const mod = new Module(path.resolve(__dirname, 'virtual-plugins-ui.cjs'), module)
  mod.filename = mod.id
  mod.paths = module.paths
  mod._compile(result.outputFiles[0].text, mod.filename)
  return mod.exports
}

function createFakeDomEnvironment() {
  const listeners = new Map()
  const storageMap = new Map()

  class FakeClassList {
    constructor(node) { this.node = node; this.set = new Set() }
    add(...names) { names.forEach(n => n && this.set.add(n)); this.sync() }
    remove(...names) { names.forEach(n => this.set.delete(n)); this.sync() }
    toggle(name, force) {
      if (force === true) this.set.add(name)
      else if (force === false) this.set.delete(name)
      else if (this.set.has(name)) this.set.delete(name)
      else this.set.add(name)
      this.sync()
    }
    contains(name) { return this.set.has(name) }
    sync() { this.node._className = [...this.set].join(' ') }
    setFromString(val) { this.set = new Set(String(val).split(/\s+/).filter(Boolean)); this._syncRaw(val) }
    _syncRaw(val) { this.node._className = val }
  }

  class FakeElement {
    constructor(tagName, ownerDoc) {
      this.tagName = tagName.toUpperCase()
      this.ownerDocument = ownerDoc
      this.id = ''
      this._className = ''
      this.classList = new FakeClassList(this)
      this.attributes = new Map()
      this.dataset = {}
      this.children = []
      this.parentNode = null
      this.hidden = false
      this.inert = false
      this.disabled = false
      this.value = ''
      this.type = ''
      this.placeholder = ''
      this.rows = 0
      this.textContent = ''
      this.style = { setProperty() {}, removeProperty() {} }
      this.listeners = new Map()
      this.focused = false
    }
    get textContent() { return (this._text || '') + this.children.map(c=>c.textContent).join('') }
    set textContent(value) { this._text = String(value ?? ''); this.children = [] }
    showModal() { this.open = true; this.setAttribute('open','') }
    close(value) { this.returnValue = value; this.open = false; this.removeAttribute('open') }
    get className() { return this._className }
    set className(val) { this.classList.setFromString(val) }
    get parentElement() { return this.parentNode }
    remove() {
      if (!this.parentNode) return
      this.parentNode.children = this.parentNode.children.filter(c => c !== this)
      this.parentNode = null
    }
    insertBefore(node, refNode) {
      if (node.parentNode) {
        node.parentNode.children = node.parentNode.children.filter(c => c !== node)
      }
      node.parentNode = this
      const idx = refNode ? this.children.indexOf(refNode) : -1
      if (idx >= 0) this.children.splice(idx, 0, node)
      else this.children.push(node)
      return node
    }
    setAttribute(k, v) {
      const key = String(k)
      const val = String(v)
      this.attributes.set(key, val)
      if (key === 'id') this.id = val
      if (key === 'class') this.className = val
      if (key === 'hidden') this.hidden = true
      if (key === 'inert') this.inert = true
      if (key.startsWith('data-')) {
        const camel = key.slice(5).replace(/-([a-z])/g, (_, c) => c.toUpperCase())
        this.dataset[camel] = val
      }
    }
    getAttribute(k) { return this.attributes.has(k) ? this.attributes.get(k) : null }
    hasAttribute(k) { return this.attributes.has(k) }
    removeAttribute(k) {
      this.attributes.delete(k)
      if (k === 'hidden') this.hidden = false
      if (k === 'inert') this.inert = false
    }
    toggleAttribute(k, force) {
      if (force === undefined) {
        if (this.hasAttribute(k)) this.removeAttribute(k)
        else this.setAttribute(k, '')
      } else if (force) this.setAttribute(k, '')
      else this.removeAttribute(k)
    }
    append(...nodes) {
      for (const node of nodes) {
        if (typeof node === 'string') {
          this._text += node
          continue
        }
        if (node.parentNode) {
          node.parentNode.children = node.parentNode.children.filter(c => c !== node)
        }
        node.parentNode = this
        this.children.push(node)
      }
    }
    replaceChildren(...nodes) {
      this.children.forEach(c => { c.parentNode = null })
      this.children = []
      if (nodes.length === 0) this.textContent = ''
      else this.append(...nodes)
    }
    addEventListener(type, fn) {
      if (!this.listeners.has(type)) this.listeners.set(type, new Set())
      this.listeners.get(type).add(fn)
    }
    removeEventListener(type, fn) {
      this.listeners.get(type)?.delete(fn)
    }
    dispatchEvent(event) {
      event.target = event.target || this
      event.currentTarget = this
      if (!event.preventDefault) event.preventDefault = () => { event.defaultPrevented = true }
      const set = this.listeners.get(event.type)
      if (set) {
        for (const fn of [...set]) fn(event)
      }
      if (event.bubbles !== false && this.parentNode) {
        this.parentNode.dispatchEvent(event)
      }
    }
    click() {
      if (this.disabled) return
      this.dispatchEvent({ type: 'click', bubbles: true, target: this })
    }
    focus() {
      this.focused = true
      this.ownerDocument.activeElement = this
    }
    scrollIntoView() {}
    closest(selector) {
      let cur = this
      while (cur) {
        if (matchesSelector(cur, selector)) return cur
        cur = cur.parentNode
      }
      return null
    }
    contains(node) {
      if (node === this) return true
      return this.children.some(child => child.contains(node))
    }
    querySelector(selector) {
      return this.querySelectorAll(selector)[0] ?? null
    }
    querySelectorAll(selector) {
      const out = []
      const visit = (node) => {
        for (const child of node.children) {
          if (matchesSelector(child, selector)) out.push(child)
          visit(child)
        }
      }
      visit(this)
      return out
    }
  }

  function matchesSelector(node, selector) {
    return selector.split(',').map(s => s.trim()).filter(Boolean).some(part => {
      if (part.startsWith('#')) return node.id === part.slice(1)
      if (part.startsWith('.')) return node.classList.contains(part.slice(1))
      const attrMatch = part.match(/^\[([a-zA-Z0-9_-]+)(?:=['"]?([^'"\]]+)['"]?)?\]$/)
      if (attrMatch) {
        const val = attrMatch[1].startsWith('data-')
          ? node.dataset[attrMatch[1].slice(5).replace(/-([a-z])/g, (_, c) => c.toUpperCase())]
          : node.getAttribute(attrMatch[1])
        return attrMatch[2] !== undefined ? val === attrMatch[2] : val !== null && val !== undefined
      }
      return node.tagName.toLowerCase() === part.toLowerCase()
    })
  }

  const doc = {
    body: null,
    documentElement: new FakeElement('html', null),
    activeElement: null,
    createElement(tag) { return new FakeElement(tag, doc) },
    querySelector(sel) { return doc.body.querySelector(sel) },
    querySelectorAll(sel) { return doc.body.querySelectorAll(sel) }
  }
  doc.body = new FakeElement('body', doc)

  const win = {
    document: doc,
    matchMedia: () => ({ matches: false }),
    localStorage: {
      getItem: k => storageMap.get(k) ?? null,
      setItem: (k, v) => storageMap.set(k, String(v)),
      removeItem: k => storageMap.delete(k),
      keys: () => [...storageMap.keys()]
    },
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, new Set())
      listeners.get(type).add(fn)
    },
    removeEventListener(type, fn) {
      listeners.get(type)?.delete(fn)
    },
    dispatchEvent(event) {
      const set = listeners.get(event.type)
      if (set) {
        for (const fn of [...set]) fn(event)
      }
      return true
    },
    setTimeout,
    clearTimeout,
    api: undefined
  }

  global.document = doc
  global.window = win
  global.localStorage = win.localStorage
  global.CustomEvent = class CustomEvent {
    constructor(type, init = {}) {
      this.type = type
      this.detail = init.detail
      this.defaultPrevented = false
    }
    preventDefault() { this.defaultPrevented = true }
  }

  return { doc, win, FakeElement, storageMap }
}

test('Plugins workspace mounts empty state, applies quick presets, saves HTTP & Stdio servers, imports JSON, tests tools, and deletes safely', async () => {
  const { doc, win } = createFakeDomEnvironment()
  const serverRecords = new Map()

  win.api = {
    storage: {
      get: () => ({ exists: false, value: null }),
      set: () => ({ ok: true }),
      keys: () => ({ keys: [] })
    },
    mcp: {
      list: async () => ({ servers: [...serverRecords.values()], storagePath: 'C:/userData/mcp-servers.json' }),
      saveServer: async (input) => {
        const id = input.id || String(input.name || 'server').toLowerCase().replace(/[^a-z0-9]+/g, '-')
        const prev = serverRecords.get(id)
        const record = {
          id,
          name: input.name || 'Context7',
          enabled: input.enabled ?? true,
          transport: input.transport,
          trustPolicy: input.trustPolicy || 'ask',
          ...(input.url ? { url: input.url } : {}),
          headers: (input.headers || []).map(h => ({
            key: h.key,
            isSecret: Boolean(h.isSecret),
            ...(h.isSecret ? {} : { value: h.value || '' }),
            hasValue: Boolean(h.value) || Boolean(prev?.headers?.find(p => p.key === h.key)?.hasValue && !h.clearSecret)
          })),
          ...(input.command ? { command: input.command } : {}),
          args: input.args || [],
          ...(input.cwd ? { cwd: input.cwd } : {}),
          env: (input.env || []).map(e => ({
            key: e.key,
            isSecret: Boolean(e.isSecret),
            ...(e.isSecret ? {} : { value: e.value || '' }),
            hasValue: Boolean(e.value)
          })),
          createdAt: prev?.createdAt || 1,
          updatedAt: 2
        }
        serverRecords.set(id, record)
        return record
      },
      toggleServer: async (id, enabled) => {
        const cur = serverRecords.get(id)
        cur.enabled = enabled
        return cur
      },
      deleteServer: async (id) => {
        return { ok: serverRecords.delete(id) }
      },
      importJson: async (rawJson) => {
        const parsed = JSON.parse(rawJson)
        const importedIds = []
        for (const [name, cfg] of Object.entries(parsed.mcpServers || {})) {
          const id = name.toLowerCase()
          serverRecords.set(id, {
            id,
            name,
            enabled: cfg.enabled ?? true,
            transport: cfg.url ? 'http' : 'stdio',
            trustPolicy: 'ask',
            ...(cfg.url ? { url: cfg.url } : {}),
            headers: [],
            ...(cfg.command ? { command: cfg.command } : {}),
            args: cfg.args || [],
            env: [],
            createdAt: 1,
            updatedAt: 2
          })
          importedIds.push(id)
        }
        return { snapshot: { servers: [...serverRecords.values()] }, importedIds, warnings: [] }
      },
      testServer: async (id) => {
        const cur = serverRecords.get(id)
        cur.lastTest = {
          status: 'connected',
          testedAt: Date.now(),
          serverName: cur.name,
          toolCount: 2,
          tools: [
            { name: 'resolve_library', description: 'Find package docs', readOnlyHint: true },
            { name: 'query_docs', description: 'Query library docs', readOnlyHint: true }
          ]
        }
        return cur
      }
    }
  }

  const { mountPluginsWorkspace } = loadPluginsUiBundle()
  const host = doc.createElement('section')
  host.id = 'plugins-workspace'
  doc.body.append(host)

  const view = mountPluginsWorkspace(host)
  await view.activate()

  // Empty state + presets visible initially
  const emptyState = host.querySelector('#plugins-empty-state')
  assert.equal(emptyState.hidden, false)
  const presets = emptyState.querySelectorAll('.plugins-preset-btn')
  assert.equal(presets.length, 4)

  // Click first preset (Context7) -> pre-fills editor and submits
  presets[0].click()
  const editor = host.querySelector('#plugins-mcp-editor')
  assert.equal(editor.hidden, false)
  assert.equal(host.querySelector('#plugins-input-url').value, 'https://mcp.context7.com/mcp')

  host.querySelector('#plugins-form-save').click()
  await new Promise(r => setTimeout(r, 15))
  assert.equal(emptyState.hidden, true)

  // Test server button discovers tools and allows toggling drawer
  const testBtn = host.querySelector('.plugins-server-test')
  assert.equal(testBtn.disabled, true)
  assert.equal([...serverRecords.values()][0].enabled, false)
  host.querySelector('.settings-switch').click()
  assert.equal([...serverRecords.values()][0].enabled, false)
  doc.querySelector('.decision-allow').click()
  await new Promise(resolve => setImmediate(resolve))
  assert.equal([...serverRecords.values()][0].enabled, true)
  testBtn.click()
  await new Promise(r => setTimeout(r, 15))
  const toolsToggle = host.querySelector('.plugins-server-tools-toggle')
  assert.ok(toolsToggle)
  toolsToggle.click()
  assert.equal(host.querySelectorAll('.plugins-tool-item').length, 2)

  // Import JSON flow
  host.querySelector('#plugins-json-btn').click()
  assert.equal(editor.dataset.editorMode, 'json')
  const jsonInput = host.querySelector('#plugins-json-input')
  jsonInput.value = JSON.stringify({
    mcpServers: {
      linear: { url: 'https://mcp.linear.app/mcp' }
    }
  })
  jsonInput.dispatchEvent({ type: 'input', bubbles: true })
  assert.match(host.querySelector('#plugins-json-preview').textContent, /1/)
  host.querySelector('#plugins-json-submit').click()
  await new Promise(r => setTimeout(r, 15))
  assert.equal(host.querySelectorAll('.plugins-server-card').length, 2)
  assert.equal(serverRecords.get('linear').enabled, false)

  // Verify in-place toggle updates switch without replacing card DOM node
  const cardBeforeToggle = host.querySelector('.plugins-server-card')
  host.querySelector('.settings-switch').click()
  await new Promise(r => setTimeout(r, 15))
  assert.equal(host.querySelector('.plugins-server-card'), cardBeforeToggle)
  assert.equal(cardBeforeToggle.dataset.enabled, 'false')

  // Removing a server requires confirmation in a separate dialog.
  const delBtn = host.querySelector('.plugins-server-delete')
  delBtn.click()
  assert.equal(doc.querySelector('.decision-dialog').open, true)
  assert.equal(host.querySelectorAll('.plugins-server-card').length, 2)
  doc.querySelector('.decision-danger').click()
  await new Promise(r => setTimeout(r, 15))
  assert.equal(host.querySelectorAll('.plugins-server-card').length, 1)

  // Escape closes open editor cleanly before leaving section
  host.querySelector('#plugins-add-btn').click()
  assert.equal(editor.hidden, false)
  win.dispatchEvent(new CustomEvent('keydown', {}))
  win.dispatchEvent(Object.assign(new CustomEvent('keydown'), { key: 'Escape' }))
  assert.equal(editor.hidden, true)

  // Save a Stdio server with single-line command splitting
  host.querySelector('#plugins-add-btn').click()
  const stdioSeg = [...host.querySelectorAll('.settings-segment')].find(btn => btn.dataset.value === 'stdio')
  stdioSeg.click()
  host.querySelector('#plugins-input-command').value = 'npx -y @modelcontextprotocol/server-filesystem C:/Repo'
  host.querySelector('#plugins-form-save').click()
  await new Promise(r => setTimeout(r, 15))
  const savedStdio = [...serverRecords.values()].find(s => s.transport === 'stdio')
  assert.equal(savedStdio.command, 'npx')
  assert.deepEqual(savedStdio.args, ['-y', '@modelcontextprotocol/server-filesystem', 'C:/Repo'])
})

test('bindSectionSwitcher switches smoothly between workspace and plugins and restores panels', async () => {
  const { doc, win } = createFakeDomEnvironment()
  const { bindSectionSwitcher } = loadPluginsUiBundle()

  const workspaceBtn = doc.createElement('button')
  const voiceBtn = doc.createElement('button')
  const pluginsBtn = doc.createElement('button')
  const voiceHost = doc.createElement('section')
  const pluginsHost = doc.createElement('section')
  pluginsHost.hidden = true
  pluginsHost.inert = true
  const chatFeed = doc.createElement('div')
  chatFeed.className = 'chat-feed'
  doc.body.append(workspaceBtn, voiceBtn, pluginsBtn, voiceHost, pluginsHost, chatFeed)

  let sidebarOpen = true
  let rightOpen = true
  const switcher = bindSectionSwitcher({
    workspaceButton: workspaceBtn,
    voiceButton: voiceBtn,
    voiceHost,
    pluginsButton: pluginsBtn,
    pluginsHost,
    sidebarPanel: { isOpen: () => sidebarOpen, setOpen: v => { sidebarOpen = v } },
    workspacePanel: { isOpen: () => rightOpen, setOpen: v => { rightOpen = v } }
  })

  assert.equal(switcher.getSection(), 'workspace')
  await switcher.setSection('plugins')
  assert.equal(doc.body.dataset.section, 'plugins')
  assert.equal(pluginsBtn.getAttribute('aria-pressed'), 'true')
  assert.equal(sidebarOpen, false)
  assert.equal(rightOpen, false)
  assert.equal(chatFeed.hidden, true)
  assert.equal(pluginsHost.hidden, false)

  // Clicking plugins button again returns to workspace and restores saved panel states
  pluginsBtn.click()
  await new Promise(r => setTimeout(r, 10))
  assert.equal(switcher.getSection(), 'workspace')
  assert.equal(doc.body.dataset.section, 'workspace')
  assert.equal(pluginsBtn.getAttribute('aria-pressed'), 'false')
  assert.equal(sidebarOpen, true)
  assert.equal(rightOpen, true)
  assert.equal(pluginsHost.hidden, true)
  assert.equal(chatFeed.hidden, false)
})
