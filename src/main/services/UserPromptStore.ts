import * as fs from 'fs/promises'
import * as path from 'path'
import {
  LEGACY_DEFAULT_SYSTEM_PROMPTS,
  MAX_USER_PROMPT_BYTES,
  USER_PROMPT_FILENAME,
  countUtf8Bytes,
  sliceUtf8ByBytes,
  type UserPromptState
} from '../../shared/userPrompt'
import type { AppStorage } from './AppStorage'
import { writeFileAtomic } from './pathUtils'

const AGENT_TRUNCATION_NOTICE = '\n[...усечено по лимиту 4 КБ...]'
const SETTINGS_STORAGE_KEY = 'zipply_app_settings_v1'

/**
 * File-backed personal AI prompt stored at `<userData>/user-prompt.md` with a compact 4 KiB budget.
 */
export class UserPromptStore {
  private readonly filePath: string
  private initInFlight: Promise<void> | null = null
  private writeQueue: Promise<void> = Promise.resolve()

  constructor(
    userDataDir: string,
    private readonly storage?: Pick<AppStorage, 'get' | 'set'>,
    private readonly onChanged?: (state: UserPromptState) => void
  ) {
    this.filePath = path.resolve(userDataDir, USER_PROMPT_FILENAME)
  }

  getFilePath(): string {
    return this.filePath
  }

  async getCanonicalPath(): Promise<string> {
    await this.ensureInitialized()
    return fs.realpath(this.filePath).catch(() => this.filePath)
  }

  private enqueue<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.writeQueue.then(fn, fn)
    this.writeQueue = next.then(() => {}, () => {})
    return next
  }

  private readMigratedLegacyPrompt(): string {
    if (!this.storage) return ''
    try {
      const record = this.storage.get(SETTINGS_STORAGE_KEY)
      if (!record.exists || !record.value) return ''
      const parsed = JSON.parse(record.value) as Record<string, unknown>
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return ''
      const raw = typeof parsed.systemPrompt === 'string' ? parsed.systemPrompt : ''
      if (!raw.trim() || LEGACY_DEFAULT_SYSTEM_PROMPTS.has(raw)) return ''
      const migrated = sliceUtf8ByBytes(raw.replace(/\r\n/g, '\n').trim(), MAX_USER_PROMPT_BYTES).trimEnd()
      // Clear the migrated prompt from JSON settings so subsequent resets or edits stay authoritative in the file.
      this.storage.set(SETTINGS_STORAGE_KEY, JSON.stringify({ ...parsed, systemPrompt: '' }))
      return migrated
    } catch {
      return ''
    }
  }

  async ensureInitialized(): Promise<void> {
    if (this.initInFlight) return this.initInFlight
    this.initInFlight = this.enqueue(async () => {
      try {
        const stat = await fs.stat(this.filePath)
        if (stat.isFile()) return
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err
      }
      const initial = this.readMigratedLegacyPrompt()
      await writeFileAtomic(this.filePath, initial)
    }).finally(() => {
      this.initInFlight = null
    })
    return this.initInFlight
  }

  async getState(): Promise<UserPromptState> {
    await this.ensureInitialized()
    const content = await fs.readFile(this.filePath, 'utf8').catch((err: NodeJS.ErrnoException) => {
      if (err?.code === 'ENOENT') return ''
      throw err
    })
    return {
      content,
      filePath: this.filePath,
      bytes: countUtf8Bytes(content),
      maxBytes: MAX_USER_PROMPT_BYTES
    }
  }

  async readForAgent(): Promise<{ content: string; truncated: boolean; filePath: string; canonicalPath: string }> {
    const canonicalPath = await this.getCanonicalPath()
    const raw = await fs.readFile(canonicalPath, 'utf8').catch((err: NodeJS.ErrnoException) => {
      if (err?.code === 'ENOENT') return ''
      throw err
    })
    const trimmed = raw.trim()
    if (!trimmed) {
      return { content: '', truncated: false, filePath: this.filePath, canonicalPath }
    }
    if (countUtf8Bytes(trimmed) <= MAX_USER_PROMPT_BYTES) {
      return { content: trimmed, truncated: false, filePath: this.filePath, canonicalPath }
    }
    const overhead = countUtf8Bytes(AGENT_TRUNCATION_NOTICE)
    const clipped = sliceUtf8ByBytes(trimmed, Math.max(0, MAX_USER_PROMPT_BYTES - overhead)).trimEnd()
    return {
      content: `${clipped}${AGENT_TRUNCATION_NOTICE}`,
      truncated: true,
      filePath: this.filePath,
      canonicalPath
    }
  }

  async save(content: unknown): Promise<UserPromptState> {
    if (typeof content !== 'string') {
      throw new Error('Личный промпт должен быть строкой.')
    }
    const normalized = content.replace(/\r\n/g, '\n')
    const bytes = countUtf8Bytes(normalized)
    if (bytes > MAX_USER_PROMPT_BYTES) {
      throw new Error(`Личный промпт превышает лимит (${bytes} из ${MAX_USER_PROMPT_BYTES} байт). Сократите текст.`)
    }
    await this.ensureInitialized()
    await this.enqueue(async () => {
      await writeFileAtomic(this.filePath, normalized)
    })
    const state: UserPromptState = {
      content: normalized,
      filePath: this.filePath,
      bytes,
      maxBytes: MAX_USER_PROMPT_BYTES
    }
    this.onChanged?.(state)
    return state
  }

  async notifyChanged(): Promise<UserPromptState> {
    const state = await this.getState()
    this.onChanged?.(state)
    return state
  }
}
