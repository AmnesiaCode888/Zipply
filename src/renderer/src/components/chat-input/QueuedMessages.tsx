import React from 'react'
import { ArrowUp, Clock3, X } from '../../icons'
import type { QueuedMessage } from '../../types/chat'

interface QueuedMessagesProps {
  items: readonly QueuedMessage[]
  isStreaming?: boolean
  onSendNow: (id: string) => void
  onRemove: (id: string) => void
}

function summarizeQueuedItem(item: QueuedMessage): string {
  if (item.content.trim()) return item.content.trim()
  if (item.attachments?.length && item.extensionRefs?.length) {
    return `Вложений: ${item.attachments.length}, расширений: ${item.extensionRefs.length}`
  }
  if (item.attachments?.length) {
    return item.attachments.length === 1 ? item.attachments[0].name : `Вложений: ${item.attachments.length}`
  }
  if (item.extensionRefs?.length) {
    return item.extensionRefs.map(ref => ref.label).join(', ')
  }
  return 'Сообщение'
}

export const QueuedMessages: React.FC<QueuedMessagesProps> = ({
  items,
  isStreaming,
  onSendNow,
  onRemove
}) => {
  if (!items.length) return null

  return (
    <section
      data-queued-messages
      aria-label="Очередь сообщений"
      className="w-full rounded-[20px] bg-surface-secondary border-[0.5px] border-hairline px-3 py-2.5 shadow-none select-none"
    >
      <div className="mb-2 flex items-center justify-between gap-2 px-1">
        <div className="flex items-center gap-1.5 text-[13px] font-medium text-secondary">
          <Clock3 size={14} strokeWidth={1.8} className="shrink-0" aria-hidden="true" />
          <span>В очереди · {items.length}</span>
        </div>
        <span className="text-[12.5px] text-muted">
          {items.length > 1 ? 'Отправятся по очереди' : isStreaming ? 'Отправится после ответа' : 'Готово к отправке'}
        </span>
      </div>

      <div className="max-h-[168px] overflow-y-auto code-scrollbar flex flex-col gap-1.5">
        {items.map((item) => {
          const summary = summarizeQueuedItem(item)
          const sending = item.status === 'sending'
          const chips: string[] = []
          if (item.planMode) chips.push('План')
          if (item.attachments?.length) chips.push(`Файлов: ${item.attachments.length}`)
          if (item.extensionRefs?.length) chips.push(`Расширений: ${item.extensionRefs.length}`)

          return (
            <div
              key={item.id}
              data-queued-message-id={item.id}
              className="flex items-center gap-2.5 rounded-[14px] bg-surface px-3 py-2 border-none shadow-none"
            >
              <div className="min-w-0 flex-1">
                {chips.length > 0 && (
                  <div className="mb-1 flex flex-wrap gap-1">
                    {chips.map((chip) => (
                      <span
                        key={chip}
                        className="inline-flex items-center rounded-full bg-control px-2 py-0.5 text-[11.5px] leading-[16px] text-secondary"
                      >
                        {chip}
                      </span>
                    ))}
                  </div>
                )}
                <p
                  title={summary}
                  className="m-0 text-[14.5px] leading-[21px] text-primary line-clamp-2 break-words select-text"
                >
                  {summary}
                </p>
              </div>

              <div className="flex shrink-0 items-center gap-1.5">
                {sending ? (
                  <span
                    role="status"
                    className="inline-flex h-7 items-center rounded-full bg-control px-3 text-[13px] font-medium text-secondary"
                  >
                    Передаётся…
                  </span>
                ) : (
                  <button
                    type="button"
                    onClick={() => onSendNow(item.id)}
                    className="inline-flex h-7 items-center gap-1.5 rounded-full bg-control px-3 text-[13px] font-medium text-primary hover:bg-control-hover active:scale-95 transition-colors border-none shadow-none cursor-pointer"
                  >
                    <ArrowUp size={13} strokeWidth={2.2} aria-hidden="true" />
                    <span>{isStreaming ? 'Отправить сейчас' : 'Отправить'}</span>
                  </button>
                )}
                <button
                  type="button"
                  disabled={sending}
                  onClick={() => onRemove(item.id)}
                  aria-label="Убрать из очереди"
                  title="Убрать из очереди"
                  className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full text-secondary hover:bg-hover-strong hover:text-primary disabled:opacity-40 disabled:cursor-default active:scale-95 transition-colors border-none shadow-none cursor-pointer"
                >
                  <X size={14} strokeWidth={2} aria-hidden="true" />
                </button>
              </div>
            </div>
          )
        })}
      </div>
    </section>
  )
}
