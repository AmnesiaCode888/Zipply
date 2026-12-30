import type { TrainingPreference, TrainingAction } from '../../../../shared/training'
import { askDecision } from '../../decision-dialog'
import type { SystemDataContext } from './system-data'

export function bindTraining({ root, showStatus }: SystemDataContext) {
  const button = root.querySelector<HTMLButtonElement>('#training-enabled')
  const remove = root.querySelector<HTMLButtonElement>('#training-delete')
  const status = root.querySelector<HTMLElement>('#training-state')
  const note = root.querySelector<HTMLElement>('#training-note')
  const api = window.api?.provider?.training
  if (!button || !remove || !status || !note || !api) return () => {}
  let preference: TrainingPreference | null = null
  let busy = false
  const refresh = async (action: TrainingAction = 'read') => {
    if (busy) return
    busy = button.disabled = remove.disabled = true
    const state = await api(action, preference ?? undefined).catch(() => null)
    busy = false
    preference = state
    button.disabled = remove.disabled = !state
    button.setAttribute('aria-checked', String(!!state?.enabled))
    status.textContent = !state ? 'Недоступно' : state.enabled ? 'Вкл' : 'Выкл'
    note.textContent = !state
      ? 'Войдите в Zipply и проверьте подключение, чтобы настроить передачу данных.'
      : state.enabled
        ? 'Спасибо за помощь! Для обучения используем только чаты, начатые после включения.'
        : 'Помогите улучшить Zipply. Разрешите обучать наши модели на новых чатах. Перед отправкой мы скроем найденные личные данные.'
    if (!state && action !== 'read') {
      showStatus('Не удалось изменить настройку. Проверьте подключение и повторите.', 'error')
      await refresh()
    } else if (action === 'delete')
      showStatus('Данные исключены из датасета. Локальные чаты сохранены.', 'success')
  }
  button.addEventListener('click', () => {
    if (preference) void refresh(preference.enabled ? 'disable' : 'enable')
  })
  remove.addEventListener('click', async () => {
    const expected = preference
    if (
      !expected ||
      !(await askDecision({
        title: 'Удалить переданные данные?',
        confirm: 'Удалить',
        danger: true,
        detail:
          'Переписки исчезнут из датасета. Локальная история и уже обученные модели останутся без изменений. Настройка сбора для новых чатов сохранится.',
      }))
    )
      return
    if (preference?.owner === expected.owner && preference.revision === expected.revision)
      await refresh('delete')
  })
  return () => {
    void refresh()
  }
}
