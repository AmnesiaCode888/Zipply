import { forgetEditor, trackEditor } from './workspace-drafts'
import { mountWorkspaceFilesView } from './workspace-files-view'
import { mountWorkspaceChangesView, type WorkspaceChangesViewHandle } from './workspace-changes-view'
import { mountWorkspaceFileViewer, type MountedViewHandle } from './workspace-diff-view'
import { mountWorkspaceTerminalView, type WorkspaceTerminalHandle } from './workspace-terminal-view'
import { mountWorkspaceAgentsView } from './workspace-agents-view'
import { mountWorkspaceActivity } from './workspace-activity-view'
import { isUserPromptFilePath, looksLikeUserPromptFilePath } from './services/settingsService'
import {
  getActiveWorkspaceContext, normalizeToWorkspaceRelative, splitAbsoluteFile,
  workspacePathKey, type ActiveWorkspaceContext, type WorkspaceOpenFileRequest
} from './services/workspaceContext'
import { type DocumentTarget, type WorkTab, type WorkTool, tabLabel } from './workspace-groups'

export type Resource = {
  container: HTMLElement
  handle: MountedViewHandle
  tab: WorkTab
  owner: string
  observer?: MutationObserver
  dirty: boolean
}

export function documentTarget(req: WorkspaceOpenFileRequest, root?: string): DocumentTarget {
  if (req.externalToken) return { ...req }
  const filePath = normalizeToWorkspaceRelative(req.filePath, root)
  const external = req.attachment && !looksLikeUserPromptFilePath(filePath) && splitAbsoluteFile(filePath)
  return external ? { ...req, root: external.folderPath, filePath: external.filePath } : { ...req, filePath }
}

export function documentKey(file: DocumentTarget, base = ''): string {
  if (file.externalToken) return 'picked:' + file.externalToken
  const root = file.root || base
  return workspacePathKey(root) + '/' + workspacePathKey(root, file.filePath)
}

interface ResourceCallbacks {
  tool: (kind: WorkTool, source: string) => void
  document: (target: DocumentTarget, source: string) => void
  dirty: (id: string, value: boolean) => void
  pathChange: (path: string, root: string, next?: string) => void
}

