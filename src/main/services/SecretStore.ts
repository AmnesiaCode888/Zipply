import * as fs from 'fs'
import * as path from 'path'

/** Electron 33 otherwise skips a working Secret Service on desktops such as Hyprland. */
export function configureLinuxPasswordStore(commandLine: Electron.CommandLine, env = process.env): void {
  const desktop = [env.XDG_CURRENT_DESKTOP, env.XDG_SESSION_DESKTOP, env.DESKTOP_SESSION].join(':')
  if (commandLine.hasSwitch('password-store') || env.KDE_FULL_SESSION || env.KDE_SESSION_VERSION ||
      /kde|plasma/i.test(desktop)) return
  commandLine.appendSwitch('password-store', 'gnome-libsecret')
}

interface SecretCodec {
  isEncryptionAvailable(): boolean
  getSelectedStorageBackend?(): string
  encryptString(value: string): Buffer
  decryptString(value: Buffer): string
}

export interface ConnectionSecrets {
  readonly sessionOnly?: boolean
  get(key: string): string
  set(key: string, value: string): void
}

export class SecretStore {
  private file: string
  constructor(userData: string, private codec: SecretCodec) { this.file = path.join(userData, 'secrets.json') }

  /** Use one store for the lifetime of the account and its provider settings.
   * Never overwrite a locked keyring or enable Electron's plaintext fallback. */
  forConnections(platform = process.platform): ConnectionSecrets {
    if (platform !== 'linux' ||
        (this.codec.isEncryptionAvailable() && this.codec.getSelectedStorageBackend?.() !== 'basic_text')) {
      return this
    }
    const values = new Map<string, string>()
    return {
      sessionOnly: true,
      get: key => values.get(key) ?? '',
      set(key, value) {
        if (value) values.set(key, value)
        else values.delete(key)
      }
    }
  }

  private read(): Record<string, string> {
    try { return JSON.parse(fs.readFileSync(this.file, 'utf8')) } catch (error: any) {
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
    const temp = `${this.file}.tmp`
    fs.writeFileSync(temp, JSON.stringify(data), { mode: 0o600 })
    fs.renameSync(temp, this.file)
  }
}
