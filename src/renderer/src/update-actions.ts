import type { UpdateState } from '../../shared/updates'
import { prepareToLeave } from './window-lifecycle'

type View = { status: string; version?: string | null; direct: boolean; external: boolean }
let processing = false

/** The banner and settings operate on the very same updater. A prompt may
 * outlive the download it referred to, so verify its identity again. */
export async function runUpdateAction(
  view: () => View, display: (state: UpdateState) => void, failure: (message: string) => void
): Promise<void> {
  const updater = window.api?.updates
  const snapshot = view()
  if (processing || !updater || snapshot.status === 'installing') return
  processing = true
  const selectors = '#settings-update-download, #update-banner-download, #update-dialog-install'
  document.querySelectorAll(selectors).forEach(button => button.setAttribute('aria-busy', 'true'))
  try {
    if (snapshot.status === 'ready') {
      if (!updater.installAndRestart) return failure('Установка недоступна. Проверьте обновления заново.')
      if (!snapshot.external && !await prepareToLeave('restart')) return
      const now = view()
      if (now.version !== snapshot.version || now.external !== snapshot.external || now.status !== 'ready') {
        return failure('Обновление изменилось. Проверьте версию перед установкой.')
      }
      const result = await updater.installAndRestart()
      if (!result?.ok) failure(result?.error || 'Не удалось начать установку. Повторите попытку.')
    } else if (snapshot.status === 'downloading') {
      const result = await updater.pause?.()
      if (result) display(result)
    } else if (['available', 'paused', 'error'].includes(snapshot.status) && snapshot.direct && updater.download) {
      const result = await updater.download()
      if (result) display(result)
    } else {
      await updater.openDownload()
    }
  } catch {
    failure('Не удалось выполнить действие. Проверьте обновления и повторите попытку.')
  } finally {
    processing = false
    document.querySelectorAll(selectors).forEach(button => button.removeAttribute('aria-busy'))
  }
}
