/** On-disk JSON files only. Workspace files and provider caches are outside these groups. */
export interface StorageUsage {
  settingsBytes: number
  sessionBytes: number
}
