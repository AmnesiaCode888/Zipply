import React, { useEffect, useState } from 'react'
import { Bot } from '../../../icons'
import { Field, SettingsHeader, fieldClass } from './SettingsUI'
import { DEFAULT_AGENT_INSTRUCTION } from '../../../services/settingsService'
import {
  terminalShells,
  type TerminalShellDiscovery,
  type TerminalShellId,
  type TerminalShellPreference
} from '../../../../../shared/terminal'

interface AgentTabProps {
  instruction: string
  onChange: (value: string) => void
  terminalShell: TerminalShellPreference
  onShellChange: (value: TerminalShellPreference) => void
  memoryFilePath?: string
  shellDiscovery?: TerminalShellDiscovery
}

export function AgentTab({
  instruction,
  onChange,
  terminalShell,
  onShellChange,
  memoryFilePath,
  shellDiscovery
}: AgentTabProps): React.ReactElement {
  const platform = typeof window !== 'undefined' ? window.api?.platform : undefined
  const [discovered, setDiscovered] = useState<TerminalShellDiscovery | undefined>(shellDiscovery)

  useEffect(() => {
    if (shellDiscovery) {
      setDiscovered(shellDiscovery)
      return
    }
    const discover = typeof window !== 'undefined' ? window.api?.terminal?.discoverShells : undefined
    if (!discover) return
    let active = true
    void discover()
      .then((result) => {
        if (active && result && Array.isArray(result.shells)) setDiscovered(result)
      })
      .catch(() => {})
    return () => {
      active = false
    }
  }, [shellDiscovery])

  const fallbackIds: TerminalShellId[] = platform === 'win32'
    ? ['pwsh', 'powershell', 'cmd', 'git-bash']
    : ['bash', 'zsh', 'sh', 'fish', 'pwsh']

  const optionItems = discovered
    ? discovered.shells.map(item => ({
        id: item.id,
        label: item.available ? item.name : `${item.name} (не найдена)`,
        path: item.path,
        available: item.available
      }))
    : fallbackIds.map(id => ({
        id,
        label: terminalShells[id],
        path: null as string | null,
        available: true
      }))

  if (terminalShell !== 'auto' && !optionItems.some(item => item.id === terminalShell)) {
    optionItems.push({
      id: terminalShell,
      label: discovered ? `${terminalShells[terminalShell]} (не найдена)` : terminalShells[terminalShell],
      path: null,
      available: false
    })
  }

  const selectedInfo = terminalShell === 'auto'
    ? undefined
    : optionItems.find(item => item.id === terminalShell)
  const autoLabel = discovered
    ? `${terminalShells.auto} (${discovered.detected.name})`
    : terminalShells.auto

  return (
    <div className="space-y-6">
      <SettingsHeader icon={Bot} title="Агент" description="Настройте, как Zipply помогает вам в новых запросах." />
      <Field id="terminal-shell" label="Оболочка терминала" description="Используется в новых личных терминалах и новых запросах к агенту. Выберите установленную оболочку.">
        <select
          id="terminal-shell"
          value={terminalShell}
          onChange={event => onShellChange(event.target.value as TerminalShellPreference)}
          className={`${fieldClass} max-w-[340px] rounded-full cursor-pointer border-none shadow-none focus-visible:underline underline-offset-4`}
        >
          <option value="auto">{autoLabel}</option>
          {optionItems.map(item => (
            <option key={item.id} value={item.id} disabled={!item.available && item.id !== terminalShell}>
              {item.label}
            </option>
          ))}
        </select>
        {discovered ? (
          <p className="text-[13.5px] leading-[20px] text-secondary select-text break-all">
            {terminalShell === 'auto'
              ? `Определена: ${discovered.detected.name} (${discovered.detected.path})`
              : selectedInfo?.available && selectedInfo.path
                ? `Путь: ${selectedInfo.path}`
                : `Оболочка «${terminalShells[terminalShell]}» не найдена — будет использована ${discovered.detected.name} (${discovered.detected.path}).`}
          </p>
        ) : null}
      </Field>
      <Field id="agent-instruction" label="Инструкция агенту" description="Опишите предпочтения к ответам и работе. Изменения применяются к новым запросам.">
        <textarea id="agent-instruction" rows={7} value={instruction} onChange={e => onChange(e.target.value)} className={`${fieldClass} resize-y min-h-[150px]`} />
        <p className="text-[14px] leading-[21px] text-secondary">Например: отвечай по-русски, объясняй решения и сначала изучай проект.</p>
        {memoryFilePath ? (
          <p className="text-[13.5px] leading-[20px] text-secondary select-text break-all">
            Файл: {memoryFilePath} — ИИ может сам дополнять его и проектный ZIPPLY.md.
          </p>
        ) : null}
        <div><button type="button" onClick={() => onChange(DEFAULT_AGENT_INSTRUCTION)} disabled={instruction === DEFAULT_AGENT_INSTRUCTION} className="rounded-full bg-surface-elevated px-4 py-2 text-[14px] text-primary disabled:opacity-40 border-none shadow-none">Восстановить стандартную</button></div>
      </Field>
    </div>
  )
}
