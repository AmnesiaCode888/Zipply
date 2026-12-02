import type { DemoChatSession } from './chat-sessions'
import { showContextMenu, type ContextMenuEntry } from './context-menu'
import { animateListReorder } from './list-reorder'
import { appStorage } from './services/appStorage'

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
  const projectList = document.querySelector<HTMLUListElement>('.sidebar-project-list')
  const projectsLabel = document.querySelector<HTMLElement>('#sidebar-projects-label')
  const chatsLabel = document.querySelector<HTMLElement>('#sidebar-chats-label')
  const chatList = document.querySelector<HTMLElement>('.sidebar-chat-list')

  let projects = loadProjects()
  let bridge: ProjectsSessionsBridge | undefined
  let isAddingInline = false
  const projectNodes = new Map<string, ProjectDomNode>()

  const hasFolder = (folderPath: string): boolean =>
    projects.some(p => p.folderPath.toLowerCase() === folderPath.toLowerCase())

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

    const deleteProject = (): void => {
      const target = projects.find(p => p.id === project.id)
      if (!target) return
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
          icon: 'icon-close',
          danger: true,
          action: deleteProject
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
      if (e.key === 'F2') {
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
    const node: ProjectDomNode = { li, btn, collapse, sublist }
    projectNodes.set(project.id, node)
    return node
  }

  const addProjectByPath = (rawPath: string): void => {
    const cleanPath = rawPath.trim()
    if (!cleanPath) return

    const existing = projects.find(p => p.folderPath.toLowerCase() === cleanPath.toLowerCase())
    if (existing) {
      existing.expanded = true
      saveProjects(projects)
      const projectChat = bridge?.getChats().find(
        c => c.folderPath?.toLowerCase() === existing.folderPath.toLowerCase()
      )
      if (projectChat) bridge?.selectChat(projectChat)
      else bridge?.createChatInFolder(existing.folderPath)
      render()
      return
    }

    const project: ZipplyProject = {
      id: typeof crypto !== 'undefined' && crypto.randomUUID ? crypto.randomUUID() : `proj_${Date.now()}`,
      name: extractFolderName(cleanPath),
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
    if (chatsLabel) chatsLabel.hidden = projects.length === 0 || standaloneChatsCount === 0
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
      const projectChats = allChats.filter(
        c => c.folderPath?.toLowerCase() === project.folderPath.toLowerCase()
      )
      const isActive =
        Boolean(activeChat?.folderPath) &&
        activeChat!.folderPath!.toLowerCase() === project.folderPath.toLowerCase()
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

  newProjectBtn?.addEventListener('click', async () => {
    if (window.api?.workspace?.selectFolder) {
      const selected = await window.api.workspace.selectFolder()
      if (selected) addProjectByPath(selected)
    } else {
      openInlineInput()
    }
  })

  return {
    hasFolder,
    attachSessions(sessionsBridge: ProjectsSessionsBridge): void {
      bridge = sessionsBridge
      bridge.renderList()
      render()
    },
    sync: render
  }
}
