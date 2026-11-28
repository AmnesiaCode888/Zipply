import React from 'react'
import { CodeBlock } from './CodeBlock'
import type { AgentEvent } from '../../../../shared/agentEvents'

interface CommandApprovalProps {
  approval: Extract<AgentEvent, { type: 'approval_request' }> & { requestId: string }
  onApproval?: (approved: boolean, trustTool?: boolean) => void
}

interface ApprovalFrameProps {
  titleId: string
  onCancel?: () => void
  header: React.ReactNode
  body: React.ReactNode
  footer: React.ReactNode
}

const ApprovalFrame: React.FC<ApprovalFrameProps> = ({ titleId, onCancel, header, body, footer }) => (
  <div className="flex w-full min-h-0 justify-center px-4 pb-3" role="dialog" aria-live="polite" aria-labelledby={titleId} onKeyDown={(event) => { if (event.key === 'Escape') { event.stopPropagation(); onCancel?.() } }}>
    <div className="approval-dialog flex w-full min-h-0 max-w-[760px] max-h-[min(55vh,560px)] flex-col overflow-hidden rounded-[24px] bg-surface p-5 border-none shadow-none">
      <div className="shrink-0">{header}</div>
      {body}
      <div className="mt-5 flex shrink-0 flex-wrap justify-end gap-2">{footer}</div>
    </div>
  </div>
)

