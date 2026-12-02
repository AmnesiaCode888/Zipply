import type { TokenSavingsSummary } from '../../../shared/codeContext'
import { estimateTokens } from './AstChunker'
import type { WorkspaceContextDb } from './WorkspaceContextDb'

/**
 * Tracks input tokens saved by serving targeted/compressed chunks instead of full files.
 */
export class TokenSavingsTracker {
  constructor(private readonly db: WorkspaceContextDb) {}

  recordToolOutput(
    sessionId: string,
    toolName: string,
    touchedFilePaths: readonly string[],
    formattedOutput: string
  ): { baselineTokens: number; returnedTokens: number; savedTokens: number } {
    const uniqueFiles = Array.from(new Set(touchedFilePaths.filter(Boolean)))
    let baselineTokens = 0
    for (const filePath of uniqueFiles) {
      baselineTokens += this.db.getFileTotalTokens(filePath)
    }
    const returnedTokens = estimateTokens(formattedOutput)
    const savedTokens = Math.max(0, baselineTokens - returnedTokens)
    this.db.recordSavings(sessionId || 'default', toolName, baselineTokens, returnedTokens)
    return { baselineTokens, returnedTokens, savedTokens }
  }

  getSummary(sessionId?: string): TokenSavingsSummary {
    return this.db.getSavingsSummary(sessionId)
  }
}
