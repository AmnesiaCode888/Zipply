import * as fsSync from 'fs'
import * as path from 'path'

interface WatchSubscription {
  shouldIgnore?: (filename: string | null) => boolean
  pending: boolean
  fullRescan: boolean
  changedPaths: Set<string>
}

interface WatchRecord {
  watcher: fsSync.FSWatcher | null
  folderPath: string
  listeners: Map<(folderPath: string, changedRelPaths: string[], mode: 'live' | 'polling' | 'offline') => void, WatchSubscription>
  timer: NodeJS.Timeout | null
  healthTimer?: NodeJS.Timeout
  identity?: string
  recursive?: boolean
}

const MAX_TRACKED_CHANGED_PATHS = 48

export interface FolderWatcherOptions {
  shouldIgnore?: (filename: string | null) => boolean
  debounceMs?: number
  notifyDebounceMs?: number
  healthIntervalMs?: number
  watchDirectory?: typeof fsSync.watch
}

/**
 * Watches directories for filesystem changes with per-folder listener
 * deduplication and debounced change notifications.
 */
export class FolderWatcher {
  private watchers = new Map<string, WatchRecord>()
  private readonly shouldIgnore?: (filename: string | null) => boolean
  private readonly debounceMs: number
  private readonly notifyDebounceMs: number
  private readonly healthIntervalMs: number
  private readonly watchDirectory: typeof fsSync.watch

  constructor(options: FolderWatcherOptions = {}) {
    this.shouldIgnore = options.shouldIgnore
    this.debounceMs = options.debounceMs ?? 250
    this.notifyDebounceMs = options.notifyDebounceMs ?? 60
    this.healthIntervalMs = options.healthIntervalMs ?? 5_000
    this.watchDirectory = options.watchDirectory ?? fsSync.watch
  }

  private scheduleNotify(record: WatchRecord, delayMs: number): void {
    if (record.timer && delayMs >= this.debounceMs) return
    if (record.timer) clearTimeout(record.timer)
    record.timer = setTimeout(() => {
      record.timer = null
      for (const [listener, subscription] of record.listeners) {
        if (!subscription.pending) continue
        const changedRelPaths = subscription.fullRescan ? [] : Array.from(subscription.changedPaths)
        subscription.pending = false
        subscription.fullRescan = false
        subscription.changedPaths.clear()
        const mode = !record.watcher ? 'offline' : record.recursive ? 'live' : 'polling'
        listener(record.folderPath, changedRelPaths, mode)
      }
    }, delayMs)
  }

  watch(
    folderPath: string,
    listener: (folderPath: string, changedRelPaths: string[], mode: 'live' | 'polling' | 'offline') => void,
    shouldIgnore?: (filename: string | null) => boolean
  ): () => void {
    const resolved = path.resolve(folderPath)
    let record = this.watchers.get(resolved)
    if (!record) {
      const listeners: WatchRecord['listeners'] = new Map()
      const trigger = (filename: string | Buffer | null) => {
        const name = filename ? String(filename).replace(/\\/g, '/').replace(/^\.\/+/, '') : null
        if (this.shouldIgnore?.(name)) return
        const current = this.watchers.get(resolved)
        if (!current) return
        let interested = false
        for (const subscription of current.listeners.values()) {
          if (subscription.shouldIgnore?.(name)) continue
          subscription.pending = true
          if (!name) {
            subscription.fullRescan = true
            subscription.changedPaths.clear()
          } else if (!subscription.fullRescan) {
            subscription.changedPaths.add(name)
            if (subscription.changedPaths.size > MAX_TRACKED_CHANGED_PATHS) {
              subscription.fullRescan = true
              subscription.changedPaths.clear()
            }
          }
          interested = true
        }
        if (interested) this.scheduleNotify(current, this.debounceMs)
      }
      const entry: WatchRecord = { watcher: null, folderPath: resolved, listeners, timer: null }
      record = entry
      this.watchers.set(resolved, entry)
      const identity = (): string | undefined => {
        try {
          const stat = fsSync.statSync(resolved)
          if (stat.isDirectory()) return `${stat.dev}:${stat.ino}`
        } catch { /* The folder may be on a disconnected drive. */ }
      }
      const attach = (): void => {
        entry.watcher?.close()
        entry.watcher = null
        entry.identity = identity()
        entry.recursive = false
        if (!entry.identity) return
        const receive: fsSync.WatchListener<string> = (_, filename) => trigger(filename)
        try {
          entry.watcher = this.watchDirectory(resolved, { recursive: true }, receive)
          entry.recursive = true
        } catch {
          try { entry.watcher = this.watchDirectory(resolved, receive) } catch { /* Try again on the next health check. */ }
        }
        const watcher = entry.watcher
        watcher?.on('error', () => {
          if (entry.watcher !== watcher) return
          entry.watcher = null
          watcher.close()
          this.notifyChanged(resolved)
        })
      }
      attach()
      entry.healthTimer = setInterval(() => {
        if (this.watchers.get(resolved) !== entry) return
        const currentIdentity = identity()
        if (currentIdentity !== entry.identity || (!entry.watcher && currentIdentity)) {
          attach()
          this.notifyChanged(resolved)
        } else if (entry.watcher && !entry.recursive) {
          this.notifyChanged(resolved)
        }
      }, this.healthIntervalMs)
      entry.healthTimer.unref?.()
    }
    if (!record.listeners.has(listener)) {
      record.listeners.set(listener, {
        shouldIgnore,
        pending: !record.recursive,
        fullRescan: !record.recursive,
        changedPaths: new Set()
      })
    }
    if (!record.recursive) this.scheduleNotify(record, this.notifyDebounceMs)
    return () => {
      const current = this.watchers.get(resolved)
      if (!current) return
      current.listeners.delete(listener)
      if (current.listeners.size === 0) {
        if (current.timer) clearTimeout(current.timer)
        clearInterval(current.healthTimer)
        current.watcher?.close()
        this.watchers.delete(resolved)
      }
    }
  }

  notifyChanged(folderPath: string, relPaths?: string[]): void {
    const resolved = path.resolve(folderPath)
    const record = this.watchers.get(resolved)
    if (!record) return
    const normalized = Array.isArray(relPaths)
      ? relPaths.map(p => p.replace(/\\/g, '/').replace(/^\.\/+/, '')).filter(Boolean)
      : []
    let anyPending = false
    for (const subscription of record.listeners.values()) {
      if (normalized.length > 0 && normalized.length <= MAX_TRACKED_CHANGED_PATHS) {
        let matched = false
        for (const rel of normalized) {
          if (subscription.shouldIgnore?.(rel)) continue
          matched = true
          if (!subscription.fullRescan) {
            subscription.changedPaths.add(rel)
            if (subscription.changedPaths.size > MAX_TRACKED_CHANGED_PATHS) {
              subscription.fullRescan = true
              subscription.changedPaths.clear()
            }
          }
        }
        if (matched) {
          subscription.pending = true
          anyPending = true
        }
      } else {
        subscription.pending = true
        subscription.fullRescan = true
        subscription.changedPaths.clear()
        anyPending = true
      }
    }
    if (anyPending) {
      this.scheduleNotify(record, this.notifyDebounceMs)
    }
  }

  closeAll(): void {
    for (const record of this.watchers.values()) {
      if (record.timer) clearTimeout(record.timer)
      clearInterval(record.healthTimer)
      record.watcher?.close()
    }
    this.watchers.clear()
  }
}
