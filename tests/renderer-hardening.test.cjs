const { test } = require('node:test')
const assert = require('node:assert/strict')
const { buildSync } = require('esbuild')
const EventEmitter = require('node:events')
const fs = require('node:fs')
const Module = require('node:module')
const path = require('node:path')

function load(file, mocks = {}) {
  const result = buildSync({
    entryPoints: [file],
    bundle: true,
    platform: 'node',
    format: 'cjs',
    write: false,
    packages: 'external',
    external: Object.keys(mocks),
    banner: {
      js: 'var __emptyGlob = function() { return {}; };'
    },
    define: {
      'import.meta.glob': '__emptyGlob',
      'import.meta.url': '"file:///test"'
    }
  })
  const mod = new Module(path.resolve(file), module)
  mod.filename = path.resolve(file)
  mod.paths = module.paths
  const origLoad = Module._load
  Module._load = function (request, parent, isMain) {
    if (Object.prototype.hasOwnProperty.call(mocks, request)) return mocks[request]
    return origLoad.call(this, request, parent, isMain)
  }
  try {
    mod._compile(result.outputFiles[0].text, mod.filename)
  } finally {
    Module._load = origLoad
  }
  return mod.exports
}

function createMinimalDomEnv() {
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

  class FakeNode {
    constructor(tagName) {
      this.tagName = (tagName || 'div').toUpperCase()
      this.children = []
      this.parentNode = null
      this.dataset = {}
      this.style = { setProperty() {}, removeProperty() {} }
      this.className = ''
      this.classList = new FakeClassList(this)
      this.attributes = new Map()
      this._emitter = new EventEmitter()
      this.scrollTop = 0
      this._textContent = ''
      this.disabled = false
      this.hidden = false
      this.paused = true
      this.ended = false
      this.currentTime = 0
      this.duration = 0
      this.src = ''
      this.open = false
    }
    get ownerDocument() { return documentMock }
    get isConnected() { return body.contains(this) }
    get parentElement() { return this.parentNode }
    get lastElementChild() { return this.children.at(-1) ?? null }
    contains(node) { return this === node || this.children.some(c => c.contains?.(node)) }
    scrollTo(x, y) { this.scrollLeft = x; this.scrollTop = y }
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
        if (typeof n === 'string') {
          this._textContent += n
          continue
        }
        if (n.tagName === 'FRAGMENT') {
          this.append(...n.children)
          continue
        }
        n.parentNode = this
        this.children.push(n)
      }
    }
    appendChild(node) {
      this.append(node)
      return node
    }
    prepend(...nodes) {
      const flat = []
      for (const n of nodes) {
        if (n == null) continue
        if (n.tagName === 'FRAGMENT') flat.push(...n.children)
        else if (typeof n !== 'string') flat.push(n)
      }
      for (const n of flat) n.parentNode = this
      this.children.unshift(...flat)
    }
    insertBefore(node, ref) {
      if (node.tagName === 'FRAGMENT') {
        for (const child of [...node.children]) this.insertBefore(child, ref)
        return node
      }
      node.parentNode = this
      const idx = ref ? this.children.indexOf(ref) : -1
      if (idx === -1) this.children.push(node)
      else this.children.splice(idx, 0, node)
      return node
    }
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
      if (k.startsWith('data-')) {
        const key = k.slice(5).replace(/-([a-z])/g, (_, ch) => ch.toUpperCase())
        this.dataset[key] = val
      }
    }
    getAttribute(k) { return this.attributes.get(k) ?? null }
    hasAttribute(k) { return this.attributes.has(k) }
    removeAttribute(k) { this.attributes.delete(k) }
    toggleAttribute(k, force = !this.hasAttribute(k)) {
      if (force) this.setAttribute(k, '')
      else this.removeAttribute(k)
      return force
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
    focus() {}
    scrollIntoView() {}
    getContext() { return null }
    showModal() { this.open = true }
    close() { this.open = false }
    _matches(sel) {
      return sel.split(',').some(raw => {
        let s = raw.trim()
        if (!s) return false
        const parts = s.split(/(?=[.#\[])/)
        for (const p of parts) {
          if (p.startsWith('.')) { if (!this.classList.contains(p.slice(1))) return false }
          else if (p.startsWith('[')) {
            const m = p.match(/^\[([^=\]]+)(?:=['"]?([^'"\]]+)['"]?)?\]$/)
            if (!m) return false
            const actual = m[1].startsWith('data-')
              ? this.dataset[m[1].slice(5).replace(/-([a-z])/g, (_, ch) => ch.toUpperCase())]
              : this.getAttribute(m[1])
            if (m[2] !== undefined ? actual !== m[2] : actual == null) return false
          } else {
            if (this.tagName !== p.toUpperCase()) return false
          }
        }
        return true
      })
    }
    closest(sel) {
      let cur = this
      while (cur) {
        if (cur._matches && cur._matches(sel)) return cur
        cur = cur.parentNode
      }
      return null
    }
    querySelectorAll(sel) {
      const out = []
      const walk = (node) => {
        for (const c of node.children || []) {
          if (c._matches && c._matches(sel)) out.push(c)
          walk(c)
        }
      }
      walk(this)
      return out
    }
    querySelector(sel) { return this.querySelectorAll(sel)[0] ?? null }
  }

  const body = new FakeNode('body')
  const winEmitter = new EventEmitter()
  const documentMock = {
    body,
    documentElement: new FakeNode('html'),
    activeElement: body,
    adoptedStyleSheets: [],
    createElement: (tag) => new FakeNode(tag),
    createElementNS: (_ns, tag) => new FakeNode(tag),
    createDocumentFragment: () => new FakeNode('fragment'),
    createTextNode: (t) => t,
    querySelector: (sel) => body.querySelector(sel),
    querySelectorAll: (sel) => body.querySelectorAll(sel),
    addEventListener: (t, fn) => winEmitter.on(`doc:${t}`, fn),
    removeEventListener: (t, fn) => winEmitter.removeListener(`doc:${t}`, fn)
  }
  const windowMock = {
    document: documentMock,
    location: { href: 'http://localhost/' },
    addEventListener: (t, fn) => winEmitter.on(t, fn),
    removeEventListener: (t, fn) => winEmitter.removeListener(t, fn),
    dispatchEvent: (ev) => { winEmitter.emit(ev.type, ev); return true },
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    requestAnimationFrame: fn=>setTimeout(fn, 0),
    cancelAnimationFrame: clearTimeout,
    matchMedia: () => ({ matches: false })
  }
  const CustomEventShim = class {
    constructor(type, init = {}) {
      this.type = type
      this.detail = init.detail
      this.defaultPrevented = false
    }
    preventDefault() { this.defaultPrevented = true }
  }
  const storageMap = new Map()
  const localStorageShim = {
    getItem: (k) => storageMap.has(k) ? storageMap.get(k) : null,
    setItem: (k, v) => storageMap.set(k, String(v)),
    removeItem: (k) => storageMap.delete(k)
  }

  const saved = {
    document: global.document,
    window: global.window,
    matchMedia: global.matchMedia,
    CustomEvent: global.CustomEvent,
    localStorage: global.localStorage,
    requestAnimationFrame: global.requestAnimationFrame,
    cancelAnimationFrame: global.cancelAnimationFrame,
    ResizeObserver: global.ResizeObserver,
    CSSStyleSheet: global.CSSStyleSheet,
    HTMLElement: global.HTMLElement,
    Element: global.Element,
    Node: global.Node,
    customElements: global.customElements
  }
  global.document = documentMock
  global.window = windowMock
  global.matchMedia = windowMock.matchMedia
  global.CustomEvent = CustomEventShim
  global.localStorage = localStorageShim
  global.requestAnimationFrame = windowMock.requestAnimationFrame
  global.cancelAnimationFrame = windowMock.cancelAnimationFrame
  global.ResizeObserver = class { observe() {} unobserve() {} disconnect() {} }
  global.CSSStyleSheet = class { replaceSync() {} }
  global.HTMLElement = FakeNode
  global.Element = FakeNode
  global.Node = FakeNode
  global.customElements = { define() {}, get() { return undefined } }

  return {
    FakeNode,
    body,
    windowMock,
    restore: () => {
      global.document = saved.document
      global.window = saved.window
      if (saved.matchMedia === undefined) delete global.matchMedia
      else global.matchMedia = saved.matchMedia
      global.CustomEvent = saved.CustomEvent
      global.localStorage = saved.localStorage
      global.requestAnimationFrame = saved.requestAnimationFrame
      global.cancelAnimationFrame = saved.cancelAnimationFrame
      global.ResizeObserver = saved.ResizeObserver
      global.CSSStyleSheet = saved.CSSStyleSheet
      global.HTMLElement = saved.HTMLElement
      global.Element = saved.Element
      global.Node = saved.Node
      global.customElements = saved.customElements
    }
  }
}

test('startLiveTurn.addToWork returns boolean and returns false after turn settles', async () => {
  const dom = createMinimalDomEnv()
  try {
    let eventCb = null
    let capturedReqId = ''
    dom.windowMock.api = {
      agent: {
        onEvent: (cb) => { eventCb = cb; return () => {} },
        chat: (_hist, _cfg, reqId) => { capturedReqId = reqId; return new Promise(() => {}) },
        cancel: () => {},
        steer: async () => ({ queued: true })
      }
    }

    const { startLiveTurn } = load('src/renderer/src/chat-live.ts')
    const list = new dom.FakeNode('div')
    const turn = startLiveTurn({
      list,
      text: 'initial prompt',
      sessionId: 'sess-live-1',
      history: []
    })

    try {
      assert.equal(turn.addToWork('mid steer'), true)
      assert.ok(eventCb)
      eventCb({ requestId: capturedReqId, sessionId: 'sess-live-1', type: 'done' })
      await turn.finished
      assert.equal(turn.addToWork('late message after settle'), false)
    } finally {
      turn.cancel?.()
    }
  } finally {
    dom.restore()
  }
})

test('resolveSessionUploadTarget keeps uploads bound to the originating session across chat switches', async () => {
  const { resolveSessionUploadTarget } = load('src/renderer/src/composer-segments.ts')
  let activeChat = { id: 'chat-a', title: 'Chat A', folderPath: undefined }
  const chatA = activeChat
  const chatB = { id: 'chat-b', title: 'Chat B', folderPath: '/ws/chat-b' }
  const savedChats = []
  let resolveFolder
  const folderPromise = new Promise((resolve) => { resolveFolder = resolve })

  const targetPromise = resolveSessionUploadTarget({
    targetSessionId: 'chat-a',
    sessions: {
      getChats: () => [chatA, chatB],
      getActiveChat: () => activeChat,
      saveChat: (c) => savedChats.push(c)
    },
    ensureWorkspaceFolder: () => folderPromise
  })

  // Switch active chat to B BEFORE workspace creation completes
  activeChat = chatB
  resolveFolder('/ws/chat-a')

  const result = await targetPromise
  assert.equal(result.sessionId, 'chat-a')
  assert.equal(result.folderPath, '/ws/chat-a')
  assert.equal(chatA.folderPath, '/ws/chat-a')
  assert.equal(chatB.folderPath, '/ws/chat-b')
  assert.equal(result.isActive, false)
})

test('attachmentPreviewCache isolates folder caches and activeChatAudio clears reference on pause', () => {
  const dom = createMinimalDomEnv()
  try {
    const {
      cacheAttachmentPreview,
      getCachedAttachmentPreviewMap,
      createAudioAttachmentCard
    } = load('src/renderer/src/chat-timeline.ts')

    cacheAttachmentPreview('.zipply/uploads/same.png', 'blob:ws-a-url', '/ws-a')
    const wsBMap = getCachedAttachmentPreviewMap('/ws-b')
    assert.equal(wsBMap.has('.zipply/uploads/same.png'), false, 'workspace B must not inherit workspace A preview URL')

    const pauseCalls = []
    const origCreate = dom.windowMock
    void origCreate
    const fakeDocCreate = global.document.createElement
    global.document.createElement = (tag) => {
      const node = fakeDocCreate(tag)
      if (tag === 'audio') {
        node.play = async () => { node.paused = false; node.dispatchEvent({ type: 'play' }) }
        node.pause = () => {
          pauseCalls.push(node)
          node.paused = true
          node.dispatchEvent({ type: 'pause' })
        }
      }
      return node
    }

    const cardA = createAudioAttachmentCard({ id: 'a1', name: 'a.mp3', path: 'a.mp3', kind: 'audio', size: 10 }, '/ws-a', new Map([['a.mp3', 'blob:a']]))
    const cardB = createAudioAttachmentCard({ id: 'b1', name: 'b.mp3', path: 'b.mp3', kind: 'audio', size: 10 }, '/ws-a', new Map([['b.mp3', 'blob:b']]))
    const audioA = cardA.querySelector('audio')
    const audioB = cardB.querySelector('audio')

    audioA.paused = false
    audioA.dispatchEvent({ type: 'play' })
    audioA.pause()
    assert.equal(pauseCalls.length, 1)

    // Playing audio B after audio A was already paused must NOT call audioA.pause() again
    audioB.paused = false
    audioB.dispatchEvent({ type: 'play' })
    assert.equal(pauseCalls.length, 1)
  } finally {
    dom.restore()
  }
})

test('workspace-changes-view clears stale selectedDiff immediately when selecting another entry and preserves .ws-diff-scroll', async () => {
  const dom = createMinimalDomEnv()
  try {
    let resolveSecondDiff
    const diffCalls = []
    dom.windowMock.api = {
      changes: {
        getSummary: async () => ({
          data: {
            mode: 'git',
            branch: 'main',
            totals: { files: 2, added: 2, removed: 0 },
            entries: [
              { id: 'e1', path: 'a.ts', scope: 'unstaged', status: 'modified', added: 1, removed: 0 },
              { id: 'e2', path: 'b.ts', scope: 'unstaged', status: 'modified', added: 1, removed: 0 }
            ]
          }
        }),
        getFileDiff: async (_sid, _fp, relPath) => {
          diffCalls.push(relPath)
          if (relPath === 'a.ts') {
            return { data: { path: 'a.ts', hunks: [{ header: '@@ -1 +1 @@', lines: [{ type: 'add', text: 'diff A marker' }] }] } }
          }
          return new Promise((resolve) => {
            resolveSecondDiff = () => resolve({
              data: { path: 'b.ts', hunks: [{ header: '@@ -1 +1 @@', lines: [{ type: 'add', text: 'diff B marker' }] }] }
            })
          })
        },
        watch: () => {},
        unwatch: () => {},
        onUpdated: () => () => {}
      }
    }

    const { mountWorkspaceChangesView } = load('src/renderer/src/workspace-changes-view.ts', {
      './services/workspaceContext': {
        getActiveWorkspaceContext: () => ({ sessionId: 's1', folderPath: '/repo' }),
        subscribeWorkspaceContext: () => () => {}
      },
      './workspace-diff-view': {
        renderPathBadgeIcon: () => global.document.createElement('span')
      },
      './workspace-comparison': {
        renderWorkspaceDiffViewer: (_container, viewOpts) => {
          const scrollEl = global.document.createElement('div')
          scrollEl.className = 'ws-diff-scroll zipply-scroll'
          const diffPath = viewOpts?.diff?.path || ''
          scrollEl.textContent = diffPath || 'diff'
          scrollEl.dataset.diffPath = diffPath
          _container.replaceChildren(scrollEl)
          return { destroy: () => {} }
        }
      }
    })

    const host = new dom.FakeNode('div')
    const handle = mountWorkspaceChangesView(host)
    await handle.refresh()

    // Simulate user scrolling .ws-diff-scroll and selecting entry B while diff B loads
    const initialScroll = host.querySelector('.ws-diff-scroll')
    assert.ok(initialScroll)
    initialScroll.scrollTop = 140

    const selectBtns = host.querySelectorAll('.ws-change-row')
    assert.equal(selectBtns.length, 2)
    selectBtns[1].dispatchEvent({ type: 'click', stopPropagation() {} })

    // Before diff B resolves, diff pane must NOT display stale diff A
    const staleDiffEl = host.querySelector('.ws-diff-scroll')
    assert.equal(staleDiffEl, null, 'stale selectedDiff must be cleared immediately when switching entries')

    resolveSecondDiff()
    await new Promise((r) => setTimeout(r, 0))
    assert.equal(host.querySelector('.ws-diff-scroll')?.dataset.diffPath, 'b.ts')
    handle.destroy()
  } finally {
    dom.restore()
  }
})

test('composer-voice opens model picker and message-actions dialog ignores backdrop drag clicks', async () => {
  const dom = createMinimalDomEnv()
  try {
    dom.windowMock.api = {
      voice: {
        transcribe: async () => ({ text: '' }),
        warmup: async () => ({ installed: false, ready: false }),
        downloadSttModel: async () => [],
        listSttModels: async () => [{ id: 'gigaam-v4', installed: false, tier: 'primary', languagesLabel: 'RU + EN', sizeMb: 250 }]
      }
    }

    const { initComposerVoice } = load('src/renderer/src/composer-voice.ts')
    const composer = new dom.FakeNode('div')
    const field = new dom.FakeNode('div')
    const input = new dom.FakeNode('div')
    const micButton = new dom.FakeNode('button')
    composer.append(field, micButton)
    field.append(input)
    dom.body.append(composer)

    initComposerVoice({ composer, field, input, micButton })
    micButton.dispatchEvent({ type: 'click' })
    await new Promise((r) => setTimeout(r, 10))

    assert.ok(dom.body.querySelector('dialog.stt-onboarding-dialog'))

    // Message actions dialog drag guard
    const { initMessageActions } = load('src/renderer/src/message-actions.ts')
    const feedList = new dom.FakeNode('div')
    const turn = new dom.FakeNode('article')
    turn.className = 'chat-turn'
    const userGroup = new dom.FakeNode('div')
    userGroup.className = 'chat-user-group'
    userGroup.dataset.rawText = 'hello'
    const revertBtn = new dom.FakeNode('button')
    revertBtn.className = 'chat-message-action-btn'
    revertBtn.dataset.messageAction = 'revert'
    turn.append(userGroup, revertBtn)
    feedList.append(turn)

    initMessageActions({
      feedList,
      getContext: () => ({ sessionId: 's1', hasActiveTurn: false }),
      onRevertChat: () => {}
    })

    revertBtn.dispatchEvent({ type: 'click' })
    await new Promise((r) => setTimeout(r, 0))
    const dialog = dom.body.querySelector('dialog.revert-confirm-dialog')
    assert.ok(dialog)
    assert.equal(dialog.open, true)

    const innerChild = new dom.FakeNode('div')
    dialog.dispatchEvent({ type: 'pointerdown', target: innerChild, button: 0 })
    dialog.dispatchEvent({ type: 'click', target: dialog, detail: 1 })
    assert.equal(dialog.open, true, 'dialog must remain open after drag from inside to backdrop')

    dialog.dispatchEvent({ type: 'pointerdown', target: dialog, button: 0 })
    dialog.dispatchEvent({ type: 'click', target: dialog, detail: 1 })
    assert.equal(dialog.open, false, 'dialog should close on direct backdrop click')
  } finally {
    dom.restore()
  }
})

test('CSS rules style video composer thumbnails and workspace-panel has no duplicate .ws-chunk-bar block', () => {
  const composerCss = fs.readFileSync(path.resolve('src/renderer/src/assets/composer-actions.css'), 'utf8')
  assert.match(composerCss, /\[data-kind='video'\]\):has\(\.composer-file-thumb\)/)

  const workspaceCss = fs.readFileSync(path.resolve('src/renderer/src/assets/workspace-panel.css'), 'utf8')
  const matches = workspaceCss.match(/^\.ws-chunk-bar\s*\{/gm) || []
  assert.equal(matches.length, 1, `expected 1 .ws-chunk-bar rule, found ${matches.length}`)
})


test('syncDraftSessionTransition clears/restores editor even when deleting active chat cleared currentDraftSessionId', () => {
  const {
    createComposerDraftStore,
    syncDraftSessionTransition
  } = load('src/renderer/src/composer-segments.ts')

  const origRevoke = URL.revokeObjectURL
  const revoked = []
  URL.revokeObjectURL = (url) => revoked.push(url)

  try {
    const store = createComposerDraftStore()
    store.save('chat-b', {
      segments: [{ type: 'text', text: 'draft in B' }],
      items: [{ id: 'i-b', name: 'b.png', kind: 'image', previewUrl: 'blob:b-live', status: 'ready' }]
    })

    let editorSnapshot = {
      segments: [{ type: 'text', text: 'deleted active draft' }],
      items: [{ id: 'i-a', name: 'a.png', kind: 'image', previewUrl: 'blob:a-deleted', status: 'ready' }]
    }
    let clearedCount = 0
    let restoredSnapshot = null

    const clearedId = syncDraftSessionTransition({
      mode: 'delete-active',
      deletedSessionId: 'chat-a',
      currentSessionId: 'chat-a',
      nextSessionId: 'chat-a',
      draftStore: store,
      snapshotActiveDraft: () => editorSnapshot,
      clearEditor: () => { clearedCount++; editorSnapshot = { segments: [], items: [] } },
      restoreEditor: () => {}
    })
    assert.equal(clearedId, '')
    assert.equal(clearedCount, 1)
    assert.deepEqual(revoked, ['blob:a-deleted'])
    assert.equal(store.peek('chat-a'), undefined)

    const nextActiveId = syncDraftSessionTransition({
      mode: 'switch',
      currentSessionId: clearedId,
      nextSessionId: 'chat-b',
      draftStore: store,
      snapshotActiveDraft: () => editorSnapshot,
      clearEditor: () => { clearedCount++ },
      restoreEditor: (draft) => { restoredSnapshot = draft }
    })
    assert.equal(nextActiveId, 'chat-b')
    assert.equal(restoredSnapshot?.segments?.[0]?.text, 'draft in B')
    assert.equal(store.peek('chat-a'), undefined)
  } finally {
    URL.revokeObjectURL = origRevoke
  }
})
