import * as fs from 'fs'
import * as path from 'path'

interface SecretCodec {
  isEncryptionAvailable(): boolean
  encryptString(value: string): Buffer
  decryptString(value: Buffer): string
}

const RETRYABLE_FS_CODES = new Set(['EPERM', 'EBUSY', 'EACCES'])
const SLEEP_BUFFER = new Int32Array(new SharedArrayBuffer(4))

function pauseSync(ms: number): void {
  try {
    Atomics.wait(SLEEP_BUFFER, 0, 0, ms)
  } catch {
    const end = Date.now() + ms
    while (Date.now() < end) { /* fallback busy wait */ }
  }
}

export class SecretStore {
  private file: string
  private writeSeq = 0
  constructor(userData: string, private codec: SecretCodec) { this.file = path.join(userData, 'secrets.json') }
  private read(): Record<string, string> {
    try {
      const raw = fs.readFileSync(this.file, 'utf8')
      if (!raw.trim()) return {}
      return JSON.parse(raw)
    } catch (error: any) {
      if (error?.code === 'ENOENT') return {}
      throw error
    }
  }
  get(key: string): string {
    const value = this.read()[key]
    if (!value) return ''
    if (!this.codec.isEncryptionAvailable()) throw new Error('Защищённое хранилище недоступно')
    return this.codec.decryptString(Buffer.from(value, 'base64'))
  }
  set(key: string, value: string): void {
    if (!this.codec.isEncryptionAvailable()) throw new Error('Защищённое хранилище недоступно')
    const data = this.read()
    if (value) data[key] = this.codec.encryptString(value).toString('base64')
    else delete data[key]
    fs.mkdirSync(path.dirname(this.file), { recursive: true })
    this.writeSeq += 1
    const temp = `${this.file}.${process.pid}.${this.writeSeq}.${Date.now()}.tmp`
    try {
      fs.writeFileSync(temp, JSON.stringify(data), { mode: 0o600 })
      const maxAttempts = 5
      for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
        try {
          fs.renameSync(temp, this.file)
          return
        } catch (error: any) {
          if (attempt < maxAttempts - 1 && RETRYABLE_FS_CODES.has(error?.code)) {
            pauseSync(20 * (attempt + 1))
            continue
          }
          throw error
        }
      }
    } finally {
      try { fs.rmSync(temp, { force: true }) } catch {}
    }
  }
}
