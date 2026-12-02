import * as fs from 'fs'
import * as path from 'path'
import { CHAT_STORAGE_KEY } from '../../shared/chatSession'

/** Small origin-independent values. Each key is replaced atomically. */
export class AppStorage {
  private dir: string
  constructor(userData: string) { this.dir = path.join(userData, 'storage') }
  private file(key: string): string {
    if (!/^zipply_[a-zA-Z0-9_]+$/.test(key)) throw new Error('Invalid storage key')
    return path.join(this.dir, `${key}.json`)
  }
  get(key: string): { exists: boolean; value: string | null } {
    try {
      const item = JSON.parse(fs.readFileSync(this.file(key), 'utf8'))
      if (!item || !(typeof item.value === 'string' || item.value === null)) throw new Error('Invalid storage value')
      return { exists: true, value: item.value }
    } catch (error: any) {
      if (error?.code === 'ENOENT') return { exists: false, value: null }
      throw error
    }
  }
  set(key: string, value: string | null): void {
    if (value !== null && typeof value !== 'string') throw new Error('Invalid storage value')
    const file = this.file(key)
    fs.mkdirSync(this.dir, { recursive: true })
    const temp = `${file}.${process.pid}.tmp`
    fs.writeFileSync(temp, JSON.stringify({ value }), { mode: 0o600 })
    fs.renameSync(temp, file)
  }
  keys(): string[] {
    try { return fs.readdirSync(this.dir).filter(name => /^zipply_[a-zA-Z0-9_]+\.json$/.test(name)).map(name => name.slice(0, -5)).filter(key => key !== CHAT_STORAGE_KEY && this.get(key).value !== null) }
    catch (error: any) { if (error?.code === 'ENOENT') return []; throw error }
  }
}
