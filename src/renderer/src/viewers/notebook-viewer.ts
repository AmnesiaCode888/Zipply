import { controlIcon } from '../control-icon'
import hljs from 'highlight.js/lib/common'
import { renderMarkdown } from '../markdown'
import { handleMarkdownClick } from '../markdown-actions'
import { ansiToPlainText } from '../terminal-ansi'
import { resolveHljsLanguage } from './code-preview-helpers'

interface NotebookOutput {
  output_type?: string
  name?: string
  text?: string | string[]
  data?: Record<string, string | string[]>
  ename?: string
  evalue?: string
  traceback?: string[]
}

interface NotebookCell {
  cell_type?: string
  source?: string | string[]
  execution_count?: number | null
  outputs?: NotebookOutput[]
}

interface NotebookJson {
  cells?: NotebookCell[]
  metadata?: {
    kernelspec?: {
      display_name?: string
      language?: string
    }
    language_info?: {
      name?: string
    }
  }
}

const IMAGE_MIME_ORDER = ['image/png', 'image/jpeg', 'image/webp', 'image/svg+xml'] as const

function joinLines(value: string | string[] | undefined): string {
  if (typeof value === 'string') return value
  if (Array.isArray(value)) return value.join('')
  return ''
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
}

function base64ToBlobUrl(rawBase64: string, mime: string, objectUrls: string[]): string | null {
  try {
    const cleaned = rawBase64.replace(/\s+/gu, '')
    const binary = atob(cleaned)
    const bytes = new Uint8Array(binary.length)
    for (let i = 0; i < binary.length; i++) {
      bytes[i] = binary.charCodeAt(i)
    }
    const url = URL.createObjectURL(new Blob([bytes.buffer], { type: mime }))
    objectUrls.push(url)
    return url
  } catch {
    return null
  }
}

function resolveNotebookLanguage(parsed: NotebookJson): string {
  const raw =
    parsed.metadata?.kernelspec?.language ||
    parsed.metadata?.language_info?.name ||
    'python'
  const mapped = resolveHljsLanguage(`cell.${raw.toLowerCase()}`)
  if (mapped) return mapped
  return hljs.getLanguage(raw.toLowerCase()) ? raw.toLowerCase() : 'python'
}

function renderCellOutputs(outputs: NotebookOutput[], objectUrls: string[]): HTMLElement | null {
  if (outputs.length === 0) return null
  const container = document.createElement('div')
  container.className = 'ws-nb-outputs'

  for (const out of outputs) {
    const kind = out.output_type
    if (kind === 'stream') {
      const text = ansiToPlainText(joinLines(out.text))
      if (!text) continue
      const pre = document.createElement('pre')
      pre.className = 'ws-nb-out-stream'
      if (out.name === 'stderr') pre.dataset.stream = 'stderr'
      pre.textContent = text
      container.append(pre)
      continue
    }

    if (kind === 'error') {
      const trace = Array.isArray(out.traceback) && out.traceback.length > 0
        ? out.traceback.join('\n')
        : `${out.ename || 'Error'}: ${out.evalue || ''}`
      const pre = document.createElement('pre')
      pre.className = 'ws-nb-out-error'
      pre.textContent = ansiToPlainText(trace)
      container.append(pre)
      continue
    }

    if ((kind === 'display_data' || kind === 'execute_result') && out.data) {
      let renderedImage = false
      for (const mime of IMAGE_MIME_ORDER) {
        const raw = out.data[mime]
        if (raw === undefined) continue
        const content = joinLines(raw)
        if (!content) continue
        let url: string | null = null
        if (mime === 'image/svg+xml' && content.trimStart().startsWith('<')) {
          url = URL.createObjectURL(new Blob([content], { type: mime }))
          objectUrls.push(url)
        } else {
          url = base64ToBlobUrl(content, mime, objectUrls)
        }
        if (url) {
          const img = document.createElement('img')
          img.className = 'ws-nb-out-img'
          img.src = url
          img.alt = 'Вывод ячейки'
          img.loading = 'lazy'
          img.decoding = 'async'
          container.append(img)
          renderedImage = true
          break
        }
      }

      if (!renderedImage && out.data['text/plain'] !== undefined) {
        const text = ansiToPlainText(joinLines(out.data['text/plain']))
        if (text) {
          const pre = document.createElement('pre')
          pre.className = 'ws-nb-out-text'
          pre.textContent = text
          container.append(pre)
        }
      }
    }
  }

  return container.childElementCount > 0 ? container : null
}

