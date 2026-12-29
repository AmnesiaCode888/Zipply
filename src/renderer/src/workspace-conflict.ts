import { askDecision } from './decision-dialog'
import { mergeWorkspaceText } from './services/mergeWorkspaceText'

type Conflict = {
  filePath: string
  folderPath: string
  root: HTMLElement
  base: string
  local: string
  disk: string
  valid: () => boolean
  busy: (pending: boolean) => void
  notice: (message: string) => void
  accept: (disk: string, value: string) => void
}

/** Resolving a conflict changes the local buffer only. A second explicit save
 * is needed even after a clean three-way merge. */
export function presentFileConflict(opts: Conflict): HTMLDialogElement {
  const { base, local, disk, root } = opts
  const document = root.ownerDocument
  const lifetime = new AbortController()
  let busy = false
  const merged = mergeWorkspaceText(base, local, disk)
  const panel = document.createElement('dialog')
  panel.className = 'ws-conflict-dialog'
  panel.ariaLabel = 'Конфликт сохранения'
  const close = (): void => {
    lifetime.abort()
    if (panel.open) panel.close()
    document.defaultView?.removeEventListener('pagehide', close)
    panel.remove()
  }
  panel.addEventListener('close', close, { once: true })
  document.defaultView?.addEventListener('pagehide', close, { once: true })
  const title = document.createElement('h2')
  title.textContent = 'Файл изменился на диске'
  const path = document.createElement('p')
  path.textContent = opts.filePath
  const versions = document.createElement('div')
  versions.className = 'ws-conflict-versions'
  const addVersion = (parent: HTMLElement, label: string, text: string, readOnly = true): HTMLTextAreaElement => {
    const field = document.createElement('label')
    field.textContent = label
    const input = document.createElement('textarea')
    input.value = text
    input.readOnly = readOnly
    input.spellcheck = false
    field.append(input)
    parent.append(field)
    return input
  }
  addVersion(versions, 'Исходный текст', base)
  addVersion(versions, 'Ваши исправления', local)
  addVersion(versions, 'Версия на диске', disk)
  panel.append(title, path, versions)
  const draft = addVersion(panel, merged === null ? 'Объедините правки вручную' : 'Предложенное объединение', merged ?? local, false)
  const controls = document.createElement('div')
  controls.className = 'ws-conflict-controls'
  const message = document.createElement('span')
  message.setAttribute('role', 'status')
  const button = (label: string, action: () => void): HTMLButtonElement => {
    const result = document.createElement('button')
    result.type = 'button'
    result.className = 'ws-btn ws-btn-ghost'
    result.textContent = label
    result.addEventListener('click', action)
    controls.append(result)
    return result
  }
  const canAct = (): boolean => panel.open && opts.valid() && root.ownerDocument === document
  const run = async (action: () => Promise<void>): Promise<void> => {
    if (busy || !canAct()) return
    busy = true
    opts.busy(true)
    panel.ariaBusy = 'true'
    message.textContent = ''
    draft.readOnly = true
    for (const control of controls.querySelectorAll('button')) control.disabled = true
    try { await action() }
    catch (error) {
      message.textContent = error instanceof Error ? error.message : 'Операция не выполнена.'
    } finally {
      busy = false
      opts.busy(false)
      panel.ariaBusy = 'false'
      draft.readOnly = false
      for (const control of controls.querySelectorAll('button')) control.disabled = false
    }
  }

  const originalDraft = draft.value
  const dismiss = async (): Promise<void> => {
    if (busy) return
    if (draft.value !== originalDraft && !await askDecision({
      ownerDocument: document, signal: lifetime.signal, title: 'Закрыть сравнение?',
      detail: 'Правки из поля объединения будут потеряны. Исходный черновик останется в редакторе.',
      danger: true, confirm: 'Закрыть'
    })) return
    close()
  }
  panel.addEventListener('cancel', event => { event.preventDefault(); void dismiss() })
  panel.addEventListener('keydown', event => { if (event.key === 'Escape') event.stopPropagation() })
  button('Закрыть', () => { void dismiss() })

  const read = window.api?.workspace?.readPreview
  if (read) button('Перечитать с диска…', () => void run(async () => {
    if (!await askDecision({
      ownerDocument: document, signal: lifetime.signal, title: 'Перечитать файл с диска?', subject: opts.filePath,
      detail: 'Локальные правки и текст объединения будут потеряны. Файл на диске останется без изменений.',
      danger: true, confirm: 'Перечитать'
    }) || !canAct()) return
    const result = await read(opts.folderPath, opts.filePath)
    if (!canAct()) return
    if (result.data?.kind !== 'text' || result.data.truncated) {
      throw new Error(result.error || 'Не удалось прочитать весь файл. Локальные правки сохранены в редакторе.')
    }
    const value = result.data.text
    close()
    opts.accept(value, value)
  }))

  const createFile = window.api?.workspace?.createFile
  if (createFile && opts.folderPath) button('Сохранить копию правок', () => void run(async () => {
    const relative = opts.filePath.replace(/\\/g, '/')
    const extension = relative.lastIndexOf('.')
    const suffix = '.zipply-copy-' + Date.now()
    const name = extension > relative.lastIndexOf('/') + 1
      ? relative.slice(0, extension) + suffix + relative.slice(extension)
      : relative + suffix
    const result = await createFile(opts.folderPath, name, local)
    if (result.error || !result.data) throw new Error(result.error || 'Не удалось сохранить копию.')
    if (draft.value === originalDraft) close()
    message.textContent = 'Копия сохранена · ' + result.data
    opts.notice(message.textContent)
  }))
  const apply = button('Применить как черновик', () => {
    if (busy || !canAct()) return
    close()
    opts.accept(disk, draft.value)
  })
  apply.className = 'ws-btn ws-btn-primary'
  draft.autofocus = true
  panel.append(controls, message)
  document.body.append(panel)
  panel.showModal()
  return panel
}
