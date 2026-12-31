import { reducedMotion as reducedMotionQuery } from '../motion-preference'
import { askDecision } from '../decision-dialog'
import { conflict, endpointLabel, editableCommand, reviewImport } from './import-review'
import {
  MCP_PRESETS,
  isLikelySecretKey,
  normalizeMcpTrustPolicy,
  splitCommandLineArgs,
  validateMcpHttpUrl,
  type McpKeyValueInput,
  type McpPresetTemplate,
  type McpServerPublicView,
  type McpServerUpsertInput,
  type McpToolSummary,
  type McpTransport,
  type McpTrustPolicy
} from '../../../shared/mcp'
import {
  deleteMcpServer,
  importMcpJson,
  isElectronMcpAvailable,
  loadMcpSnapshot,
  saveMcpServer,
  testMcpServer,
  toggleMcpServer
} from '../services/mcpService'
import { rollText } from '../text-reel'

export interface PluginsWorkspaceHandle {
  activate(): Promise<void>
  deactivate(): void
}

type EditorMode = 'form' | 'json'
type HttpAuthMode = 'none' | 'bearer' | 'custom'

interface KvDraftRow {
  key: string
  value: string
  isSecret: boolean
  hasExistingSecret: boolean
  clearSecret?: boolean
}

interface ServerCardHandles {
  shell: HTMLElement
  card: HTMLElement
  title: HTMLElement
  transportTag: HTMLElement
  policyTag: HTMLElement
  switchBtn: HTMLButtonElement
  endpoint: HTMLElement
  statusText: HTMLElement
  testBtn: HTMLButtonElement
  toolsBtn: HTMLButtonElement
  toolsShell: HTMLElement
  toolsDrawer: HTMLElement
  editBtn: HTMLButtonElement
  deleteBtn: HTMLButtonElement
  toolsSignature: string
}

const TRUST_HINTS: Record<McpTrustPolicy, string> = {
  ask: 'Перед запуском любого инструмента этого сервера агент покажет карточку подтверждения.',
  read_only_auto: 'Инструменты только для чтения запускаются сразу, изменения и запись — с подтверждением.',
  trust: 'Агент сможет вызывать инструменты этого сервера без дополнительных подтверждений.'
}

const POLICY_LABELS: Record<McpTrustPolicy, string> = {
  ask: 'Спрашивать',
  read_only_auto: 'Чтение без запроса',
  trust: 'Доверие'
}


function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  className?: string,
  text?: string
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag)
  if (className) node.className = className
  if (text !== undefined) node.textContent = text
  return node
}

function createCollapse(gapClass = '', extraClass = ''): { shell: HTMLElement; inner: HTMLElement } {
  const shell = el('div', ['plugins-collapse', gapClass, extraClass].filter(Boolean).join(' '))
  const inner = el('div', 'plugins-collapse-inner')
  shell.append(inner)
  return { shell, inner }
}

function setCollapseOpen(shell: HTMLElement, open: boolean): void {
  shell.hidden = !open
  shell.inert = !open
}

function syncSegmentThumb(group: HTMLElement): void {
  const thumb = group.querySelector<HTMLElement>('.plugins-segment-thumb')
  const activeBtn = group.querySelector<HTMLButtonElement>('[role="radio"][aria-checked="true"]')
  if (!thumb || !activeBtn) return
  const width = activeBtn.offsetWidth ?? 0
  const left = activeBtn.offsetLeft ?? 0
  if (width > 0) {
    const wasReady = group.dataset.thumbReady === 'true'
    group.style.setProperty('--seg-x', `${left}px`)
    group.style.setProperty('--seg-w', `${width}px`)
    group.dataset.thumbReady = 'true'
    if (!wasReady) {
      delete group.dataset.thumbAnimated
      if (typeof requestAnimationFrame === 'function') {
        requestAnimationFrame(() => {
          requestAnimationFrame(() => {
            if (group.dataset.thumbReady === 'true') {
              group.dataset.thumbAnimated = 'true'
            }
          })
        })
      }
    }
  }
}

function scheduleSyncSegmentThumbs(root: HTMLElement): void {
  const run = (): void => {
    for (const group of root.querySelectorAll<HTMLElement>('.plugins-segments')) {
      syncSegmentThumb(group)
    }
  }
  if (typeof requestAnimationFrame === 'function') requestAnimationFrame(run)
  else run()
}

function setSegmentSelection(group: HTMLElement, value: string): void {
  for (const btn of group.querySelectorAll<HTMLButtonElement>('[role="radio"]')) {
    btn.setAttribute('aria-checked', String(btn.dataset.value === value))
    btn.tabIndex = btn.dataset.value === value ? 0 : -1
  }
  syncSegmentThumb(group)
}

function createSegments(
  ariaLabel: string,
  items: ReadonlyArray<{ value: string; label: string }>,
  initialValue: string,
  onSelect: (value: string) => void
): HTMLElement {
  const group = el('div', 'settings-segments plugins-segments')
  group.setAttribute('role', 'radiogroup')
  group.setAttribute('aria-label', ariaLabel)
  const thumb = el('span', 'plugins-segment-thumb')
  thumb.setAttribute('aria-hidden', 'true')
  group.append(thumb)
  for (const item of items) {
    const btn = el('button', 'settings-segment', item.label)
    btn.type = 'button'
    btn.setAttribute('role', 'radio')
    btn.dataset.value = item.value
    btn.setAttribute('aria-checked', String(item.value === initialValue))
    btn.tabIndex = item.value === initialValue ? 0 : -1
    group.append(btn)
  }
  group.addEventListener('keydown', event => {
    if (event.defaultPrevented || event.isComposing || !['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Home', 'End'].includes(event.key)) return
    const buttons = [...group.querySelectorAll<HTMLButtonElement>('[role="radio"]:enabled')]
    if (!buttons.length) return
    event.preventDefault()
    const index = buttons.indexOf(document.activeElement as HTMLButtonElement)
    const next = event.key === 'Home' ? 0 : event.key === 'End' ? buttons.length - 1
      : (index + (event.key === 'ArrowLeft' || event.key === 'ArrowUp' ? -1 : 1) + buttons.length) % buttons.length
    buttons[next].focus()
    buttons[next].click()
  })
  group.addEventListener('click', (event) => {
    const target = (event.target as Element | null)?.closest<HTMLButtonElement>('[role="radio"]')
    const val = target?.dataset.value
    if (!target || target.disabled || !val || !group.contains(target)) return
    setSegmentSelection(group, val)
    onSelect(val)
  })
  return group
}

function createIcon(iconClass: string): HTMLElement {
  const span = el('span', `ui-icon pack-icon ${iconClass}`)
  span.setAttribute('aria-hidden', 'true')
  return span
}

function createAddButton(label: string, style: string): HTMLButtonElement {
  const button = el('button', 'settings-action-btn ' + style)
  button.type = 'button'
  button.append(createIcon('icon-add'), label)
  return button
}

function formatStatusLabel(server: McpServerPublicView, testing: boolean): string {
  if (testing) return 'Проверка подключения…'
  const test = server.lastTest
  if (!server.enabled) return 'Отключён'
  if (!test || test.status === 'idle') return 'Готов · не проверялся'
  if (test.status === 'error') return 'Не удалось подключиться. Проверьте адрес и параметры авторизации.'
  const count = typeof test.toolCount === 'number' ? test.toolCount : (test.tools?.length ?? 0)
  return count > 0 ? `Подключён · ${count} инструментов` : 'Подключён · инструментов нет'
}

