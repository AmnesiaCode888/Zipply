/** Remote errors can include the request, provider credentials or a sign-in URL.
 * Show only user-actionable categories, never interpolate an IPC payload. */
export function connectionFeedback(error: unknown, fallback: string): string {
  const message = error instanceof Error ? error.message : typeof error === 'string' ? error : ''
  if (/Не удалось сохранить сессию Zipply|Защищённое хранилище недоступно/i.test(message)) {
    return 'Не удалось сохранить данные входа. Проверьте доступ к системному хранилищу и свободное место на диске.'
  }
  if (/Срок действия кода истёк/i.test(message)) return 'Код больше не действует. Запросите новый код.'
  if (/Вход по коду отклонён в браузере/i.test(message)) return 'Вход отклонён в браузере. Попробуйте снова.'
  if (/HTTP (401|403)\b|unauthori[sz]ed|invalid[_ -]?api[_ -]?key/i.test(message)) {
    return 'Доступ отклонён. Проверьте ключ и разрешения подключения.'
  }
  if (/HTTP 404\b/i.test(message)) return 'Адрес не найден. Проверьте адрес сервера и формат API.'
  if (/HTTP 429\b/i.test(message)) return 'Слишком много запросов. Повторите попытку позже.'
  if (/HTTP 5\d\d\b/i.test(message)) return 'Сервер временно недоступен. Повторите попытку позже.'
  if (/network|ENOTFOUND|fetch failed|ECONN|timeout|timed out|сети|соединение/i.test(message)) {
    return 'Не удалось связаться с сервером. Проверьте подключение и повторите попытку.'
  }
  if (/не вернул доступных моделей/i.test(message)) return 'Сервер не вернул доступных моделей.'
  if (/некорректный ID модели|укажите ID/i.test(message)) return 'Проверьте идентификаторы моделей.'
  if (/некорректн.*(адрес|url)|invalid.*url/i.test(message)) return 'Проверьте адрес сервера.'
  return fallback
}

export function endpointIssue(value: string): string | undefined {
  try {
    const url = new URL(value)
    if (url.username || url.password) return 'Уберите данные входа из адреса. Для ключа есть отдельное поле.'
    if (url.protocol === 'https:' || url.protocol === 'http:') return
  } catch { /* Explain the accepted form without echoing the supplied URL. */ }
  return 'Укажите адрес сервера, начиная с https:// или http://.'
}
