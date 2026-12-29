import type { PreviewRenderOptions } from './preview-router'

type Access = Pick<PreviewRenderOptions, 'querySqlite' | 'querySpreadsheet' | 'readArchiveEntry' |
  'readTextChunk' | 'onOpenExternal' | 'onReveal'>

/** Do not reinterpret a file picker capability as a project path. Preview and
 * expanded view share these same commands, including unavailable capabilities. */
export function documentAccess(
  folder: string, path: string, token: string | undefined, report: (error: string) => void
): Access {
  const api = window.api?.workspace
  const access: Access = {}
  if (!api) return access
  const guard = (work: () => Promise<{ error?: string; opened?: boolean; data?: unknown }>) => {
    let running = false
    return async (): Promise<void> => {
      if (running) return
      running = true
      try {
        const result = await work()
        if (result?.error || result?.data === false || result?.opened === false) {
          report(result.error || 'Системе не удалось открыть файл.')
        }
      } catch (error) {
        report(error instanceof Error ? error.message : 'Не удалось открыть файл.')
      } finally { running = false }
    }
  }
  if (token) {
    if (api.queryExternalSqlite) access.querySqlite = query => api.queryExternalSqlite!(token, query)
    if (api.queryExternalSpreadsheet) access.querySpreadsheet = query => api.queryExternalSpreadsheet!(token, query)
    if (api.readExternalArchiveEntry) access.readArchiveEntry = entry => api.readExternalArchiveEntry!(token, entry)
    if (api.readExternalTextChunk) access.readTextChunk = query => api.readExternalTextChunk!(token, query)
    if (api.openExternalToken) access.onOpenExternal = guard(() => api.openExternalToken!(token))
    if (api.revealExternalToken) access.onReveal = guard(() => api.revealExternalToken!(token))
  } else if (folder) {
    if (api.querySqlite) access.querySqlite = query => api.querySqlite!(folder, path, query)
    if (api.querySpreadsheet) access.querySpreadsheet = query => api.querySpreadsheet!(folder, path, query)
    if (api.readArchiveEntry) access.readArchiveEntry = entry => api.readArchiveEntry!(folder, path, entry)
    if (api.readTextChunk) access.readTextChunk = query => api.readTextChunk!(folder, path, query)
    if (api.openAttachment) access.onOpenExternal = guard(() => api.openAttachment!(folder, path, 'open'))
    if (api.revealFile) access.onReveal = guard(() => api.revealFile!(folder, path))
  }
  return access
}
