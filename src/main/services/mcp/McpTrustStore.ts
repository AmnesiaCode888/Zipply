import * as fs from 'fs'
import * as path from 'path'

export interface McpTrustRecord {
  serverId: string
  toolName: string
  schemaFingerprint: string
  approvedAt: number
}

interface PersistedTrustFile {
  version: 1
  trusted: Record<string, McpTrustRecord>
}

function makeTrustKey(serverId: string, toolName: string): string {
  return `${serverId}\0${toolName}`
}

/**
 * Persistent SHA-256 fingerprint-pinned approval store for remote MCP tools.
 * Any change to a tool's description, schema, or safety annotations invalidates trust.
 */
export class McpTrustStore {
  private readonly filePath: string
  private readonly records = new Map<string, McpTrustRecord>()

  constructor(userDataPath: string) {
    this.filePath = path.join(userDataPath, 'mcp-trust.json')
    this.reload()
  }

  getFilePath(): string {
    return this.filePath
  }

  /** Checks whether a tool is trusted AND its current SHA-256 fingerprint matches exactly. */
  isTrusted(serverId: string, toolName: string, currentFingerprint: string): boolean {
    if (!serverId || !toolName || !currentFingerprint) return false
    const record = this.records.get(makeTrustKey(serverId, toolName))
    return Boolean(record && record.schemaFingerprint === currentFingerprint)
  }

  /** Stores or updates the SHA-256-pinned approval for an MCP tool. */
  rememberTrust(serverId: string, toolName: string, schemaFingerprint: string): void {
    const cleanServerId = serverId.trim()
    const cleanToolName = toolName.trim()
    const cleanFingerprint = schemaFingerprint.trim()
    if (!cleanServerId || !cleanToolName || !cleanFingerprint) return

    this.records.set(makeTrustKey(cleanServerId, cleanToolName), {
      serverId: cleanServerId,
      toolName: cleanToolName,
      schemaFingerprint: cleanFingerprint,
      approvedAt: Date.now()
    })
    this.saveAtomic()
  }

  /** Revokes all remembered tool approvals belonging to a server (e.g. on delete/edit). */
  revokeServer(serverId: string): boolean {
    let changed = false
    for (const [key, record] of this.records) {
      if (record.serverId === serverId) {
        this.records.delete(key)
        changed = true
      }
    }
    if (changed) this.saveAtomic()
    return changed
  }

  /** Revokes all remembered MCP tool approvals across every server. */
  clearAll(): void {
    if (this.records.size === 0) return
    this.records.clear()
    this.saveAtomic()
  }

  private reload(): void {
    this.records.clear()
    try {
      if (!fs.existsSync(this.filePath)) return
      const parsed = JSON.parse(fs.readFileSync(this.filePath, 'utf8')) as Partial<PersistedTrustFile>
      if (!parsed || typeof parsed !== 'object' || !parsed.trusted || typeof parsed.trusted !== 'object') {
        return
      }
      for (const item of Object.values(parsed.trusted)) {
        if (!item || typeof item !== 'object') continue
        const serverId = typeof item.serverId === 'string' ? item.serverId.trim() : ''
        const toolName = typeof item.toolName === 'string' ? item.toolName.trim() : ''
        const schemaFingerprint = typeof item.schemaFingerprint === 'string' ? item.schemaFingerprint.trim() : ''
        if (!serverId || !toolName || !schemaFingerprint) continue
        this.records.set(makeTrustKey(serverId, toolName), {
          serverId,
          toolName,
          schemaFingerprint,
          approvedAt: typeof item.approvedAt === 'number' ? item.approvedAt : Date.now()
        })
      }
    } catch {
      // Ignore corrupt trust cache cleanly; requires fresh explicit confirmation
    }
  }

  private saveAtomic(): void {
    const dir = path.dirname(this.filePath)
    fs.mkdirSync(dir, { recursive: true })
    const trusted: Record<string, McpTrustRecord> = {}
    for (const [key, record] of this.records) {
      trusted[key] = record
    }
    const payload: PersistedTrustFile = { version: 1, trusted }
    const tmpPath = `${this.filePath}.${process.pid}.${Date.now()}.tmp`
    fs.writeFileSync(tmpPath, JSON.stringify(payload, null, 2), 'utf8')
    fs.renameSync(tmpPath, this.filePath)
  }
}