export function mountPluginsWorkspace(host: HTMLElement): PluginsWorkspaceHandle {
  host.replaceChildren()

  let servers: McpServerPublicView[] = []
  let editorOpen = false
  let editingId: string | undefined
  let editingExisting: McpServerPublicView | undefined
  let transport: McpTransport = 'http'
  let authMode: HttpAuthMode = 'none'
  let trustPolicy: McpTrustPolicy = 'ask'
  let bearerHasStored = false
  let bearerCleared = false
  let customHeaders: KvDraftRow[] = []
  let envRows: KvDraftRow[] = []
  let stdAdvOpen = false
  let active = false
  let saving = false
  let statusTimer: number | undefined
  const testingIds = new Set<string>()
  const expandedToolsIds = new Set<string>()
  const changing = new Set<string>()
  let listVersion = 0
  const cardRegistry = new Map<string, ServerCardHandles>()

  // The dialog header remains reachable when the list or editor scrolls.
  const topbarWrap = el('div', 'plugins-topbar-wrap')
  const topbar = el('div', 'plugins-topbar window-panel')
  const topbarLabel = el('span', 'plugins-topbar-label', 'Плагины')
  const closeBtn = el('button', 'plugins-close')
  closeBtn.id = 'plugins-back'
  closeBtn.type = 'button'
  closeBtn.setAttribute('aria-label', 'Вернуться в чат')
  closeBtn.title = 'Вернуться в чат (Esc)'
  closeBtn.append(createIcon('icon-close'))
  topbar.append(topbarLabel, closeBtn)
  topbarWrap.append(topbar)

  // --- Main container ---
  const main = el('div', 'plugins-main')
  const header = el('header', 'plugins-header')
  const headerTitle = el('div', 'plugins-header-title')
  const heading = el('h2', 'plugins-title', 'Подключения')
  const subtitle = el('p', 'plugins-subtitle')
  headerTitle.append(heading, subtitle)

  const headerActions = el('div', 'plugins-header-actions')
  const jsonTopBtn = el('button', 'settings-action-btn', 'Вставить JSON')
  jsonTopBtn.id = 'plugins-json-btn'
  jsonTopBtn.type = 'button'
  const addTopBtn = createAddButton('Добавить', 'settings-action-primary')
  addTopBtn.id = 'plugins-add-btn'
  headerActions.append(jsonTopBtn, addTopBtn)
  header.append(headerTitle, headerActions)

  const statusBar = el('p', 'plugins-status')
  statusBar.id = 'plugins-status'
  statusBar.setAttribute('role', 'status')
  statusBar.setAttribute('aria-live', 'polite')

  const scrollWrap = el('div', 'plugins-content zipply-scroll')
  const inner = el('div', 'plugins-content-inner')

  // --- Smooth grid-collapse Editor Card (Form + Paste JSON) ---
  const editorCard = el('section', 'plugins-editor')
  editorCard.id = 'plugins-mcp-editor'
  editorCard.hidden = true
  editorCard.inert = true
  editorCard.dataset.editorMode = 'form'
  editorCard.dataset.transport = 'http'

  const editorInner = el('div', 'plugins-editor-inner')
  const editorSurface = el('div', 'settings-card plugins-editor-surface')

  const editorHead = el('div', 'settings-card-header-row plugins-editor-head')
  const editorTitle = el('h3', 'plugins-editor-title text-reel', 'Новый MCP-сервер')
  editorTitle.id = 'plugins-editor-title'
  editorTitle.dataset.reelValue = 'Новый MCP-сервер'
  const modeSegments = createSegments(
    'Способ добавления',
    [
      { value: 'form', label: 'Форма' },
      { value: 'json', label: 'Вставить JSON' }
    ],
    'form',
    (val) => setEditorMode(val as EditorMode)
  )
  editorHead.append(editorTitle, modeSegments)

  // Form Pane
  const formPane = el('div', 'plugins-form-pane')
  formPane.id = 'plugins-form-pane'

  const transportRow = el('div', 'settings-row')
  const transportInfo = el('div', 'settings-row-info')
  transportInfo.append(el('span', 'settings-row-label', 'Тип подключения'))
  const transportSegments = createSegments(
    'Тип MCP-сервера',
    [
      { value: 'http', label: 'Удалённый (URL)' },
      { value: 'stdio', label: 'Локальный (команда)' }
    ],
    'http',
    (val) => setTransport(val as McpTransport)
  )
  transportRow.append(transportInfo, transportSegments)

  const nameRow = el('div', 'settings-row settings-row-stacked')
  const nameLabel = el('label', 'settings-row-label', 'Название')
  nameLabel.setAttribute('for', 'plugins-input-name')
  const nameInput = el('input', 'settings-input')
  nameInput.id = 'plugins-input-name'
  nameInput.type = 'text'
  nameInput.placeholder = 'Например, Context7 (необязательно)'
  nameInput.autocomplete = 'off'
  nameRow.append(nameLabel, nameInput)

  // HTTP section
  const httpFields = el('div', 'plugins-transport-fields')
  httpFields.id = 'plugins-http-fields'

  const urlRow = el('div', 'settings-row settings-row-stacked')
  const urlLabel = el('label', 'settings-row-label', 'Ссылка на сервер')
  urlLabel.setAttribute('for', 'plugins-input-url')
  const urlInput = el('input', 'settings-input')
  urlInput.id = 'plugins-input-url'
  urlInput.type = 'url'
  urlInput.placeholder = 'https://mcp.context7.com/mcp'
  urlInput.autocomplete = 'off'
  urlInput.spellcheck = false
  const urlHintCollapse = createCollapse('plugins-collapse-gap-sm')
  setCollapseOpen(urlHintCollapse.shell, false)
  const urlHint = el('p', 'settings-row-desc plugins-warn-hint')
  urlHintCollapse.inner.append(urlHint)
  urlRow.append(urlLabel, urlInput, urlHintCollapse.shell)

  const authRow = el('div', 'settings-row settings-row-stacked')
  const authHead = el('div', 'settings-key-header')
  authHead.append(el('span', 'settings-row-label', 'Авторизация'))
  const authSegments = createSegments(
    'Авторизация MCP',
    [
      { value: 'none', label: 'Без токена' },
      { value: 'bearer', label: 'Bearer-токен' },
      { value: 'custom', label: 'Заголовки' }
    ],
    'none',
    (val) => setAuthMode(val as HttpAuthMode)
  )
  authRow.append(authHead, authSegments)

  const bearerCollapse = createCollapse('plugins-collapse-gap-md')
  setCollapseOpen(bearerCollapse.shell, false)
  const bearerWrap = el('div', 'plugins-bearer-wrap')
  const bearerInputRow = el('div', 'settings-secret-wrap')
  const bearerInput = el('input', 'settings-input')
  bearerInput.id = 'plugins-bearer-token'
  bearerInput.type = 'password'
  bearerInput.placeholder = 'Вставьте токен доступа…'
  bearerInput.autocomplete = 'off'
  bearerInput.spellcheck = false
  bearerInput.ariaLabel = 'Токен доступа'
  const bearerToggle = el('button', 'settings-secret-toggle', 'Показать')
  bearerToggle.type = 'button'
  bearerToggle.addEventListener('click', () => {
    const show = bearerInput.type === 'password'
    bearerInput.type = show ? 'text' : 'password'
    bearerToggle.textContent = show ? 'Скрыть' : 'Показать'
  })
  bearerInputRow.append(bearerInput, bearerToggle)

  const bearerMeta = el('div', 'plugins-secret-meta')
  bearerMeta.hidden = true
  const bearerBadge = el('span', 'settings-value-tag', 'Токен сохранён')
  bearerBadge.dataset.saved = 'true'
  const bearerClearBtn = el('button', 'settings-action-btn settings-action-subtle', 'Очистить')
  bearerClearBtn.type = 'button'
  bearerClearBtn.addEventListener('click', () => {
    bearerCleared = true
    bearerHasStored = false
    bearerInput.value = ''
    syncAuthUi()
  })
  bearerMeta.append(bearerBadge, bearerClearBtn)
  bearerWrap.append(bearerInputRow, bearerMeta)
  bearerCollapse.inner.append(bearerWrap)

  const customHeadersCollapse = createCollapse('plugins-collapse-gap-md')
  setCollapseOpen(customHeadersCollapse.shell, false)
  const customHeadersWrap = el('div', 'plugins-kv-wrap')
  const customHeadersList = el('div', 'plugins-kv-list')
  const addHeaderBtn = createAddButton('Добавить заголовок', 'settings-action-subtle')
  addHeaderBtn.addEventListener('click', () => {
    customHeaders.push({ key: '', value: '', isSecret: true, hasExistingSecret: false })
    renderKvRows(customHeadersList, customHeaders, 'Заголовок (напр. X-API-Key)')
  })
  customHeadersWrap.append(customHeadersList, addHeaderBtn)
  customHeadersCollapse.inner.append(customHeadersWrap)

  httpFields.append(urlRow, authRow, bearerCollapse.shell, customHeadersCollapse.shell)

  // Stdio section
  const stdioFields = el('div', 'plugins-transport-fields')
  stdioFields.id = 'plugins-stdio-fields'
  stdioFields.hidden = true

  const cmdRow = el('div', 'settings-row settings-row-stacked')
  const cmdLabel = el('label', 'settings-row-label', 'Команда запуска')
  cmdLabel.setAttribute('for', 'plugins-input-command')
  const cmdInputRow = el('div', 'plugins-command-row')
  const cmdInput = el('input', 'settings-input')
  cmdInput.id = 'plugins-input-command'
  cmdInput.type = 'text'
  cmdInput.placeholder = 'npx -y @modelcontextprotocol/server-filesystem .'
  cmdInput.autocomplete = 'off'
  cmdInput.spellcheck = false
  const cmdFolderBtn = el('button', 'settings-action-btn settings-action-subtle plugins-pick-folder', 'Папка…')
  cmdFolderBtn.id = 'plugins-command-pick-folder'
  cmdFolderBtn.type = 'button'
  cmdFolderBtn.title = 'Выбрать папку и добавить её в команду'
  cmdFolderBtn.disabled = !window.api?.workspace?.selectFolder
  cmdFolderBtn.addEventListener('click', async () => {
    const picked = await pickFolder(cmdFolderBtn)
    if (!picked) return
    const cur = cmdInput.value.trim()
    const quoted = editableCommand({ transport: 'stdio', command: picked })
    if (!cur) {
      cmdInput.value = `npx -y @modelcontextprotocol/server-filesystem ${quoted}`
    } else if (/\s\.$/.test(cur)) {
      cmdInput.value = cur.slice(0, -1) + quoted
    } else {
      cmdInput.value = `${cur} ${quoted}`
    }
    cmdInput.focus()
  })
  cmdInputRow.append(cmdInput, cmdFolderBtn)
  cmdRow.append(cmdLabel, cmdInputRow, el('p', 'settings-row-desc', 'Можно вставить команду с аргументами целиком в одну строку'))

  const stdAdvToggle = el('button', 'plugins-adv-toggle', 'Рабочая папка и переменные окружения')
  stdAdvToggle.type = 'button'
  stdAdvToggle.setAttribute('aria-expanded', 'false')
  stdAdvToggle.append(createIcon('icon-chevron'))

  const stdAdvCollapse = createCollapse('plugins-collapse-gap-md')
  setCollapseOpen(stdAdvCollapse.shell, false)
  const stdAdvBody = el('div', 'plugins-adv-body-inner')

  const cwdRow = el('div', 'settings-row settings-row-stacked')
  const cwdLabel = el('label', 'settings-row-label', 'Рабочая папка (необязательно)')
  cwdLabel.setAttribute('for', 'plugins-input-cwd')
  const cwdInputRow = el('div', 'plugins-command-row')
  const cwdInput = el('input', 'settings-input')
  cwdInput.id = 'plugins-input-cwd'
  cwdInput.type = 'text'
  cwdInput.placeholder = 'По умолчанию — не задана'
  cwdInput.autocomplete = 'off'
  cwdInput.spellcheck = false
  const cwdPickBtn = el('button', 'settings-action-btn settings-action-subtle', 'Обзор…')
  cwdPickBtn.type = 'button'
  cwdPickBtn.disabled = !window.api?.workspace?.selectFolder
  cwdPickBtn.addEventListener('click', async () => {
    const picked = await pickFolder(cwdPickBtn)
    if (picked) cwdInput.value = picked
  })
  cwdInputRow.append(cwdInput, cwdPickBtn)
  cwdRow.append(cwdLabel, cwdInputRow)

  const envWrap = el('div', 'plugins-kv-wrap')
  const envLabel = el('span', 'settings-row-label', 'Переменные окружения и секреты')
  const envList = el('div', 'plugins-kv-list')
  const addEnvBtn = createAddButton('Добавить переменную', 'settings-action-subtle')
  addEnvBtn.addEventListener('click', () => {
    envRows.push({ key: '', value: '', isSecret: true, hasExistingSecret: false })
    renderKvRows(envList, envRows, 'Имя (напр. GITHUB_TOKEN)')
  })
  envWrap.append(envLabel, envList, addEnvBtn)
  stdAdvBody.append(cwdRow, envWrap)
  stdAdvCollapse.inner.append(stdAdvBody)

  stdAdvToggle.addEventListener('click', () => {
    stdAdvOpen = !stdAdvOpen
    setCollapseOpen(stdAdvCollapse.shell, stdAdvOpen)
    stdAdvToggle.setAttribute('aria-expanded', String(stdAdvOpen))
  })
  stdioFields.append(cmdRow, stdAdvToggle, stdAdvCollapse.shell)

  // Trust policy selector
  const trustRow = el('div', 'settings-row settings-row-stacked')
  const trustHead = el('div', 'settings-key-header')
  trustHead.append(el('span', 'settings-row-label', 'Права для агента'))
  const trustSegments = createSegments(
    'Политика доверия MCP',
    [
      { value: 'ask', label: 'Спрашивать' },
      { value: 'read_only_auto', label: 'Чтение без запроса' },
      { value: 'trust', label: 'Доверять' }
    ],
    'ask',
    (val) => setTrustPolicy(val as McpTrustPolicy)
  )
  const trustHint = el('p', 'settings-access-hint', TRUST_HINTS.ask)
  trustHint.id = 'plugins-trust-hint'
  trustRow.append(trustHead, trustSegments, trustHint)

  const formErrorCollapse = createCollapse('plugins-collapse-gap-sm')
  setCollapseOpen(formErrorCollapse.shell, false)
  const formError = el('p', 'plugins-form-error')
  formError.id = 'plugins-form-error'
  formError.setAttribute('role', 'alert')
  formErrorCollapse.inner.append(formError)

  const formFooter = el('div', 'plugins-editor-footer')
  const formCancelBtn = el('button', 'settings-action-btn', 'Отмена')
  formCancelBtn.id = 'plugins-form-cancel'
  formCancelBtn.type = 'button'
  const formSaveBtn = el('button', 'settings-action-btn settings-action-primary', 'Сохранить')
  const activationNote = el('p', 'settings-row-desc', 'Сервер будет выключен. Включить его можно в списке подключений.')
  formSaveBtn.id = 'plugins-form-save'
  formSaveBtn.type = 'button'
  formFooter.append(formCancelBtn, formSaveBtn)

  formPane.append(transportRow, nameRow, httpFields, stdioFields, trustRow, activationNote, formErrorCollapse.shell, formFooter)

  // JSON Import Pane
  const jsonPane = el('div', 'plugins-json-pane')
  jsonPane.id = 'plugins-json-pane'
  jsonPane.hidden = true

  const jsonDesc = el(
    'p',
    'settings-row-desc',
    'Вставьте конфигурацию Claude Desktop, Cursor или VS Code. Сверьте адреса и команды перед добавлением.'
  )
  const jsonInput = el('textarea', 'settings-textarea plugins-json-input')
  jsonInput.id = 'plugins-json-input'
  jsonInput.rows = 7
  jsonInput.spellcheck = false
  jsonInput.ariaLabel = 'Конфигурация серверов в формате JSON'
  jsonInput.placeholder = '{\n  "mcpServers": {\n    "context7": {\n      "url": "https://mcp.context7.com/mcp"\n    }\n  }\n}'

  const jsonPreviewCollapse = createCollapse('plugins-collapse-gap-sm')
  setCollapseOpen(jsonPreviewCollapse.shell, false)
  const jsonPreview = el('div', 'plugins-json-preview')
  jsonPreview.id = 'plugins-json-preview'
  jsonPreview.role = 'status'
  jsonPreviewCollapse.inner.append(jsonPreview)

  const jsonFooter = el('div', 'plugins-editor-footer')
  const jsonCancelBtn = el('button', 'settings-action-btn', 'Отмена')
  jsonCancelBtn.type = 'button'
  const jsonSubmitBtn = el('button', 'settings-action-btn settings-action-primary', 'Добавить выключенными')
  jsonSubmitBtn.disabled = true
  jsonSubmitBtn.id = 'plugins-json-submit'
  jsonSubmitBtn.type = 'button'
  jsonFooter.append(jsonCancelBtn, jsonSubmitBtn)
  jsonPane.append(jsonDesc, jsonInput, jsonPreviewCollapse.shell, jsonFooter)

  editorSurface.append(editorHead, formPane, jsonPane)
  editorInner.append(editorSurface)
  editorCard.append(editorInner)

  // --- Empty state & Presets ---
  const emptyCard = el('section', 'plugins-empty')
  emptyCard.id = 'plugins-empty-state'
  const presetsLabel = el('h3', 'plugins-presets-label', 'Шаблоны подключения')
  const presetsGrid = el('div', 'plugins-presets-grid')
  for (const preset of MCP_PRESETS) {
    presetsGrid.append(createPresetButton(preset))
  }
  emptyCard.append(presetsLabel, presetsGrid)

  // --- Server list + summary + smooth inline presets drawer ---
  const summaryBar = el('div', 'plugins-summary-bar')
  summaryBar.hidden = true
  const summaryText = el('span', 'plugins-summary-text text-reel')
  const summaryPresetsToggle = createAddButton('Из шаблона', 'settings-action-subtle')
  summaryPresetsToggle.setAttribute('aria-expanded', 'false')

  const inlinePresetsCollapse = createCollapse('plugins-collapse-gap-card')
  setCollapseOpen(inlinePresetsCollapse.shell, false)
  const inlinePresetsGrid = el('div', 'plugins-inline-presets-grid')
  for (const preset of MCP_PRESETS) {
    inlinePresetsGrid.append(createPresetButton(preset))
  }
  inlinePresetsCollapse.inner.append(inlinePresetsGrid)

  summaryPresetsToggle.addEventListener('click', () => {
    const nextOpen = inlinePresetsCollapse.shell.hidden
    setCollapseOpen(inlinePresetsCollapse.shell, nextOpen)
    summaryPresetsToggle.setAttribute('aria-expanded', String(nextOpen))
  })
  summaryBar.append(summaryText, summaryPresetsToggle)

  const serverList = el('div', 'plugins-server-list')
  serverList.id = 'plugins-server-list'

  inner.append(header, statusBar, editorCard, summaryBar, serverList, emptyCard, inlinePresetsCollapse.shell)
  scrollWrap.append(inner)
  main.append(scrollWrap)
  host.append(topbarWrap, main)

  function createPresetButton(preset: McpPresetTemplate): HTMLButtonElement {
    const btn = el('button', 'plugins-preset-btn')
    btn.type = 'button'
    btn.dataset.presetId = preset.id
    const head = el('div', 'plugins-preset-head')
    head.append(el('span', 'plugins-preset-name', preset.label), el('span', 'settings-value-tag', preset.badge))
    const icons: Record<string, string> = {
      context7: 'icon-document', github: 'icon-branch', filesystem: 'icon-folder', postgres: 'icon-data'
    }
    btn.append(createIcon(icons[preset.id] ?? 'icon-plugins'), head, el('span', 'plugins-preset-desc', preset.description))
    btn.addEventListener('click', () => openPresetForm(preset))
    return btn
  }

  function showStatus(message: string, state: 'neutral' | 'success' | 'error' = 'neutral'): void {
    window.clearTimeout(statusTimer)
    statusBar.textContent = message
    statusBar.dataset.state = state
    if (message && state !== 'error') {
      statusTimer = window.setTimeout(() => {
        statusBar.textContent = ''
        statusBar.dataset.state = 'neutral'
      }, 2800)
    }
  }

  function setFormError(message = ''): void {
    formError.textContent = message
    setCollapseOpen(formErrorCollapse.shell, Boolean(message))
  }

  function renderKvRows(container: HTMLElement, rows: KvDraftRow[], keyPlaceholder: string): void {
    container.replaceChildren()
    for (let i = 0; i < rows.length; i++) {
      const row = rows[i]
      const wrap = el('div', 'plugins-kv-row')
      const keyInput = el('input', 'settings-input plugins-kv-key')
      keyInput.type = 'text'
      keyInput.value = row.key
      keyInput.placeholder = keyPlaceholder
      keyInput.autocomplete = 'off'
      keyInput.spellcheck = false
      keyInput.ariaLabel = keyPlaceholder
      const valInput = el('input', 'settings-input plugins-kv-val')
      valInput.type = row.isSecret ? 'password' : 'text'
      valInput.value = row.value
      valInput.placeholder = row.hasExistingSecret ? 'Сохранён — введите новый' : (row.isSecret ? 'Секретное значение' : 'Значение')
      valInput.autocomplete = 'off'
      valInput.ariaLabel = 'Значение поля ' + (row.key || String(i + 1))
      valInput.spellcheck = false

      const secretBtn = el('button', 'settings-action-btn settings-action-subtle plugins-kv-secret')
      secretBtn.type = 'button'
      secretBtn.setAttribute('aria-pressed', String(row.isSecret))
      secretBtn.title = secretBtn.ariaLabel = 'Хранить значение как секрет'
      secretBtn.append(createIcon('icon-lock'))

      const removeBtn = el('button', 'settings-action-btn settings-action-subtle plugins-kv-remove')
      removeBtn.type = 'button'
      removeBtn.setAttribute('aria-label', 'Удалить строку')
      removeBtn.append(createIcon('icon-close'))

      keyInput.addEventListener('input', () => {
        row.key = keyInput.value
        valInput.ariaLabel = 'Значение поля ' + (row.key || String(i + 1))
        if (!row.hasExistingSecret && isLikelySecretKey(row.key)) {
          row.isSecret = true
          valInput.type = 'password'
          secretBtn.setAttribute('aria-pressed', 'true')
        }
      })
      valInput.addEventListener('input', () => {
        row.value = valInput.value
        if (valInput.value) row.clearSecret = false
      })
      secretBtn.addEventListener('click', () => {
        row.isSecret = !row.isSecret
        valInput.type = row.isSecret ? 'password' : 'text'
        secretBtn.setAttribute('aria-pressed', String(row.isSecret))
      })
      removeBtn.addEventListener('click', () => {
        rows.splice(i, 1)
        renderKvRows(container, rows, keyPlaceholder)
      })

      wrap.append(keyInput, valInput, secretBtn, removeBtn)
      container.append(wrap)
    }
  }

  function setTransport(next: McpTransport): void {
    transport = next
    editorCard.dataset.transport = next
    setSegmentSelection(transportSegments, next)
    httpFields.hidden = next !== 'http'
    stdioFields.hidden = next !== 'stdio'
    setFormError('')
    scheduleSyncSegmentThumbs(editorCard)
  }

  function setAuthMode(next: HttpAuthMode): void {
    authMode = next
    setSegmentSelection(authSegments, next)
    syncAuthUi()
  }

  function syncAuthUi(): void {
    if (authMode !== 'bearer') {
      bearerInput.type = 'password'
      bearerToggle.textContent = 'Показать'
    }
    setCollapseOpen(bearerCollapse.shell, authMode === 'bearer')
    setCollapseOpen(customHeadersCollapse.shell, authMode === 'custom')
    bearerMeta.hidden = !(authMode === 'bearer' && bearerHasStored && !bearerCleared)
    bearerInput.placeholder = bearerHasStored && !bearerCleared
      ? 'Токен сохранён — введите новый для замены'
      : 'Вставьте токен доступа (Bearer или сырой ключ)…'
    if (authMode === 'custom' && customHeaders.length === 0) {
      customHeaders.push({ key: '', value: '', isSecret: true, hasExistingSecret: false })
    }
    if (authMode === 'custom') {
      renderKvRows(customHeadersList, customHeaders, 'Заголовок (напр. X-API-Key)')
    }
  }

  function setTrustPolicy(next: McpTrustPolicy): void {
    trustPolicy = next
    setSegmentSelection(trustSegments, next)
    trustHint.textContent = TRUST_HINTS[next]
  }

  function setEditorMode(next: EditorMode): void {
    editorCard.dataset.editorMode = next
    setSegmentSelection(modeSegments, next)
    if (next === 'json') {
      bearerInput.type = 'password'
      bearerToggle.textContent = 'Показать'
    }
    formPane.hidden = next !== 'form'
    jsonPane.hidden = next !== 'json'
    const nextTitle = next === 'json'
      ? 'Импорт из JSON'
      : (editingId ? `Редактирование: ${editingExisting?.name || 'сервер'}` : 'Новый MCP-сервер')
    rollText(editorTitle, nextTitle)
    setFormError('')
    scheduleSyncSegmentThumbs(editorCard)
    if (next === 'json') {
      updateJsonPreview()
      jsonInput.focus()
    }
  }

  function syncUrlWarning(): void {
    const val = urlInput.value.trim()
    if (!val) {
      urlHint.textContent = ''
      setCollapseOpen(urlHintCollapse.shell, false)
      return
    }
    const check = validateMcpHttpUrl(val)
    if (check.ok && check.isInsecureRemote) {
      urlHint.textContent = 'Внимание: используется незашифрованный http:// на внешнем адресе. Рекомендуется https://.'
      setCollapseOpen(urlHintCollapse.shell, true)
    } else {
      urlHint.textContent = ''
      setCollapseOpen(urlHintCollapse.shell, false)
    }
  }

  let editorRevision = 0
  async function pickFolder(button: HTMLButtonElement): Promise<string | undefined> {
    const revision = editorRevision
    button.disabled = true
    try {
      const picked = await window.api?.workspace?.selectFolder?.()
      if (revision === editorRevision && editorOpen && transport === 'stdio' && !formPane.hidden) return picked || undefined
    } catch {
      if (revision === editorRevision) setFormError('Не удалось выбрать папку. Проверьте доступ и повторите.')
    } finally { button.disabled = false }
    return undefined
  }

  function openEditorForm(seed?: McpServerUpsertInput, existing?: McpServerPublicView): void {
    if (saving) return
    activationNote.hidden = !!existing
    modeSegments.hidden = !!existing
    editingId = existing?.id
    editingExisting = existing
    showEditor()

    const source = seed ?? existing
    setTransport(source?.transport ?? 'http')
    nameInput.value = source?.name ?? ''
    setTrustPolicy(normalizeMcpTrustPolicy(source?.trustPolicy))

    urlInput.value = source?.transport === 'http' ? (source.url ?? '') : ''
    syncUrlWarning()
    bearerInput.value = ''
    bearerInput.type = 'password'
    bearerToggle.textContent = 'Показать'
    bearerHasStored = false
    bearerCleared = false
    customHeaders = []

    const srcHeaders = existing?.headers ?? seed?.headers ?? []
    if (srcHeaders.length === 1 && srcHeaders[0].key.toLowerCase() === 'authorization') {
      const hdr = srcHeaders[0]
      bearerHasStored = Boolean(existing && 'hasValue' in hdr && hdr.hasValue)
      if (!existing && 'value' in hdr && typeof hdr.value === 'string') {
        bearerInput.value = hdr.value
      }
      setAuthMode('bearer')
    } else if (srcHeaders.length > 0) {
      customHeaders = srcHeaders.map(h => ({
        key: h.key,
        value: 'value' in h && typeof h.value === 'string' ? h.value : '',
        isSecret: Boolean(h.isSecret ?? isLikelySecretKey(h.key)),
        hasExistingSecret: Boolean(existing && h.isSecret && 'hasValue' in h && h.hasValue)
      }))
      setAuthMode('custom')
    } else {
      setAuthMode('none')
    }

    const rawCmd = source?.transport === 'stdio' ? editableCommand(source) : ''
    cmdInput.value = rawCmd
    cwdInput.value = source?.cwd ?? ''
    const srcEnv = existing?.env ?? seed?.env ?? []
    envRows = srcEnv.map(e => ({
      key: e.key,
      value: 'value' in e && typeof e.value === 'string' ? e.value : '',
      isSecret: Boolean(e.isSecret ?? isLikelySecretKey(e.key)),
      hasExistingSecret: Boolean(existing && e.isSecret && 'hasValue' in e && e.hasValue)
    }))
    renderKvRows(envList, envRows, 'Имя (напр. GITHUB_TOKEN)')
    stdAdvOpen = Boolean(cwdInput.value || envRows.length > 0)
    setCollapseOpen(stdAdvCollapse.shell, stdAdvOpen)
    stdAdvToggle.setAttribute('aria-expanded', String(stdAdvOpen))

    setEditorMode('form')
    if (transport === 'http') {
      if (urlInput.value && authMode === 'bearer' && !bearerHasStored) bearerInput.focus()
      else urlInput.focus()
    } else {
      cmdInput.focus()
    }
  }

  function openPresetForm(preset: McpPresetTemplate): void {
    openEditorForm(preset.defaults)
    if (preset.tokenHint) {
      showStatus(preset.tokenHint, 'neutral')
    }
  }

  function openJsonEditor(): void {
    openEditorForm()
    setEditorMode('json')
  }

  let returnTo: HTMLButtonElement | null = null
  let listScrollTop = 0

  function showEditor(): void {
    editorRevision++
    closeBtn.ariaLabel = closeBtn.title = 'Вернуться к подключениям'
    showStatus('')
    returnTo = host.querySelector<HTMLButtonElement>('button:focus')
    listScrollTop = scrollWrap.scrollTop
    scrollWrap.scrollTop = 0
    editorOpen = true
    editorCard.hidden = false
    editorCard.inert = false
    setCollapseOpen(inlinePresetsCollapse.shell, false)
    summaryPresetsToggle.setAttribute('aria-expanded', 'false')
  }

  function closeEditor(): void {
    editorRevision++
    closeBtn.ariaLabel = closeBtn.title = 'Вернуться в чат'
    jsonInput.value = ''
    jsonPreview.replaceChildren()
    bearerInput.value = ''
    bearerInput.type = 'password'
    customHeaders = []
    envRows = []
    customHeadersList.replaceChildren()
    envList.replaceChildren()
    urlInput.value = cmdInput.value = cwdInput.value = ''
    editorOpen = false
    editorCard.hidden = true
    editorCard.inert = true
    editingId = undefined
    editingExisting = undefined
    setFormError('')
    scrollWrap.scrollTop = listScrollTop
    const target = returnTo?.offsetWidth ? returnTo : addTopBtn
    target.focus({ preventScroll: true })
    returnTo = null
  }

  function buildHeadersForSave(): McpKeyValueInput[] {
    if (authMode === 'none') return []
    if (authMode === 'bearer') {
      const typed = bearerInput.value.trim()
      if (!typed && bearerCleared) return []
      if (!typed && !bearerHasStored) return []
      const normalizedValue = typed && !/^bearer\s+/i.test(typed) ? `Bearer ${typed}` : typed
      return [{
        key: 'Authorization',
        ...(normalizedValue ? { value: normalizedValue } : {}),
        isSecret: true,
        ...(bearerCleared ? { clearSecret: true } : {})
      }]
    }
    return customHeaders
      .filter(r => r.key.trim().length > 0)
      .map(r => ({
        key: r.key.trim(),
        ...(r.value ? { value: r.value } : {}),
        isSecret: r.isSecret,
        ...(r.clearSecret ? { clearSecret: true } : {})
      }))
  }

  function buildEnvForSave(): McpKeyValueInput[] {
    return envRows
      .filter(r => r.key.trim().length > 0)
      .map(r => ({
        key: r.key.trim(),
        ...(r.value ? { value: r.value } : {}),
        isSecret: r.isSecret,
        ...(r.clearSecret ? { clearSecret: true } : {})
      }))
  }

  async function handleFormSubmit(): Promise<void> {
    if (saving) return
    setFormError('')
    try {
      let payload: McpServerUpsertInput
      if (transport === 'http') {
        const check = validateMcpHttpUrl(urlInput.value)
        if (!check.ok) {
          setFormError(check.error)
          urlInput.focus()
          return
        }
        payload = {
          ...(editingId ? { id: editingId } : {}),
          name: nameInput.value.trim() || undefined,
          enabled: editingExisting?.enabled ?? false,
          transport: 'http',
          trustPolicy,
          url: check.url,
          headers: buildHeadersForSave()
        }
      } else {
        let split: ReturnType<typeof splitCommandLineArgs>
        try {
          split = splitCommandLineArgs(cmdInput.value.trim())
        } catch {
          setFormError('Проверьте кавычки и переносы строк в команде.')
          cmdInput.focus()
          return
        }
        if (!split.command) {
          setFormError('Укажите команду запуска локального сервера.')
          cmdInput.focus()
          return
        }
        payload = {
          ...(editingId ? { id: editingId } : {}),
          name: nameInput.value.trim() || undefined,
          enabled: editingExisting?.enabled ?? false,
          transport: 'stdio',
          trustPolicy,
          command: split.command,
          args: split.args,
          ...(cwdInput.value.trim() ? { cwd: cwdInput.value.trim() } : {}),
          env: buildEnvForSave()
        }
      }

      if (conflict(payload, servers)) {
        setFormError('Это имя уже занято. Укажите другое название или измените существующее подключение.')
        nameInput.focus()
        return
      }
      if (editingExisting?.enabled && !await askDecision({
        title: 'Изменить активное подключение?', subject: endpointLabel(payload),
        detail: TRUST_HINTS[trustPolicy] + ' Новые параметры применятся при следующем подключении.',
        confirm: 'Сохранить'
      })) return
      saving = true
      editorSurface.inert = true
      editorSurface.ariaBusy = 'true'
      formSaveBtn.disabled = true
      const saved = await saveMcpServer(payload)
      listVersion++
      servers = servers.some(server => server.id === saved.id)
        ? servers.map(server => server.id === saved.id ? saved : server) : [...servers, saved]
      closeEditor()
      renderList()
      showStatus(saved.enabled ? 'Изменения сохранены.' : 'Сервер сохранён и выключен.', 'success')
    } catch {
      setFormError('Не удалось сохранить сервер. Проверьте настройки подключения и повторите попытку.')
    } finally {
      saving = false
      formSaveBtn.disabled = false
      editorSurface.inert = false
      editorSurface.ariaBusy = 'false'
    }
  }

  function updateJsonPreview(): string | undefined {
    const raw = jsonInput.value.trim()
    jsonSubmitBtn.disabled = true
    jsonPreview.replaceChildren()
    setCollapseOpen(jsonPreviewCollapse.shell, !!raw)
    if (!raw) return
    try {
      const review = reviewImport(raw, servers)
      jsonPreview.dataset.state = 'ready'
      jsonPreview.append(el('strong', '', 'Будет добавлено · ' + review.entries.length))
      for (const entry of review.entries) {
        const row = el('div', 'plugins-review-row')
        row.append(el('span', '', entry.name), el('code', '', entry.endpoint))
        jsonPreview.append(row)
      }
      if (review.skipped) jsonPreview.append(el('p', '', 'Пропущено некорректных записей · ' + review.skipped))
      if (review.privateFields) jsonPreview.append(el('p', '', 'Скрыто секретных полей · ' + review.privateFields))
      jsonPreview.append(el('p', '', 'Запуск отключён. Для инструментов потребуется подтверждение.'))
      jsonSubmitBtn.disabled = saving
      return review.json
    } catch (error) {
      jsonPreview.dataset.state = 'error'
      jsonPreview.textContent = error instanceof Error ? error.message : 'Некорректный JSON'
      return undefined
    }
  }

  async function handleJsonImport(): Promise<void> {
    if (saving || !editorOpen || jsonPane.hidden) return
    const reviewed = updateJsonPreview()
    if (!reviewed) return
    let retryable = false
    try {
      saving = true
      editorSurface.ariaBusy = 'true'
      editorSurface.inert = true
      jsonSubmitBtn.disabled = true
      // IPC imports update existing connections by name. Check again in case
      // the list changed while the user was editing the pasted JSON.
      const current = await loadMcpSnapshot()
      if (!editorOpen || !active) return
      servers = current.servers
      renderList()
      if (reviewed !== updateJsonPreview()) return
      const result = await importMcpJson(reviewed)
      servers = result.snapshot.servers
      listVersion++
      closeEditor()
      renderList()
      showStatus('Добавлено серверов · ' + result.importedIds.length + '. Включите нужные в списке.', 'success')
    } catch {
      retryable = true
      setCollapseOpen(jsonPreviewCollapse.shell, true)
      jsonPreview.dataset.state = 'error'
      jsonPreview.textContent = 'Не удалось сохранить подключения. Проверьте список и повторите импорт.'
    } finally {
      saving = false
      editorSurface.inert = false
      editorSurface.ariaBusy = 'false'
      jsonSubmitBtn.disabled = !retryable && jsonPreview.dataset.state === 'error'
    }
  }

  function renderToolItems(drawer: HTMLElement, tools: readonly McpToolSummary[]): void {
    drawer.replaceChildren()
    for (let i = 0; i < tools.length; i++) {
      const tool = tools[i]
      const item = el('div', 'plugins-tool-item')
      item.style.animationDelay = `${Math.min(i * 18, 160)}ms`
      const itemHead = el('div', 'plugins-tool-head')
      itemHead.append(el('code', 'plugins-tool-name', tool.name))
      if (tool.readOnlyHint) {
        itemHead.append(el('span', 'plugins-tool-badge', 'Чтение'))
      }
      item.append(itemHead)
      if (tool.description) {
        item.append(el('p', 'plugins-tool-desc', tool.description))
      }
      drawer.append(item)
    }
  }

  function createServerCardHandles(serverId: string): ServerCardHandles {
    const shell = el('div', 'plugins-card-shell is-entering')
    shell.dataset.serverShellId = serverId
    const shellInner = el('div', 'plugins-card-shell-inner')

    const card = el('article', 'settings-card plugins-server-card')
    card.dataset.serverId = serverId

    const topRow = el('div', 'plugins-server-top')
    const titleGroup = el('div', 'plugins-server-title-group')
    const dot = el('span', 'plugins-status-dot')
    dot.setAttribute('aria-hidden', 'true')
    const title = el('h4', 'plugins-server-name')
    const transportTag = el('span', 'settings-value-tag')
    const policyTag = el('span', 'settings-value-tag plugins-policy-tag')
    titleGroup.append(dot, title, transportTag, policyTag)

    const switchBtn = el('button', 'settings-switch')
    switchBtn.type = 'button'
    switchBtn.setAttribute('role', 'switch')
    topRow.append(titleGroup, switchBtn)

    const endpoint = el('p', 'plugins-server-endpoint')
    const statusText = el('p', 'plugins-server-probe')

    const actions = el('div', 'plugins-server-actions')
    const testBtn = el('button', 'settings-action-btn settings-action-subtle plugins-server-test', 'Проверить')
    testBtn.type = 'button'

    const toolsBtn = el('button', 'settings-action-btn settings-action-subtle plugins-server-tools-toggle')
    toolsBtn.type = 'button'
    toolsBtn.hidden = true

    const editBtn = el('button', 'settings-action-btn settings-action-subtle plugins-server-edit', 'Изменить')
    editBtn.type = 'button'

    const deleteBtn = el('button', 'settings-action-btn settings-action-subtle settings-action-danger plugins-server-delete', 'Удалить')
    deleteBtn.type = 'button'

    actions.append(testBtn, toolsBtn, editBtn, deleteBtn)

    const toolsCollapse = createCollapse('plugins-tools-collapse')
    setCollapseOpen(toolsCollapse.shell, false)
    const toolsDrawer = el('div', 'plugins-tools-drawer zipply-scroll')
    toolsCollapse.inner.append(toolsDrawer)

    card.append(topRow, endpoint, statusText, actions, toolsCollapse.shell)
    shellInner.append(card)
    shell.append(shellInner)

    const lookupServer = (): McpServerPublicView | undefined => servers.find(s => s.id === serverId)

    switchBtn.addEventListener('click', async () => {
      const srv = lookupServer()
      if (!srv || changing.has(serverId) || testingIds.has(serverId)) return
      if (!srv.enabled && !await askDecision({
        title: 'Включить «' + srv.name + '»?', subject: endpointLabel(srv),
        detail: (srv.transport === 'stdio' ? 'Проверка и вызовы могут запускать локальную команду. ' : '') +
          TRUST_HINTS[srv.trustPolicy], confirm: 'Включить'
      })) return
      if (!active || lookupServer() !== srv) return
      changing.add(serverId)
      patchServerCard(handles, srv)
      try {
        const updated = await toggleMcpServer(srv.id, !srv.enabled)
        servers = servers.map(s => (s.id === updated.id ? updated : s))
        renderList()
      } catch (error) {
        showStatus('Не удалось изменить состояние. Попробуйте ещё раз.', 'error')
      } finally {
        changing.delete(serverId)
        const current = lookupServer()
        if (current) patchServerCard(handles, current)
      }
    })

    testBtn.addEventListener('click', async () => {
      const srv = lookupServer()
      if (!srv?.enabled || changing.has(serverId) || testingIds.has(serverId)) return
      testingIds.add(srv.id)
      renderList()
      try {
        const updated = await testMcpServer(srv.id)
        testingIds.delete(srv.id)
        servers = servers.map(s => (s.id === updated.id ? updated : s))
        if (updated.lastTest?.status === 'connected') {
          expandedToolsIds.add(srv.id)
          showStatus(`«${updated.name}» подключён.`, 'success')
        } else if (updated.lastTest?.error) {
          showStatus('Проверьте параметры подключения и повторите проверку.', 'error')
        }
        renderList()
      } catch (error) {
        testingIds.delete(srv.id)
        renderList()
        showStatus('Сервер не ответил. Проверьте подключение и повторите попытку.', 'error')
      }
    })

    toolsBtn.addEventListener('click', () => {
      if (expandedToolsIds.has(serverId)) expandedToolsIds.delete(serverId)
      else expandedToolsIds.add(serverId)
      const srv = lookupServer()
      if (srv) patchServerCard(handles, srv)
    })

    editBtn.addEventListener('click', () => {
      const srv = lookupServer()
      if (srv) openEditorForm(undefined, srv)
    })

    deleteBtn.addEventListener('click', async () => {
      const srv = lookupServer()
      if (!srv || changing.has(serverId) || testingIds.has(serverId) || !await askDecision({
        title: 'Удалить подключение?', subject: srv.name,
        detail: 'Настройки и сохранённые ключи исчезнут из списка. Программа на диске останется.',
        confirm: 'Удалить', danger: true
      }) || !active || lookupServer() !== srv) return
      changing.add(serverId)
      patchServerCard(handles, srv)
      try {
        if (!await deleteMcpServer(srv.id)) throw new Error('Rejected')
        servers = servers.filter(item => item.id !== srv.id)
        removeCardSmoothly(srv.id)
        syncSummaryAndEmptyState()
        showStatus('Подключение удалено.', 'neutral')
        addTopBtn.focus({ preventScroll: true })
      } catch {
        showStatus('Не удалось удалить подключение. Повторите попытку.', 'error')
      } finally {
        changing.delete(serverId)
        if (lookupServer() === srv) patchServerCard(handles, srv)
      }
    })

    const handles: ServerCardHandles = {
      shell,
      card,
      title,
      transportTag,
      policyTag,
      switchBtn,
      endpoint,
      statusText,
      testBtn,
      toolsBtn,
      toolsShell: toolsCollapse.shell,
      toolsDrawer,
      editBtn,
      deleteBtn,
      toolsSignature: ''
    }
    return handles
  }

  function patchServerCard(handles: ServerCardHandles, server: McpServerPublicView): void {
    const testing = testingIds.has(server.id)
    const testStatus = testing ? 'checking' : (server.lastTest?.status ?? 'idle')
    handles.card.dataset.enabled = String(server.enabled)
    handles.card.dataset.probeStatus = testStatus
    handles.title.textContent = server.name
    handles.transportTag.textContent = server.transport === 'http' ? 'URL' : 'Команда'
    handles.policyTag.textContent = POLICY_LABELS[server.trustPolicy]

    handles.switchBtn.setAttribute('aria-checked', String(server.enabled))
    handles.switchBtn.setAttribute('aria-label', `${server.enabled ? 'Выключить' : 'Включить'} ${server.name}`)

    handles.endpoint.textContent = endpointLabel(server)
    handles.statusText.textContent = formatStatusLabel(server, testing)

    handles.testBtn.textContent = testing ? 'Проверка…' : 'Проверить'
    const pending = testing || changing.has(server.id)
    handles.switchBtn.disabled = handles.editBtn.disabled = handles.deleteBtn.disabled = pending
    handles.card.ariaBusy = String(pending)
    handles.testBtn.disabled = pending || !isElectronMcpAvailable() || !server.enabled
    handles.testBtn.title = !server.enabled ? 'Сначала включите сервер'
      : !isElectronMcpAvailable() ? 'Проверка доступна только в приложении Zipply' : 'Проверить подключение'

    const tools = server.lastTest?.tools ?? []
    if (tools.length > 0) {
      const isExpanded = expandedToolsIds.has(server.id)
      handles.toolsBtn.hidden = false
      handles.toolsBtn.textContent = `Инструменты (${tools.length})`
      handles.toolsBtn.setAttribute('aria-expanded', String(isExpanded))
      const sig = JSON.stringify(tools)
      if (sig !== handles.toolsSignature) {
        handles.toolsSignature = sig
        renderToolItems(handles.toolsDrawer, tools)
      }
      setCollapseOpen(handles.toolsShell, isExpanded)
    } else {
      handles.toolsBtn.hidden = true
      setCollapseOpen(handles.toolsShell, false)
    }
  }

  function removeCardSmoothly(serverId: string): void {
    const handles = cardRegistry.get(serverId)
    if (!handles) return
    cardRegistry.delete(serverId)
    const hasRealLayout = typeof (handles.shell as { getBoundingClientRect?: unknown }).getBoundingClientRect === 'function'
    if (!hasRealLayout || reducedMotionQuery?.matches) {
      handles.shell.remove()
      return
    }
    handles.shell.dataset.removing = 'true'
    window.setTimeout(() => {
      handles.shell.remove()
    }, 210)
  }

  function syncSummaryAndEmptyState(): void {
    const hasServers = servers.length > 0
    subtitle.textContent = hasServers
      ? 'Серверы MCP добавляют инструменты для работы с проектами.'
      : 'Подключите первый сервер вручную или выберите шаблон.'
    emptyCard.hidden = hasServers
    summaryBar.hidden = !hasServers
    if (!hasServers) {
      setCollapseOpen(inlinePresetsCollapse.shell, false)
      summaryPresetsToggle.setAttribute('aria-expanded', 'false')
    } else {
      const enabledCount = servers.filter(s => s.enabled).length
      rollText(summaryText, `Включено: ${enabledCount} из ${servers.length}`)
    }
  }

  function renderList(): void {
    syncSummaryAndEmptyState()
    const nextIds = new Set(servers.map(s => s.id))
    for (const existingId of [...cardRegistry.keys()]) {
      if (!nextIds.has(existingId)) {
        removeCardSmoothly(existingId)
      }
    }

    for (let i = 0; i < servers.length; i++) {
      const server = servers[i]
      let handles = cardRegistry.get(server.id)
      if (!handles) {
        handles = createServerCardHandles(server.id)
        cardRegistry.set(server.id, handles)
        serverList.append(handles.shell)
      }
      patchServerCard(handles, server)
      if (serverList.children[i] !== handles.shell) {
        const refNode = serverList.children[i] ?? null
        serverList.insertBefore(handles.shell, refNode)
      }
    }
  }

  async function refreshList(): Promise<void> {
    const revision = ++listVersion
    try {
      const snapshot = await loadMcpSnapshot()
      if (revision !== listVersion) return
      servers = snapshot.servers
      renderList()
    } catch (error) {
      if (revision === listVersion) showStatus('Не удалось загрузить список. Откройте плагины ещё раз.', 'error')
    }
  }

  host.closest('dialog')?.addEventListener('cancel', event => {
    if (!active || !(editorOpen || saving)) return
    event.preventDefault()
    if (!saving) closeEditor()
  }, true)

  // --- Wire primary events ---
  closeBtn.addEventListener('click', () => {
    if (saving) return
    if (editorOpen) { closeEditor(); return }
    window.dispatchEvent(new CustomEvent('zipply:set-section', { detail: { section: 'workspace' } }))
  })
  addTopBtn.addEventListener('click', () => openEditorForm())
  jsonTopBtn.addEventListener('click', () => openJsonEditor())
  formCancelBtn.addEventListener('click', closeEditor)
  jsonCancelBtn.addEventListener('click', closeEditor)
  formSaveBtn.addEventListener('click', () => { void handleFormSubmit() })
  jsonSubmitBtn.addEventListener('click', () => { void handleJsonImport() })
  urlInput.addEventListener('input', syncUrlWarning)
  jsonInput.addEventListener('input', updateJsonPreview)
  window.addEventListener('resize', () => {
    if (active) scheduleSyncSegmentThumbs(host)
  })

  window.addEventListener('keydown', (event) => {
    if (!active || event.key !== 'Escape' || event.defaultPrevented || event.isComposing ||
        document.querySelector('.decision-dialog[open]')) return
    if (saving) { event.preventDefault(); return }
    if (editorOpen) {
      event.preventDefault()
      closeEditor()
      return
    }
    event.preventDefault()
    window.dispatchEvent(new CustomEvent('zipply:set-section', { detail: { section: 'workspace' } }))
  })

  return {
    async activate(): Promise<void> {
      active = true
      host.hidden = false
      host.inert = false
      scheduleSyncSegmentThumbs(host)
      await refreshList()
    },
    deactivate(): void {
      active = false
      listVersion++
      if (editorOpen && !saving) closeEditor()
      host.hidden = true
      host.inert = true
    }
  }
}