/**
 * Renders Jupyter `.ipynb` notebooks with Markdown (KaTeX), syntax-highlighted code cells, and cell outputs.
 */
function toNotebookLines(text: string): string[] {
  if (!text) return []
  const lines = text.split('\n')
  return lines.map((line, idx) => (idx < lines.length - 1 ? `${line}\n` : line))
}

export function renderWorkspaceNotebookViewer(
  body: HTMLElement,
  opts: {
    text: string
    objectUrls: string[]
    onSaveText?: (nextText: string) => Promise<void>
    onDirtyChange?: (dirty: boolean) => void
  }
): void {
  const { text, objectUrls, onSaveText } = opts
  const root = document.createElement('div')
  root.className = 'ws-nb-viewer'

  let parsed: NotebookJson | null = null
  let parseError = ''
  try {
    const candidate = JSON.parse(text) as NotebookJson
    if (!candidate || !Array.isArray(candidate.cells)) {
      parseError = 'Отсутствует массив cells'
    } else {
      parsed = candidate
    }
  } catch (err) {
    parseError = err instanceof Error ? err.message : 'Некорректный JSON'
  }

  if (!parsed) {
    const notice = document.createElement('div')
    notice.className = 'ws-viewer-notice'
    notice.textContent = `Не удалось разобрать .ipynb: ${parseError}`
    const rawPre = document.createElement('pre')
    rawPre.className = 'ws-nb-raw zipply-scroll'
    rawPre.textContent = text
    root.append(notice, rawPre)
    body.replaceChildren(root)
    return
  }

  const language = resolveNotebookLanguage(parsed)
  const cells = parsed.cells ?? []
  const isEditable = Boolean(onSaveText)
  let dirty = false
  let revision = 0
  let saving = false

  const bar = document.createElement('div')
  bar.className = 'ws-nb-bar'

  const segmented = document.createElement('div')
  segmented.className = 'ws-segmented'
  segmented.role = 'group'
  segmented.ariaLabel = 'Режим просмотра блокнота'

  const nbBtn = document.createElement('button')
  nbBtn.type = 'button'
  nbBtn.className = 'ws-segmented-btn'
  nbBtn.textContent = 'Блокнот'
  nbBtn.ariaPressed = 'true'

  const rawBtn = document.createElement('button')
  rawBtn.type = 'button'
  rawBtn.className = 'ws-segmented-btn'
  rawBtn.textContent = 'Raw'
  rawBtn.ariaPressed = 'false'

  segmented.append(nbBtn, rawBtn)

  const kernelLabel = parsed.metadata?.kernelspec?.display_name || language
  const meta = document.createElement('span')
  meta.className = 'ws-nb-meta'
  const updateMeta = (): void => {
    meta.textContent = `${kernelLabel} · ${cells.length} ячеек`
  }
  updateMeta()

  bar.append(segmented, meta)

  const addCellBtn = document.createElement('button')
  const saveBtn = document.createElement('button')
  const syncEditControls = (): void => {
    if (!isEditable) return
    opts.onDirtyChange?.(dirty)
    saveBtn.disabled = !dirty || saving
    saveBtn.textContent = saving ? 'Сохранение…' : 'Сохранить'
  }

  const performSave = async (): Promise<void> => {
    if (!isEditable || !onSaveText || !dirty || saving || !parsed) return
    saving = true
    syncEditControls()
    try {
      const submitted = revision
      const serialized = JSON.stringify(parsed, null, 1) + '\n'
      await onSaveText(serialized)
      rawView.textContent = serialized
      dirty = revision !== submitted
    } catch {
      // The parent viewer reports failed writes and keeps the editor open.
      dirty = true
    } finally {
      saving = false
      syncEditControls()
    }
  }

  if (isEditable) {
    addCellBtn.type = 'button'
    addCellBtn.className = 'ws-btn ws-btn-ghost'
    addCellBtn.append(controlIcon('add'), 'Ячейка')
    addCellBtn.ariaLabel = 'Добавить ячейку'
    saveBtn.type = 'button'
    saveBtn.className = 'ws-btn ws-btn-primary'
    saveBtn.textContent = 'Сохранить'
    saveBtn.title = 'Сохранить блокнот (Ctrl+S)'
    saveBtn.disabled = true
    bar.append(addCellBtn, saveBtn)
  }

  root.append(bar)

  const cellsScroll = document.createElement('div')
  cellsScroll.className = 'ws-nb-cells zipply-scroll'
  cellsScroll.addEventListener('click', handleMarkdownClick)

  const appendCellCard = (cell: NotebookCell): void => {
    const cellType = cell.cell_type || 'code'
    const getSource = (): string => joinLines(cell.source)

    if (cellType === 'markdown') {
      const card = document.createElement('section')
      card.className = 'ws-nb-cell ws-nb-cell-md'
      const mdWrap = document.createElement('div')
      mdWrap.className = 'ws-nb-md ws-markdown-preview'
      mdWrap.append(renderMarkdown(getSource()))
      card.append(mdWrap)

      if (isEditable) {
        const editRow = document.createElement('div')
        editRow.className = 'ws-nb-cell-actions'
        const editBtn = document.createElement('button')
        editBtn.type = 'button'
        editBtn.className = 'ws-btn ws-btn-ghost ws-nb-copy-btn'
        editBtn.textContent = 'Изменить'
        editBtn.addEventListener('click', () => {
          const ta = document.createElement('textarea')
          ta.className = 'ws-nb-cell-editor zipply-scroll'
          ta.value = getSource()
          const applyBtn = document.createElement('button')
          applyBtn.type = 'button'
          applyBtn.className = 'ws-btn ws-btn-primary'
          applyBtn.textContent = 'Готово'
          const cancelBtn = document.createElement('button')
          cancelBtn.type = 'button'
          cancelBtn.className = 'ws-btn ws-btn-ghost'
          cancelBtn.textContent = 'Отмена'
          const controls = document.createElement('div')
          controls.className = 'ws-nb-cell-actions'
          controls.append(applyBtn, cancelBtn)
          card.replaceChildren(ta, controls)
          ta.focus()
          applyBtn.addEventListener('click', () => {
            cell.source = toNotebookLines(ta.value)
            revision++
            dirty = true
            syncEditControls()
            mdWrap.replaceChildren(renderMarkdown(getSource()))
            card.replaceChildren(mdWrap, editRow)
          })
          cancelBtn.addEventListener('click', () => {
            card.replaceChildren(mdWrap, editRow)
          })
        })
        editRow.append(editBtn)
        card.append(editRow)
      }

      cellsScroll.append(card)
      return
    }

    if (cellType === 'code') {
      const card = document.createElement('section')
      card.className = 'ws-nb-cell ws-nb-cell-code'

      const head = document.createElement('div')
      head.className = 'ws-nb-code-head'

      const execBadge = document.createElement('span')
      execBadge.className = 'ws-nb-exec'
      const count = cell.execution_count
      execBadge.textContent = `[In ${typeof count === 'number' ? count : ' '}]`

      const langBadge = document.createElement('span')
      langBadge.className = 'ws-nb-lang'
      langBadge.textContent = language

      const copyBtn = document.createElement('button')
      copyBtn.type = 'button'
      copyBtn.className = 'ws-btn ws-btn-ghost ws-nb-copy-btn'
      copyBtn.textContent = 'Копировать'
      let copyTimer: number | null = null
      copyBtn.addEventListener('click', () => {
        void navigator.clipboard
          .writeText(getSource())
          .then(() => { copyBtn.textContent = 'Скопировано' })
          .catch(() => { copyBtn.textContent = 'Ошибка' })
          .finally(() => {
            if (copyTimer !== null) window.clearTimeout(copyTimer)
            copyTimer = window.setTimeout(() => {
              copyBtn.textContent = 'Копировать'
              copyTimer = null
            }, 1800)
          })
      })

      head.append(execBadge, langBadge, copyBtn)

      const pre = document.createElement('pre')
      pre.className = 'ws-nb-code zipply-scroll'
      const codeEl = document.createElement('code')
      codeEl.className = `hljs language-${language}`
      const renderCodeHtml = (): void => {
        const src = getSource()
        try {
          codeEl.innerHTML = hljs.highlight(src, { language, ignoreIllegals: true }).value
        } catch {
          codeEl.innerHTML = escapeHtml(src)
        }
      }
      renderCodeHtml()
      pre.append(codeEl)

      const outputsEl = Array.isArray(cell.outputs) && cell.outputs.length > 0
        ? renderCellOutputs(cell.outputs, objectUrls)
        : null

      if (isEditable) {
        const editCellBtn = document.createElement('button')
        editCellBtn.type = 'button'
        editCellBtn.className = 'ws-btn ws-btn-ghost ws-nb-copy-btn'
        editCellBtn.textContent = 'Изменить'
        editCellBtn.addEventListener('click', () => {
          const ta = document.createElement('textarea')
          ta.className = 'ws-nb-cell-editor zipply-scroll'
          ta.value = getSource()
          const applyBtn = document.createElement('button')
          applyBtn.type = 'button'
          applyBtn.className = 'ws-btn ws-btn-primary'
          applyBtn.textContent = 'Готово'
          const cancelBtn = document.createElement('button')
          cancelBtn.type = 'button'
          cancelBtn.className = 'ws-btn ws-btn-ghost'
          cancelBtn.textContent = 'Отмена'
          const controls = document.createElement('div')
          controls.className = 'ws-nb-cell-actions'
          controls.append(applyBtn, cancelBtn)
          const children: HTMLElement[] = [head, ta, controls]
          if (outputsEl) children.push(outputsEl)
          card.replaceChildren(...children)
          ta.focus()
          applyBtn.addEventListener('click', () => {
            cell.source = toNotebookLines(ta.value)
            revision++
            dirty = true
            syncEditControls()
            renderCodeHtml()
            const restored: HTMLElement[] = [head, pre]
            if (outputsEl) restored.push(outputsEl)
            card.replaceChildren(...restored)
          })
          cancelBtn.addEventListener('click', () => {
            const restored: HTMLElement[] = [head, pre]
            if (outputsEl) restored.push(outputsEl)
            card.replaceChildren(...restored)
          })
        })
        head.append(editCellBtn)
      }

      card.append(head, pre)
      if (outputsEl) card.append(outputsEl)
      cellsScroll.append(card)
      return
    }

    const rawCard = document.createElement('section')
    rawCard.className = 'ws-nb-cell ws-nb-cell-raw'
    const rawCellPre = document.createElement('pre')
    rawCellPre.className = 'ws-nb-raw-cell'
    rawCellPre.textContent = getSource()
    rawCard.append(rawCellPre)
    cellsScroll.append(rawCard)
  }

  if (cells.length === 0) {
    const empty = document.createElement('div')
    empty.className = 'ws-viewer-empty'
    empty.textContent = 'Блокнот не содержит ячеек'
    cellsScroll.append(empty)
  }

  for (const cell of cells) {
    appendCellCard(cell)
  }

  if (isEditable) {
    addCellBtn.addEventListener('click', () => {
      const emptyPlaceholder = cellsScroll.querySelector('.ws-viewer-empty')
      emptyPlaceholder?.remove()
      const newCell: NotebookCell = { cell_type: 'code', execution_count: null, source: [''] }
      cells.push(newCell)
      revision++
      updateMeta()
      dirty = true
      syncEditControls()
      appendCellCard(newCell)
      cellsScroll.scrollTop = cellsScroll.scrollHeight
    })
    saveBtn.addEventListener('click', () => { void performSave() })
    root.addEventListener('keydown', event => {
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 's') {
        event.preventDefault()
        void performSave()
      }
    })
  }

  const rawView = document.createElement('pre')
  rawView.className = 'ws-nb-raw zipply-scroll'
  rawView.textContent = text
  rawView.hidden = true

  const setMode = (mode: 'nb' | 'raw'): void => {
    const isNb = mode === 'nb'
    nbBtn.ariaPressed = String(isNb)
    rawBtn.ariaPressed = String(!isNb)
    cellsScroll.hidden = !isNb
    rawView.hidden = isNb
  }

  nbBtn.addEventListener('click', () => setMode('nb'))
  rawBtn.addEventListener('click', () => setMode('raw'))

  root.append(cellsScroll, rawView)
  body.replaceChildren(root)
}
