import type { Resource } from './workspace-resources'
import { tabLabel } from './workspace-groups'

type DetachedView = {
  resource: Resource
  child?: Window
  anchor?: HTMLElement
  stop?: () => void
}

function place(element: HTMLElement, target: HTMLElement): void {
  const focused = element.ownerDocument.activeElement as HTMLElement | null
  const editing = element.contains(focused) ? focused : element.querySelector<HTMLElement>('.ws-editor, .xterm-helper-textarea')
  const scrolled = [...element.querySelectorAll<HTMLElement>('.zipply-scroll, .ws-viewer-body, .xterm-viewport, textarea, [data-scroll]')]
    .filter(el => el.scrollTop || el.scrollLeft)
    .map(el => ({ el, top: el.scrollTop, left: el.scrollLeft }))
  target.append(element)
  if (editing && !editing.closest('[hidden], [inert]')) editing.focus({ preventScroll: true })
  for (const { el, top, left } of scrolled) { el.scrollTop = top; el.scrollLeft = left }
}

function button(label: string, press: () => void): HTMLButtonElement {
  const action = document.createElement('button')
  action.type = 'button'
  action.textContent = label
  action.addEventListener('click', press)
  return action
}

/** Use the live renderer and original editors. Do not mount another application,
 * terminal or agent in the receiving window. A failed transfer leaves the
 * source document available, even when the recipient closes during startup. */
export function bindDocumentWindows() {
  const entries = new Map<string, DetachedView>()
  const supported = Boolean(window.api?.requestDocumentView && window.api?.showDocumentView)

  function recall(id: string): void {
    const entry = entries.get(id)
    if (!entry) return
    entries.delete(id)
    const { anchor, resource, child } = entry
    entry.stop?.()
    const host = anchor?.parentElement
    if (host) {
      resource.container.hidden = Boolean(anchor?.hidden)
      place(resource.container, host)
    }
    anchor?.remove()
    if (child && !child.closed) child.close()
  }

  async function detach(resource: Resource): Promise<void> {
    const { tab, container } = resource
    const id = tab.id
    if (!supported || entries.has(id) || !container.isConnected) return
    const state: DetachedView = { resource }
    entries.set(id, state)
    const available = (): boolean => entries.get(id) === state && container.isConnected && !container.hidden &&
      !container.closest('[inert], [hidden]') && !state.child?.closed
    // Each phase has a deadline. An interrupted handoff must also settle if
    // a sheet never loads or the window disappears before the IPC reply.
    const lifecycle = new AbortController()
    state.stop = () => lifecycle.abort()
    async function untilReady<T>(work: Promise<T>): Promise<T> {
      const { signal } = lifecycle
      if (signal.aborted) throw new Error()
      let timeout = 0
      let cancel!: () => void
      const interrupted = new Promise<never>((_, fail) => {
        cancel = () => fail(new Error())
        signal.addEventListener('abort', cancel, { once: true })
        timeout = window.setTimeout(cancel, 5500)
      })
      try { return await Promise.race([work, interrupted]) }
      finally {
        window.clearTimeout(timeout)
        signal.removeEventListener('abort', cancel)
      }
    }
    try {
      const ticket = await untilReady(window.api!.requestDocumentView!())
      if (!ticket || !/^zipply-view-[a-f\d-]{36}$/i.test(ticket) || !available()) throw new Error()
      const child = window.open('about:blank', ticket)
      if (!child || child.closed) throw new Error()
      state.child = child
      const doc = child.document
      const title = tabLabel(tab)
      const mirror = (): void => {
        if (child.closed) return
        const src = document.documentElement
        for (const attr of Array.from(src.attributes)) {
          if (attr.name.startsWith('data-') || ['style', 'lang', 'class'].includes(attr.name)) {
            doc.documentElement.setAttribute(attr.name, attr.value)
          }
        }
        for (const attr of Array.from(doc.documentElement.attributes)) {
          if (attr.name.startsWith('data-') && !src.hasAttribute(attr.name)) doc.documentElement.removeAttribute(attr.name)
        }
        doc.body.className = 'document-window'
      }
      mirror()
      doc.title = title + ' — Zipply'
      const header = doc.createElement('header')
      const caption = doc.createElement('strong')
      caption.textContent = title
      const surface = doc.createElement('main')
      header.append(caption, button('Вернуть в окно', () => recall(id)))
      doc.body.replaceChildren(header, surface)
      const onClose = (): void => recall(id)
      child.addEventListener('pagehide', onClose, { once: true })
      const observer = new MutationObserver(mirror)
      observer.observe(document.documentElement, { attributes: true })
      const interval = window.setInterval(() => { if (child.closed) onClose() }, 500)
      state.stop = () => {
        lifecycle.abort()
        observer.disconnect()
        window.clearInterval(interval)
        if (!child.closed) child.removeEventListener('pagehide', onClose)
      }
      const styles = [...document.querySelectorAll<HTMLStyleElement | HTMLLinkElement>('style, link[rel="stylesheet"]')]
      const ready = styles.map(original => new Promise<void>((ok, fail) => {
        const node = original.cloneNode(true) as HTMLStyleElement | HTMLLinkElement
        if (original instanceof HTMLLinkElement) {
          node.setAttribute('href', original.href)
          node.addEventListener('load', () => ok(), { once: true })
          node.addEventListener('error', () => fail(new Error()), { once: true })
        } else ok()
        doc.head.append(node)
      }))
      await untilReady(Promise.all(ready))
      if (!available() || !surface.isConnected || !await untilReady(window.api!.showDocumentView!(ticket)) ||
          !available() || !surface.isConnected) throw new Error()
      const anchor = document.createElement('section')
      anchor.className = 'work-window-return'
      anchor.role = 'tabpanel'
      anchor.setAttribute('aria-labelledby', 'work-tab-' + id)
      const notice = document.createElement('p')
      notice.textContent = '«' + title + '» в отдельном окне'
      anchor.append(notice, button('Показать', () => child.focus()), button('Вернуть', onClose))
      container.before(anchor)
      state.anchor = anchor
      place(container, surface)
      anchor.id = 'work-view-' + id
      container.ariaLabel = title
      child.focus()
    } catch {
      if (entries.get(id) !== state) return
      recall(id)
      if (!container.isConnected) return
      const status = document.createElement('p')
      status.role = 'status'
      status.className = 'work-detach-error'
      status.textContent = 'Не удалось открыть отдельное окно. Вкладка осталась здесь.'
      container.prepend(status)
      window.setTimeout(() => status.remove(), 4800)
    }
  }

  function recallAll(): void {
    for (const id of [...entries.keys()]) recall(id)
  }
  window.addEventListener('pagehide', recallAll)
  return { entries, supported, detach, recall, recallAll }
}
