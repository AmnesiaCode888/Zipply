export function normalizeProjectFolderKey(folderPath?: string): string {
  return (folderPath ?? '').trim().replace(/[\\/]+$/, '').toLowerCase()
}

export function resolveNewChatFolder(
  activeFolderPath: string | undefined,
  hasProjectFolder?: (folderPath: string) => boolean
): string | undefined {
  const clean = activeFolderPath?.trim()
  if (!clean || !hasProjectFolder?.(clean)) return undefined
  return clean
}
