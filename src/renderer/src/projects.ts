import { normalizeProjectFolderKey } from '../../shared/chatProject'
import type { DemoChatSession } from './chat-sessions'
import { showContextMenu, type ContextMenuEntry } from './context-menu'
import { animateListReorder } from './list-reorder'
import { appStorage } from './services/appStorage'
import { updateFolderSignal } from './task-signals'
import { askDecision } from './decision-dialog'

const PROJECTS_KEY = 'zipply_projects_v1'

export interface ZipplyProject {
  id: string
  name: string
  folderPath: string
  expanded?: boolean
  createdAt: number
}

export interface ProjectsSessionsBridge {
  getActiveChat: () => DemoChatSession
  getChats: () => DemoChatSession[]
  getOrCreateRow: (chat: DemoChatSession) => HTMLLIElement
  selectChat: (chat: DemoChatSession) => void
  createChatInFolder: (folderPath?: string) => void
  renderList: () => void
  clearFolderFromChats: (folderPath: string) => void
}

interface ProjectDomNode {
  li: HTMLLIElement
  btn: HTMLButtonElement
  collapse: HTMLDivElement
  sublist: HTMLUListElement
}

function sanitizeFolderPreview(name: string): string {
  const collapsed = name.trim().replace(/\s+/gu, ' ')
  const cleaned = collapsed
    .replace(/[<>:"/\\|?*\x00-\x1f]/g, '_')
    .replace(/^\.+/, '')
    .replace(/[. ]+$/, '')
    .slice(0, 80)
  return cleaned && cleaned !== '.' && cleaned !== '..' ? cleaned : 'project'
}

function joinDisplayPath(base: string, folder: string): string {
  const sep = base.includes('\\') && !base.includes('/') ? '\\' : '/'
  const trimmedBase = base.replace(/[\\/]+$/, '')
  return `${trimmedBase}${sep}${folder}`
}

function loadProjects(): ZipplyProject[] {
  try {
    const raw = appStorage.getItem(PROJECTS_KEY)
    if (!raw) return []
    const parsed: unknown = JSON.parse(raw)
    if (!Array.isArray(parsed)) return []
    return parsed.filter(
      (p): p is ZipplyProject =>
        Boolean(p) &&
        typeof p === 'object' &&
        typeof (p as ZipplyProject).id === 'string' &&
        typeof (p as ZipplyProject).name === 'string' &&
        typeof (p as ZipplyProject).folderPath === 'string'
    )
  } catch {
    return []
  }
}

function saveProjects(projects: ZipplyProject[]): void {
  try {
    appStorage.setItem(PROJECTS_KEY, JSON.stringify(projects))
  } catch {
    // ignore storage errors
  }
}

function extractFolderName(folderPath: string): string {
  const normalized = folderPath.replace(/[\\/]+$/, '')
  const parts = normalized.split(/[\\/]/)
  return parts[parts.length - 1] || normalized || 'Проект'
}

export function createProjectsController() {
  const newProjectBtn = document.querySelector<HTMLButtonElement>('.sidebar-new-project')
  const starterProject = document.querySelector<HTMLButtonElement>('#starter-project')
  let projectOpener = newProjectBtn
  const projectList = document.querySelector<HTMLUListElement>('.sidebar-project-list')
  const projectsLabel = document.querySelector<HTMLElement>('#sidebar-projects-label')
  const chatsHeader = document.querySelector<HTMLElement>('#sidebar-chats-header')
  const chatsLabel = document.querySelector<HTMLElement>('#sidebar-chats-label')
  const chatList = document.querySelector<HTMLElement>('.sidebar-chat-list')
  const creator = document.querySelector<HTMLDialogElement>('#sidebar-project-creator')
  const createForm = document.querySelector<HTMLFormElement>('#project-create-form')
  const createNameInput = document.querySelector<HTMLInputElement>('#project-create-name')
  const createPathInput = document.querySelector<HTMLInputElement>('#project-create-path')
  const createBrowseBtn = document.querySelector<HTMLButtonElement>('#project-create-browse')
  const createPreview = document.querySelector<HTMLElement>('#project-create-preview')
  const createError = document.querySelector<HTMLElement>('#project-create-error')
  const createSubmitBtn = document.querySelector<HTMLButtonElement>('#project-create-submit')
  const createCancelBtn = document.querySelector<HTMLButtonElement>('#project-create-cancel')
  const createCloseBtn = document.querySelector<HTMLButtonElement>('#project-create-close')
  const createPickBtn = document.querySelector<HTMLButtonElement>('#project-create-pick')

  let isCreating = false
  let projects = loadProjects()
  let bridge: ProjectsSessionsBridge | undefined
  let isAddingInline = false
  let isSelectingFolder = false
  const projectNodes = new Map<string, ProjectDomNode>()

  const hasFolder = (folderPath: string): boolean => {
    const key = normalizeProjectFolderKey(folderPath)
    return Boolean(key) && projects.some(p => normalizeProjectFolderKey(p.folderPath) === key)
  }

  const getProjectName = (folderPath?: string): string | undefined => {
    const key = normalizeProjectFolderKey(folderPath)
    return key ? projects.find(p => normalizeProjectFolderKey(p.folderPath) === key)?.name : undefined
  }

  const createActionIconButton = (
    iconClass: string,
    label: string,
    onClick: () => void
  ): HTMLButtonElement => {
    const btn = document.createElement('button')
    btn.type = 'button'
    btn.className = 'sidebar-project-action'
    btn.ariaLabel = label
    btn.title = label
    const icon = document.createElement('span')
    icon.className = `ui-icon pack-icon ${iconClass}`
    icon.ariaHidden = 'true'
    btn.append(icon)
    btn.addEventListener('click', e => {
      e.stopPropagation()
      onClick()
    })
    return btn
  }

  const getOrCreateProjectNode = (project: ZipplyProject): ProjectDomNode => {
    const existing = projectNodes.get(project.id)
    if (existing) return existing

    const li = document.createElement('li')
    li.className = 'sidebar-project-item'
    li.dataset.projectId = project.id

    const row = document.createElement('div')
    row.className = 'sidebar-project-row'

    const btn = document.createElement('button')
    btn.type = 'button'
    btn.className = 'sidebar-project-button'
    btn.title = project.folderPath

    const chevron = document.createElement('span')
    chevron.className = 'ui-icon pack-icon icon-chevron sidebar-project-chevron'
    chevron.ariaHidden = 'true'

    const folderIcon = document.createElement('span')
    folderIcon.className = 'ui-icon pack-icon icon-folder sidebar-project-icon'
    folderIcon.ariaHidden = 'true'

    const title = document.createElement('span')
    title.className = 'sidebar-chat-title'
    title.textContent = project.name

    btn.append(chevron, folderIcon, title)

    const beginRenameProject = (): void => {
      const target = projects.find(p => p.id === project.id)
      if (!target || row.querySelector('.sidebar-chat-rename')) return


      const input = document.createElement('input')
      input.type = 'text'
      input.className = 'sidebar-chat-rename'
      input.value = target.name
      input.ariaLabel = 'Название проекта'
      btn.hidden = true
      row.append(input)
      input.focus()
      input.select()

      let finished = false
      const finish = (commit: boolean): void => {
        if (finished) return
        finished = true
        const next = input.value.trim().replace(/\s+/gu, ' ')
        if (commit && next) {
          target.name = next
          title.textContent = next
          saveProjects(projects)
        }
        input.remove()
        btn.hidden = false
      }

      input.addEventListener('keydown', ev => {
        if (ev.key === 'Enter') {
          ev.preventDefault()
          finish(true)
          btn.focus({ preventScroll: true })
        } else if (ev.key === 'Escape') {
          ev.preventDefault()
          finish(false)
          btn.focus({ preventScroll: true })
        }
      })
      input.addEventListener('blur', () => finish(true))
    }

    const deleteProject = async (): Promise<void> => {
      const target = projects.find(p => p.id === project.id)
      if (!target) return
      const count = bridge?.getChats().filter(c => normalizeProjectFolderKey(c.folderPath) === normalizeProjectFolderKey(target.folderPath)).length ?? 0
      if (!await askDecision({
        title: 'Убрать «' + target.name + '» из списка?',
        detail: count
          ? 'Чаты останутся в разделе «Чаты» (' + count + '). Папка и файлы останутся на диске.'
          : 'Папка и файлы останутся на диске.',
        confirm: 'Убрать'
      }) || !projects.includes(target)) return
      projects = projects.filter(p => p.id !== project.id)
      projectNodes.delete(project.id)
      saveProjects(projects)
      bridge?.clearFolderFromChats(target.folderPath)
      render()
    }

    const openProjectMenu = (anchor: MouseEvent | { x: number; y: number }): void => {
      const target = projects.find(p => p.id === project.id)
      if (!target) return
      const entries: ContextMenuEntry[] = [
        {
          label: 'Новый чат в проекте',
          icon: 'icon-new-chat',
          action: () => {
            target.expanded = true
            saveProjects(projects)
            bridge?.createChatInFolder(target.folderPath)
            render()
          }
        },
        {
          label: 'Переименовать',
          icon: 'icon-edit',
          action: beginRenameProject
        }
      ]
      if (window.api?.workspace?.openFolder) {
        entries.push({
          label: 'Открыть папку',
          icon: 'icon-folder',
          action: () => {
            void window.api?.workspace?.openFolder?.(target.folderPath)
          }
        })
      }
      entries.push(
        { kind: 'separator' },
        {
          label: 'Удалить проект',
          icon: 'icon-delete',
          danger: true,
          action: () => { void deleteProject() }
        }
      )
      showContextMenu(anchor, entries)
    }

    btn.addEventListener('click', () => {
      const target = projects.find(p => p.id === project.id)
      if (!target) return
      target.expanded = target.expanded === false
      saveProjects(projects)
      render()
    })
    btn.addEventListener('contextmenu', e => {
      e.preventDefault()
      openProjectMenu(e)
    })
    btn.addEventListener('keydown', e => {
      if (e.key === 'ArrowRight' || e.key === 'ArrowLeft') {
        e.preventDefault()
        if ((e.key === 'ArrowRight') !== (btn.ariaExpanded === 'true')) btn.click()
        else if (e.key === 'ArrowRight') li.querySelector<HTMLButtonElement>('.sidebar-chat-button')?.focus()
      } else if (e.key === 'F2') {
        e.preventDefault()
        beginRenameProject()
      } else if (e.key === 'ContextMenu' || (e.shiftKey && e.key === 'F10')) {
        e.preventDefault()
        const rect = btn.getBoundingClientRect()
        openProjectMenu({ x: rect.left + rect.width / 2, y: rect.bottom })
      }
    })

    const actions = document.createElement('div')
    actions.className = 'sidebar-project-actions'
    actions.append(
      createActionIconButton('icon-add', `Новый чат в ${project.name}`, () => {
        const target = projects.find(p => p.id === project.id)
        if (!target) return
        target.expanded = true
        saveProjects(projects)
        bridge?.createChatInFolder(target.folderPath)
        render()
      })
    )

    row.append(btn, actions)

    const collapse = document.createElement('div')
    collapse.className = 'sidebar-project-collapse'
    const inner = document.createElement('div')
    inner.className = 'sidebar-project-collapse-inner'
    const sublist = document.createElement('ul')
    sublist.className = 'sidebar-project-sublist'
    inner.append(sublist)
    collapse.append(inner)

    li.append(row, collapse)
    const node: ProjectDomNode = {
      li,
      btn,
      collapse,
      sublist
    }
    projectNodes.set(project.id, node)
    return node
  }

  const addProjectRecord = (name: string, rawPath: string): void => {
    const cleanPath = rawPath.trim()
    if (!cleanPath) return
    const cleanName = name.trim() || extractFolderName(cleanPath)

    const existing = projects.find(
      p => normalizeProjectFolderKey(p.folderPath) === normalizeProjectFolderKey(cleanPath)
    )
    if (existing) {
      existing.expanded = true
      saveProjects(projects)
      const projectChat = bridge?.getChats().find(
        c => normalizeProjectFolderKey(c.folderPath) === normalizeProjectFolderKey(existing.folderPath)
      )
      if (projectChat) bridge?.selectChat(projectChat)
      else bridge?.createChatInFolder(existing.folderPath)
      render()
      return
    }

    const project: ZipplyProject = {
      id: typeof crypto !== 'undefined' && crypto.randomUUID ? crypto.randomUUID() : `proj_${Date.now()}`,
      name: cleanName,
      folderPath: cleanPath,
      expanded: true,
      createdAt: Date.now()
    }
    projects.unshift(project)
    saveProjects(projects)
    bridge?.createChatInFolder(project.folderPath)
    bridge?.renderList()
    render()
  }

  const addProjectByPath = (rawPath: string): void => {
    addProjectRecord(extractFolderName(rawPath.trim()), rawPath)
  }

  const openInlineInput = (): void => {
    if (!projectList || isAddingInline) return
    isAddingInline = true
    if (projectsLabel) projectsLabel.hidden = false
    projectList.hidden = false

    const li = document.createElement('li')
    li.className = 'sidebar-project-item'
    const input = document.createElement('input')
    input.type = 'text'
    input.className = 'sidebar-project-inline-input'
    input.placeholder = 'Путь к папке (напр. D:\\Projects\\App)'
    li.append(input)
    projectList.prepend(li)
    input.focus()

    let settled = false
    const finish = (commit: boolean): void => {
      if (settled) return
      settled = true
      isAddingInline = false
      const val = input.value.trim()
      li.remove()
      if (commit && val) addProjectByPath(val)
      else render()
    }

    input.addEventListener('keydown', e => {
      if (e.key === 'Enter') {
        e.preventDefault()
        finish(true)
      } else if (e.key === 'Escape') {
        e.preventDefault()
        finish(false)
      }
    })
    input.addEventListener('blur', () => finish(false))
  }

  const render = (): void => {
    if (!projectList) return

    const hasProjects = projects.length > 0 || isAddingInline
    const allChats = bridge?.getChats() ?? []
    const standaloneChatsCount = allChats.filter(
      c => !c.folderPath || !hasFolder(c.folderPath)
    ).length
    const hideEmptyStandaloneChats = projects.length > 0 && standaloneChatsCount === 0

    if (projectsLabel) projectsLabel.hidden = !hasProjects
    if (chatsHeader) chatsHeader.hidden = projects.length === 0
    if (chatsLabel) chatsLabel.hidden = projects.length === 0
    if (chatList) chatList.hidden = hideEmptyStandaloneChats
    projectList.hidden = !hasProjects

    if (projects.length === 0) {
      if (!isAddingInline) projectList.replaceChildren()
      return
    }

    const activeChat = bridge?.getActiveChat()

    const activeIds = new Set(projects.map(p => p.id))
    for (const id of projectNodes.keys()) {
      if (!activeIds.has(id)) projectNodes.delete(id)
    }

    const orderedNodes = projects.map(project => {
      const node = getOrCreateProjectNode(project)
      const projectKey = normalizeProjectFolderKey(project.folderPath)
      const projectChats = allChats.filter(
        c => normalizeProjectFolderKey(c.folderPath) === projectKey
      )
      const isActive =
        Boolean(activeChat?.folderPath) &&
        normalizeProjectFolderKey(activeChat!.folderPath) === projectKey
      const isExpanded = project.expanded !== false

      node.li.toggleAttribute('data-active', isActive)
      node.li.toggleAttribute('data-expanded', isExpanded)
      node.btn.setAttribute('aria-expanded', String(isExpanded))
      node.collapse.inert = !isExpanded

      if (projectChats.length > 0 && bridge) {
        const rows = projectChats.map(chat => bridge!.getOrCreateRow(chat))
        const unchanged =
          node.sublist.childElementCount === rows.length &&
          rows.every((r, idx) => node.sublist.children[idx] === r)
        if (!unchanged) {
          if (isExpanded) animateListReorder(node.sublist, rows, () => node.sublist.replaceChildren(...rows))
          else node.sublist.replaceChildren(...rows)
        }
      } else if (!node.sublist.querySelector('.sidebar-project-empty')) {
        const empty = document.createElement('li')
        empty.className = 'sidebar-project-empty'
        empty.textContent = 'Нет чатов'
        node.sublist.replaceChildren(empty)
      }

      updateFolderSignal(node.li)
      return node.li
    })

    // Sync projectList order in place without destroying existing project DOM elements (preserves CSS collapse transitions)
    const inlineItem = projectList.querySelector<HTMLElement>('.sidebar-project-inline-input')?.closest('li')
    const desired = inlineItem ? [inlineItem, ...orderedNodes] : orderedNodes
    const orderUnchanged =
      projectList.childElementCount === desired.length &&
      desired.every((el, idx) => projectList.children[idx] === el)
    if (!orderUnchanged) {
      animateListReorder(projectList, desired, () => projectList.replaceChildren(...desired))
    }
  }

  const defaultProjectsBase = (): string =>
    window.api?.workspace?.defaultProjectsDir || '~/Zipply/projects'

  const resolvePreviewProjectPath = (rawName: string, rawPath: string): string => {
    const folderName = sanitizeFolderPreview(rawName || 'new-project')
    const base = rawPath || defaultProjectsBase()
    const normBase = base.replace(/[\\/]+$/, '')
    const lastSeg = normBase.split(/[\\/]/).pop() || ''
    return rawPath && lastSeg.toLowerCase() === folderName.toLowerCase()
      ? normBase
      : joinDisplayPath(base, folderName)
  }

  const showCreatorError = (msg: string): void => {
    if (!createError) return
    createError.textContent = msg
    createError.hidden = !msg
  }

  const updateCreatorPreview = (): void => {
    if (!createPreview || !createNameInput || !createPathInput) return
    const rawName = createNameInput.value.trim()
    const rawPath = createPathInput.value.trim()
    if (!rawName && rawPath) {
      createPreview.textContent = `Папка: ${rawPath}`
      return
    }
    createPreview.textContent = `Папка: ${resolvePreviewProjectPath(rawName, rawPath)}`
  }

  const isCreatorOpen = (): boolean =>
    Boolean(creator && (creator.open || creator.hasAttribute('open')))

  const setCreatorOpen = (open: boolean, restoreFocus = false): void => {
    if (!creator || !newProjectBtn) return
    if (!open && (isSelectingFolder || isCreating)) return
    if (open) {
      showCreatorError('')
      if (createNameInput) createNameInput.value = ''
      if (createPathInput) {
        createPathInput.value = ''
        createPathInput.placeholder = 'Путь (необязательно)'
      }
      if (createBrowseBtn) {
        createBrowseBtn.hidden = typeof window.api?.workspace?.selectFolder !== 'function'
      }
      updateCreatorPreview()
      if (!creator.open) {
        if (typeof creator.showModal === 'function') creator.showModal()
        else creator.setAttribute('open', '')
      }
      requestAnimationFrame(() => createNameInput?.focus())
    } else {
      if (isCreatorOpen()) {
        if (typeof creator.close === 'function') creator.close()
        else creator.removeAttribute('open')
      }
      if (restoreFocus) {
        projectOpener?.focus({ preventScroll: true })
      }
    }
  }

  if (creator && createForm && createNameInput && createPathInput) {
    let closeOnBackdrop = false

    for (const button of [newProjectBtn, starterProject]) {
      button?.addEventListener('click', () => {
        projectOpener = button
        setCreatorOpen(!isCreatorOpen())
      })
    }

    createNameInput.addEventListener('input', () => {
      showCreatorError('')
      updateCreatorPreview()
    })
    createPathInput.addEventListener('input', () => {
      showCreatorError('')
      updateCreatorPreview()
    })

    createCancelBtn?.addEventListener('click', () => setCreatorOpen(false, true))
    createCloseBtn?.addEventListener('click', () => setCreatorOpen(false, true))

    createBrowseBtn?.addEventListener('click', async () => {
      if (!window.api?.workspace?.selectFolder || isSelectingFolder || isCreating) return
      isSelectingFolder = true
      try {
        const selected = await window.api.workspace.selectFolder()
        if (selected) {
          createPathInput.value = selected
          updateCreatorPreview()
          if (!createNameInput.value.trim()) createNameInput.focus()
        }
      } catch {
        showCreatorError('Не удалось выбрать папку. Проверьте доступ и повторите.')
      } finally {
        isSelectingFolder = false
      }
    })

    createPickBtn?.addEventListener('click', async () => {
      if (isCreating) return
      if (window.api?.workspace?.selectFolder) {
        if (isSelectingFolder) return
        isSelectingFolder = true
        try {
          const selected = await window.api.workspace.selectFolder()
          if (selected) {
            addProjectByPath(selected)
            isSelectingFolder = false
            setCreatorOpen(false)
          }
        } catch {
          showCreatorError('Не удалось открыть выбранную папку.')
        } finally {
          isSelectingFolder = false
        }
        return
      }
      createNameInput.value = ''
      createPathInput.placeholder = 'Путь к папке (напр. D:\\Projects\\App)'
      updateCreatorPreview()
      createPathInput.focus()
    })

    createForm.addEventListener('submit', async event => {
      event.preventDefault()
      if (isCreating || isSelectingFolder) return
      const rawName = createNameInput.value.trim().replace(/\s+/gu, ' ')
      const rawPath = createPathInput.value.trim()
      if (!rawName && !rawPath) {
        showCreatorError('Укажите название проекта или путь к папке.')
        createNameInput.focus()
        return
      }
      if (!rawName && rawPath) {
        addProjectByPath(rawPath)
        setCreatorOpen(false)
        return
      }

      const createProjectApi = window.api?.workspace?.createProject
      if (createProjectApi) {
        isCreating = true
        if (createSubmitBtn) createSubmitBtn.disabled = true
        showCreatorError('')
        try {
          const res = await createProjectApi(rawName, rawPath || undefined)
          if (!res?.success || !res.folderPath) {
            showCreatorError(res?.error || 'Не удалось создать папку проекта.')
            return
          }
          addProjectRecord(res.name || rawName, res.folderPath)
          isCreating = false
          setCreatorOpen(false)
        } catch (err) {
          showCreatorError(err instanceof Error ? err.message : 'Не удалось создать проект.')
        } finally {
          isCreating = false
          if (createSubmitBtn) createSubmitBtn.disabled = false
        }
        return
      }

      addProjectRecord(rawName, resolvePreviewProjectPath(rawName, rawPath))
      setCreatorOpen(false)
    })

    creator.addEventListener('cancel', event => {
      event.preventDefault()
      if (!isSelectingFolder) setCreatorOpen(false, true)
    })

    creator.addEventListener('pointerdown', event => {
      closeOnBackdrop = !isSelectingFolder && event.target === creator && event.button === 0
    })
    creator.addEventListener('pointercancel', () => {
      closeOnBackdrop = false
    })
    creator.addEventListener('click', event => {
      // Do not close when text selection drag starts inside an input and finishes on the backdrop.
      const shouldClose = closeOnBackdrop && event.target === creator && event.detail > 0
      closeOnBackdrop = false
      if (shouldClose) setCreatorOpen(false, true)
    })
  } else {
    newProjectBtn?.addEventListener('click', async () => {
      if (window.api?.workspace?.selectFolder) {
        const selected = await window.api.workspace.selectFolder()
        if (selected) addProjectByPath(selected)
      } else {
        openInlineInput()
      }
    })
  }

  return {
    hasFolder,
    openCreator: (opener: HTMLButtonElement) => {
      projectOpener = opener
      setCreatorOpen(true)
    },
    getProjectName,
    listProjects: () => projects.map(p => ({ name: p.name, folderPath: p.folderPath })),
    expandFolder(folderPath: string): void {
      const key = normalizeProjectFolderKey(folderPath)
      const target = key ? projects.find(p => normalizeProjectFolderKey(p.folderPath) === key) : undefined
      if (target && target.expanded === false) {
        target.expanded = true
        saveProjects(projects)
        render()
      }
    },
    attachSessions(sessionsBridge: ProjectsSessionsBridge): void {
      bridge = sessionsBridge
      bridge.renderList()
      render()
    },
    sync: render
  }
}
