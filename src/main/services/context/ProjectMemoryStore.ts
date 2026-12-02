import { randomUUID } from 'crypto'
import { tokenizeCodeText } from './Bm25Index'
import type {
  StoredCodeAreaRow,
  StoredDecisionRow,
  StoredSessionEventRow,
  WorkspaceContextDb
} from './WorkspaceContextDb'

export interface MemoryRecallResult {
  decisions: StoredDecisionRow[]
  codeAreas: StoredCodeAreaRow[]
  events: StoredSessionEventRow[]
}

function scoreTokens(queryTokens: readonly string[], text: string): number {
  if (!queryTokens.length || !text) return 0
  const docTokens = new Set(tokenizeCodeText(text))
  let hits = 0
  for (const qt of queryTokens) {
    if (docTokens.has(qt)) hits++
  }
  return hits / queryTokens.length
}

/**
 * Cross-session project memory: architectural decisions, code areas, and session timeline.
 */
export class ProjectMemoryStore {
  constructor(private readonly db: WorkspaceContextDb) {}

  recordDecision(sessionId: string, title: string, rationale: string, tags: string[] = []): StoredDecisionRow {
    const row: StoredDecisionRow = {
      id: `dec_${randomUUID().slice(0, 12)}`,
      sessionId: sessionId || 'default',
      title: title.trim(),
      rationale: rationale.trim(),
      tags: tags.map(t => t.trim()).filter(Boolean),
      createdAt: Date.now()
    }
    this.db.insertDecision(row)
    return row
  }

  recordCodeArea(sessionId: string, areaName: string, paths: string[], summary: string): StoredCodeAreaRow {
    const normalizedName = areaName.trim()
    const id = `area_${normalizedName.toLowerCase().replace(/[^a-z0-9\u0400-\u04FF_-]+/g, '_').slice(0, 48)}`
    const row: StoredCodeAreaRow = {
      id,
      sessionId: sessionId || 'default',
      areaName: normalizedName,
      paths: paths.map(p => p.replace(/\\/g, '/').trim()).filter(Boolean),
      summary: summary.trim(),
      updatedAt: Date.now()
    }
    this.db.upsertCodeArea(row)
    return row
  }

  recordSessionEvent(sessionId: string, turnIndex: number, summary: string, filesTouched: string[] = []): StoredSessionEventRow {
    const row: StoredSessionEventRow = {
      id: `evt_${randomUUID().slice(0, 12)}`,
      sessionId: sessionId || 'default',
      turnIndex,
      summary: summary.trim().slice(0, 1000),
      filesTouched: filesTouched.map(p => p.replace(/\\/g, '/').trim()).filter(Boolean),
      createdAt: Date.now()
    }
    this.db.insertSessionEvent(row)
    return row
  }

  recall(query: string, limit = 6): MemoryRecallResult {
    const qTokens = Array.from(new Set(tokenizeCodeText(query)))
    const decisionsAll = this.db.getDecisions()
    const areasAll = this.db.getCodeAreas()
    const eventsAll = this.db.getSessionEvents(60)

    if (qTokens.length === 0) {
      return {
        decisions: decisionsAll.slice(0, limit),
        codeAreas: areasAll.slice(0, limit),
        events: eventsAll.slice(0, limit)
      }
    }

    const decisions = decisionsAll
      .map(d => ({
        row: d,
        score: scoreTokens(qTokens, `${d.title} ${d.rationale} ${d.tags.join(' ')}`)
      }))
      .filter(x => x.score > 0)
      .sort((a, b) => b.score - a.score || b.row.createdAt - a.row.createdAt)
      .slice(0, limit)
      .map(x => x.row)

    const codeAreas = areasAll
      .map(a => ({
        row: a,
        score: scoreTokens(qTokens, `${a.areaName} ${a.paths.join(' ')} ${a.summary}`)
      }))
      .filter(x => x.score > 0)
      .sort((a, b) => b.score - a.score || b.row.updatedAt - a.row.updatedAt)
      .slice(0, limit)
      .map(x => x.row)

    const events = eventsAll
      .map(e => ({
        row: e,
        score: scoreTokens(qTokens, `${e.summary} ${e.filesTouched.join(' ')}`)
      }))
      .filter(x => x.score > 0)
      .sort((a, b) => b.score - a.score || b.row.createdAt - a.row.createdAt)
      .slice(0, limit)
      .map(x => x.row)

    return { decisions, codeAreas, events }
  }

  timeline(limit = 15, sessionId?: string): StoredSessionEventRow[] {
    return this.db.getSessionEvents(Math.max(1, Math.min(100, limit)), sessionId)
  }
}
