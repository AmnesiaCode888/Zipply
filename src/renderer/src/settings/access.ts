import type { AccessMode } from '../services/settingsService'
import { askDecision } from '../decision-dialog'

const rank: Record<AccessMode, number> = { 'read-only': 0, confirm: 1, automatic: 2, unrestricted: 3 }

export function expandsAccess(from: AccessMode, to: AccessMode): boolean {
  return rank[to] > rank[from]
}

export function confirmAccess(mode: AccessMode): Promise<boolean> {
  const full = mode === 'unrestricted'
  const note = full ? 'Zipply сможет менять файлы и выполнять команды без запроса.' :
    mode === 'automatic' ? 'Zipply сможет менять файлы в проекте без запроса. Для опасных команд понадобится разрешение.' :
      'Zipply сможет запрашивать разрешение на правки и запуск команд.'
  return askDecision({
    title: full ? 'Отключить подтверждения?' : 'Расширить доступ?',
    detail: note + ' Режим изменится во всех чатах этого окна, включая текущие задачи. Правила расписания сохранятся.',
    confirm: full ? 'Отключить' : 'Изменить доступ'
  })
}
