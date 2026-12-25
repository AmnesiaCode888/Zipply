export type BugReportKind = 'auto_crash' | 'auto_error' | 'manual_bug' | 'security_event'
export type BugReportSeverity = 'low' | 'medium' | 'high' | 'critical'

export interface TelemetryStatus {
  enabled: boolean
  appVersion: string
  platform: string
  arch: string
  lastHeartbeatAt: number | null
  reportsSent: number
}

export interface BugReportInput {
  kind?: BugReportKind
  severity?: BugReportSeverity
  title: string
  message: string
  errorCode?: string
  stack?: string
  context?: Record<string, string | number | boolean | null>
}

/** Shared client metadata headers attached to Zipply API/OAuth/update requests. */
export function buildZipplyClientHeaders(
  version: string,
  platform: string = process.platform,
  arch: string = process.arch,
  channel = 'stable'
): Record<string, string> {
  const safeVersion = version.trim().replace(/^v/i, '') || '0.0.0'
  return {
    'X-Zipply-App-Version': safeVersion,
    'X-Zipply-Platform': platform,
    'X-Zipply-Arch': arch,
    'X-Zipply-Channel': channel,
    'User-Agent': `Zipply/${safeVersion} (${platform}; ${arch})`
  }
}
