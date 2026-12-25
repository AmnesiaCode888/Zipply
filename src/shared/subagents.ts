import type { AgentUsage } from './agentEvents'

export type SubagentStatus =
  | 'queued'
  | 'running'
  | 'waiting_reply'
  | 'completed'
  | 'failed'
  | 'cancelled'
  | 'interrupted'

export type SubagentRole = 'explorer' | 'reviewer' | 'auditor' | 'worker'
export type SubagentActivityKind = 'tool' | 'message' | 'result'

export const SUBAGENT_ROLE_LABELS: Record<SubagentRole, string> = {
  explorer: 'Исследователь',
  reviewer: 'Ревьюер',
  auditor: 'Аудитор',
  worker: 'Воркер'
}

export const SUBAGENT_PALETTE_SIZE = 6

export interface SubagentActivity {
  id: string
  kind: SubagentActivityKind
  text: string
  toolName?: string
  label?: string
  target?: string
  toolIcon?: string
  detail?: string
  status?: 'running' | 'completed' | 'error'
  createdAt?: number
}

export interface SubagentMailboxMessage {
  id: string
  fromId: string
  fromName: string
  toId: string
  toName: string
  content: string
  createdAt: number
  delivered: boolean
  deliveredAt?: number
}

export interface SubagentSnapshot {
  id: string
  parentId?: string
  rootRunId?: string
  depth?: number
  role: SubagentRole
  roleLabel?: string
  name: string
  task: string
  constraints?: string[]
  color: number
  status: SubagentStatus
  currentActivity?: string
  activities: SubagentActivity[]
  messages?: SubagentMailboxMessage[]
  usage?: AgentUsage
  elapsedMs?: number
  rounds?: number
  result?: string
  createdAt?: number
  updatedAt?: number
}

export interface NormalizedSubagentSnapshot extends SubagentSnapshot {
  parentId: string
  rootRunId: string
  depth: number
  roleLabel: string
  messages: SubagentMailboxMessage[]
  createdAt: number
  updatedAt: number
}

const ACTIVE_STATUSES = new Set<SubagentStatus>(['queued', 'running', 'waiting_reply'])

/** Returns true while a subagent has not reached a terminal state. */
export function isSubagentActiveStatus(status: SubagentStatus): boolean {
  return ACTIVE_STATUSES.has(status)
}

/** Normalizes v1/v2 subagent snapshots and optionally marks interrupted active states on restart. */
export function normalizeSubagentSnapshot(
  raw: SubagentSnapshot,
  options?: { interrupted?: boolean }
): NormalizedSubagentSnapshot {
  const role: SubagentRole = raw.role === 'reviewer' || raw.role === 'auditor' || raw.role === 'worker'
    ? raw.role
    : 'explorer'
  const roleLabel = typeof raw.roleLabel === 'string' && raw.roleLabel.trim()
    ? raw.roleLabel.trim()
    : SUBAGENT_ROLE_LABELS[role]
  const status: SubagentStatus = options?.interrupted && ACTIVE_STATUSES.has(raw.status)
    ? 'interrupted'
    : raw.status
  const activities = Array.isArray(raw.activities)
    ? raw.activities.map(item => (options?.interrupted && item.status === 'running'
        ? { ...item, status: 'error' as const }
        : { ...item }))
    : []
  const seenMessages = new Set<string>()
  const messages: SubagentMailboxMessage[] = []
  if (Array.isArray(raw.messages)) {
    for (const msg of raw.messages) {
      if (!msg || typeof msg.id !== 'string' || !msg.id || seenMessages.has(msg.id)) continue
      seenMessages.add(msg.id)
      messages.push({ ...msg })
    }
  }
  const now = Date.now()
  const color = Number.isInteger(raw.color)
    ? ((raw.color % SUBAGENT_PALETTE_SIZE) + SUBAGENT_PALETTE_SIZE) % SUBAGENT_PALETTE_SIZE
    : 0
  return {
    ...raw,
    id: raw.id,
    parentId: typeof raw.parentId === 'string' && raw.parentId ? raw.parentId : 'parent',
    rootRunId: typeof raw.rootRunId === 'string' ? raw.rootRunId : '',
    depth: typeof raw.depth === 'number' && Number.isInteger(raw.depth) && raw.depth >= 1 ? raw.depth : 1,
    role,
    roleLabel,
    color,
    status,
    ...(Array.isArray(raw.constraints) && raw.constraints.length ? { constraints: [...raw.constraints] } : {}),
    ...(typeof raw.currentActivity === 'string' && raw.currentActivity.trim() ? { currentActivity: raw.currentActivity } : {}),
    activities,
    messages,
    ...(raw.usage ? { usage: { ...raw.usage } } : {}),
    createdAt: typeof raw.createdAt === 'number' && Number.isFinite(raw.createdAt) ? raw.createdAt : now,
    updatedAt: typeof raw.updatedAt === 'number' && Number.isFinite(raw.updatedAt) ? raw.updatedAt : now
  }
}