export const CommandApproval: React.FC<CommandApprovalProps> = ({ approval, onApproval }) => {
  if (approval.kind === 'mcp_connection') {
    return (
      <ApprovalFrame
        titleId="mcp-connection-title"
        onCancel={() => onApproval?.(false)}
        header={<>
          <h2 id="mcp-connection-title" className="text-[19px] font-semibold text-primary">{approval.command}</h2>
          <p className="mt-2 text-[15px] leading-[22px] text-secondary">Zipply сохранит сервер в расширениях и откроет его инструменты для этого чата.</p>
        </>}
        body={
          <div className="approval-body mt-3 flex min-h-0 flex-col overflow-hidden rounded-[14px] bg-surface-secondary p-1.5 select-text">
            <p className="min-h-0 overflow-auto code-scrollbar break-all px-2.5 py-1.5 text-[14.5px] font-mono leading-[24px] text-primary m-0">{approval.details}</p>
          </div>
        }
        footer={<>
          <button type="button" onClick={() => onApproval?.(false)} className="rounded-full border-none bg-control px-5 py-2 text-[15px] text-secondary shadow-none cursor-pointer hover:bg-control-hover active:scale-95">Отмена</button>
          <button type="button" onClick={() => onApproval?.(true)} className="rounded-full border-none bg-accent px-5 py-2 text-[15px] font-medium text-on-accent shadow-none cursor-pointer hover:bg-accent-hover active:scale-95">Подключить</button>
        </>}
      />
    )
  }

  let fileDetails: { content?: unknown; target?: unknown; replacement?: unknown; edits?: unknown } | null = null
  if (approval.kind === 'file' && approval.details) {
    try {
      const parsed = JSON.parse(approval.details)
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) fileDetails = parsed
    } catch { /* Show the original details when they cannot be parsed. */ }
  }
  const isWrite = typeof fileDetails?.content === 'string'
  const isEdit = typeof fileDetails?.target === 'string' && typeof fileDetails?.replacement === 'string'
  const edits = Array.isArray(fileDetails?.edits) ? fileDetails.edits.filter((edit): edit is { target: string; replacement: string } => !!edit && typeof edit.target === 'string' && typeof edit.replacement === 'string') : []
  const language = approval.target?.split(/[\\/]/).pop()?.split('.').pop() || ''
  const codeSection = (label: string, code: string): React.ReactNode => (
    <section className="min-w-0">
      <h3 className="px-1 text-[14px] font-medium text-secondary">{label}</h3>
      {code.length ? <CodeBlock language={language} code={code} /> : <div className="mt-2 rounded-[16px] bg-surface-secondary px-4 py-3 text-[14px] text-secondary">Пустое содержимое</div>}
    </section>
  )
  return (
    <ApprovalFrame
      titleId="command-approval-title"
      onCancel={() => onApproval?.(false)}
      header={<>
        <h2 id="command-approval-title" className="text-[19px] font-semibold text-primary">{approval.kind === 'mcp' ? 'Вызов инструмента MCP' : approval.kind === 'file' ? 'Доступ к файлу или папке' : approval.kind === 'network' ? 'Сетевая проверка' : 'Выполнение команды'}</h2>
        <p className="mt-2 text-[15px] leading-[22px] text-secondary">{approval.kind === 'mcp' ? `Параметры будут переданы серверу «${approval.serverId || approval.target || 'MCP'}». Содержимое инструмента может изменять внешние данные.` : approval.kind === 'file' ? 'Проверьте путь и действие перед продолжением.' : approval.kind === 'network' ? approval.details : 'Проверьте команду перед выполнением. Терминал работает на вашем компьютере и не ограничен проверками файлов проекта.'}</p>
        {approval.cwd && <p className="mt-3 text-[14px] text-secondary break-all">Рабочая папка: {approval.cwd}</p>}
        {approval.target && (approval.kind === 'file' || approval.kind === 'mcp') && <p className="mt-3 text-[14px] text-secondary break-all">{approval.kind === 'mcp' ? 'Сервер' : 'Файл'}: {approval.target}</p>}
        {isWrite && <p className="mt-2 text-[14px] leading-[21px] text-secondary">Файл будет записан целиком; существующее содержимое будет заменено.</p>}
      </>}
      body={
        approval.kind === 'file' && (isWrite || isEdit || edits.length > 0) ? (
          <div className="approval-body mt-4 flex min-h-0 flex-col overflow-hidden rounded-[16px] bg-surface-secondary p-1.5 select-text">
            <div className="min-h-0 overflow-auto code-scrollbar p-1.5 space-y-4">
              {isWrite && codeSection('Новое содержимое', fileDetails!.content as string)}
              {isEdit && codeSection('Было · фрагмент для поиска', fileDetails!.target as string)}
              {isEdit && codeSection('Станет · замена', fileDetails!.replacement as string)}
              {edits.map((edit, index) => <React.Fragment key={index}>{codeSection(`Было · правка ${index + 1}`, edit.target)}{codeSection(`Станет · правка ${index + 1}`, edit.replacement)}</React.Fragment>)}
            </div>
          </div>
        ) : (
          <div className="approval-body mt-4 flex min-h-0 flex-col overflow-hidden rounded-[14px] bg-surface-secondary p-1.5 select-text">
            <pre className="min-h-0 overflow-auto code-scrollbar whitespace-pre-wrap break-words px-2.5 py-2.5 text-[14.5px] leading-[24px] font-mono text-primary m-0">{approval.kind === 'file' || approval.kind === 'mcp' ? approval.details : approval.command}</pre>
          </div>
        )
      }
      footer={<>
        <button type="button" onClick={() => onApproval?.(false)} className="rounded-full bg-control px-5 py-2 text-[15px] text-secondary border-none shadow-none cursor-pointer hover:bg-control-hover active:scale-95">Отмена</button>
        {approval.kind === 'mcp' && approval.toolId && <button type="button" onClick={() => onApproval?.(true, true)} className="rounded-full bg-control px-5 py-2 text-[15px] font-medium text-primary border-none shadow-none cursor-pointer hover:bg-control-hover active:scale-95">Разрешить и запомнить для инструмента</button>}
        <button type="button" onClick={() => onApproval?.(true)} className="rounded-full bg-accent px-5 py-2 text-[15px] font-medium text-on-accent border-none shadow-none cursor-pointer hover:bg-accent-hover active:scale-95">{approval.kind === 'mcp' ? 'Разрешить один раз' : 'Разрешить'}</button>
      </>}
    />
  )
}
