import { getActiveWorkspaceContext, type ActiveWorkspaceContext, type WorkspaceOpenFileRequest } from './services/workspaceContext'

type Options = {
  host: HTMLElement
  current: () => ActiveWorkspaceContext
  select: (folder: string) => void
  open: (target: WorkspaceOpenFileRequest) => void
  report: (error: string) => void
}

/** Native pickers and attachment reads can outlive a folder, tab, or task.
 * Returning to the same folder later does not revive an earlier intent. */
export function fileIntents({ host, current, select, open, report }: Options) {
  let generation = 0
  const working = new Set<string>()
  const invalidate = (): void => {
    generation++
    working.clear()
    host.removeAttribute('aria-busy')
  }
  async function perform(
    key: string, fallback: string,
    run: (valid: () => boolean, folder: string) => Promise<void>
  ): Promise<void> {
    const { sessionId, folderPath = '' } = current()
    const token = generation
    const valid = (): boolean => token === generation && host.isConnected && !host.closest('[hidden], [inert]') &&
      current().folderPath === (folderPath || undefined) && getActiveWorkspaceContext().sessionId === sessionId
    if (!valid() || working.has(key)) return
    working.add(key)
    host.ariaBusy = 'true'
    report('')
    try {
      await run(valid, folderPath)
    } catch (error) {
      if (valid()) report(error instanceof Error && error.message ? error.message : fallback)
    } finally {
      if (token === generation) {
        working.delete(key)
        if (!working.size) host.removeAttribute('aria-busy')
      }
    }
  }

  return {
    invalidate,
    choose: () => perform('picker', 'Не удалось выбрать папку.', async valid => {
      const selected = await window.api?.workspace?.selectFolder?.()
      if (selected && valid()) select(selected)
    }),
    external: () => perform('picker', 'Не удалось открыть файл.', async valid => {
      const res = await window.api?.workspace?.pickAndOpenExternalFile?.()
      if (!valid() || res?.canceled) return
      if (!res?.data) throw new Error(res?.error || 'Файл недоступен.')
      const { name, token } = res.data
      open({ filePath: name, displayName: name, externalToken: token })
    }),
    reveal: (path?: string) => perform('reveal', 'Не удалось открыть папку.', async (_valid, folder) => {
      if (!folder) return
      if (path) {
        const res = await window.api.workspace.revealFile?.(folder, path)
        if (res?.error || res?.data === false) throw new Error(res.error || 'Не удалось показать файл.')
      } else {
        const res = await window.api.workspace.openFolder(folder)
        if (res?.success === false) throw new Error(res.error || 'Не удалось открыть папку.')
      }
    }),
    copy: (path: string) => perform('copy', 'Не удалось скопировать путь.', async () => {
      if (!navigator.clipboard?.writeText) throw new Error('Буфер обмена недоступен.')
      await navigator.clipboard.writeText(path)
    }),
    attach: (path: string) => perform('attach:' + path, 'Не удалось прочитать файл.', async (valid, folder) => {
      if (!folder) return
      const res = await window.api.workspace.readAttachmentBytes?.(folder, path)
      if (!valid()) return
      if (!res?.bytes) throw new Error(res?.error || 'Не удалось прочитать файл.')
      const file = new File([new Uint8Array(res.bytes)], path.split('/').pop() || 'file',
        res.mime ? { type: res.mime } : undefined)
      document.dispatchEvent(new CustomEvent('zipply:composer-add-files', { detail: { files: [file] } }))
    })
  }
}