/** A tab owns its mounted view, independently of its current group and visibility. */
export function createResources(callbacks: ResourceCallbacks) {
  const resources = new Map<string, Resource>()
  const hasDraft = (path: string, base?: string): boolean => {
    const key = documentKey({ filePath: path }, base)
    for (const resource of resources.values()) {
      if (resource.tab.kind !== 'document' || !resource.handle.hasUnsavedChanges?.()) continue
      const current = resource.container.dataset.documentKey
      if (current && (key === current || current.startsWith(key + '/'))) return true
    }
    return false
  }

  function canRoute(resource: Resource): boolean {
    return resources.get(resource.tab.id) === resource && resource.owner === getActiveWorkspaceContext().sessionId
  }

  function mount(
    owner: ActiveWorkspaceContext, tab: WorkTab, pane: HTMLElement, restored: boolean, terminalId?: string
  ): Resource {
    const existing = resources.get(tab.id)
    if (existing) {
      if (existing.owner !== owner.sessionId) throw new Error('Вкладка принадлежит другому чату')
      return existing
    }
    const container = document.createElement('section')
    container.role = 'tabpanel'
    container.tabIndex = -1
    container.className = 'work-resource workspace-card-body'
    container.id = 'work-view-' + tab.id
    container.dataset.kind = tab.kind
    container.setAttribute('aria-labelledby', 'work-tab-' + tab.id)
    pane.append(container)
    const resource: Resource = {
      owner: owner.sessionId, tab, container, dirty: false, handle: { destroy: () => {} }
    }
    resources.set(tab.id, resource)
    const open = (file: DocumentTarget): void => {
      if (canRoute(resource)) callbacks.document(file, tab.id)
    }
    const tool = (kind: WorkTool): void => {
      if (canRoute(resource)) callbacks.tool(kind, tab.id)
    }
    const syncDirty = (): void => {
      const current = Boolean(resource.handle.hasUnsavedChanges?.())
      if (current === resource.dirty) return
      resource.dirty = current
      callbacks.dirty(tab.id, current)
    }

    try {
      switch (tab.kind) {
        case 'files':
          resource.handle = mountWorkspaceFilesView(container, {
            owner, onDocument: (target, root, startEditing) => open({ ...target, root, startEditing }),
            onChanges: () => tool('changes'), hasDraft, onPathChange: callbacks.pathChange
          })
          break
        case 'terminal':
          resource.handle = mountWorkspaceTerminalView(container, { context: owner, terminalId, restored })
          break
        case 'agents':
          resource.handle = mountWorkspaceAgentsView(container, { owner: owner.sessionId, tab })
          break
        case 'activity':
          resource.handle = mountWorkspaceActivity(container, owner.sessionId)
          break
        case 'changes':
          resource.handle = mountWorkspaceChangesView(container, {
            owner, hasDraft, onOpenFile: filePath => open({ filePath })
          })
          break
        case 'document': {
          const file = tab.target
          const root = file.root ?? owner.folderPath ?? ''
          container.dataset.documentKey = documentKey(file, root)
          resource.handle = mountWorkspaceFileViewer(container, {
            getSessionId: () => file.root ? '' : owner.sessionId, folderPath: root, filePath: file.filePath,
            displayName: file.displayName, externalToken: file.externalToken,
            isPersonalPrompt: !file.externalToken && isUserPromptFilePath(file.filePath),
            startInEditMode: file.startEditing, onBack: () => tool('files'),
            onStateChange: syncDirty,
            onSaved: () => {
              syncDirty()
              for (const other of resources.values()) {
                if (other !== resource && other.container.dataset.documentKey === container.dataset.documentKey) {
                  other.handle.refreshIfClean?.()
                }
              }
            }
          })
          trackEditor(tab.id, owner.sessionId, () => Boolean(resource.handle.hasUnsavedChanges?.()))
          const observer = new MutationObserver(syncDirty)
          observer.observe(container, { subtree: true, attributes: true, attributeFilter: ['hidden'] })
          container.addEventListener('input', syncDirty)
          resource.observer = observer
          break
        }
      }
    } catch (error) {
      const text = document.createElement('p')
      text.className = 'work-no-results'
      text.role = 'alert'
      text.textContent = 'Не удалось открыть «' + tabLabel(tab) + '». ' + (error instanceof Error ? error.message : '')
      container.replaceChildren(text)
    }
    return resource
  }

  function release(id: string): void {
    const resource = resources.get(id)
    if (!resource) return
    resources.delete(id)
    resource.observer?.disconnect()
    forgetEditor(id)
    resource.handle.destroy()
    resource.container.remove()
  }

  function revealTerminal(id: string, terminalId?: string): void {
    const entry = resources.get(id)
    if (entry?.tab.kind === 'terminal') (entry.handle as Partial<WorkspaceTerminalHandle>).reveal?.(terminalId)
  }

  function revealAgent(id: string, card: HTMLElement): void {
    const entry = resources.get(id)
    if (entry?.tab.kind === 'agents' && canRoute(entry)) {
      const agents = entry.handle as Partial<ReturnType<typeof mountWorkspaceAgentsView>>
      agents.reveal?.(card)
    }
  }

  function revealActivity(id: string, row: HTMLElement): void {
    const entry = resources.get(id)
    if (entry?.tab.kind === 'activity' && canRoute(entry)) {
      const activity = entry.handle as Partial<ReturnType<typeof mountWorkspaceActivity>>
      activity.reveal?.(row)
    }
  }

  function revealReply(id: string, row: HTMLElement): void {
    const entry = resources.get(id)
    if (entry?.tab.kind === 'changes' && canRoute(entry)) {
      const changes = entry.handle as WorkspaceChangesViewHandle
      changes.revealReply?.(row)
    }
  }

  return { mount, release, revealTerminal, revealAgent, revealActivity, revealReply, hasDraft, resources }
}
