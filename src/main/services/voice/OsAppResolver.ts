import { execFile as nodeExecFile, spawn } from 'child_process'
import * as fs from 'fs/promises'
import * as os from 'os'
import * as path from 'path'
import { promisify } from 'util'
import type { VoiceTargetKind } from '../../../shared/voiceAssistant'

const execFileAsync = promisify(nodeExecFile)

export interface ShellLike {
  openExternal(url: string): Promise<void>
  openPath(targetPath: string): Promise<string>
}

export interface OsAppEntry {
  id: string
  name: string
  normalizedName: string
  aliases: string[]
  launchType: 'path' | 'command' | 'mac_app'
  target: string
  args?: string[]
  source: 'shortcut' | 'registry' | 'desktop' | 'mac_app' | 'well_known'
}

export interface OsTargetMatch {
  entry: OsAppEntry
  score: number
}

export interface OsOpenResult {
  ok: boolean
  title: string
  detail?: string
  target?: string
  fallbackToAgent?: boolean
}

export interface OsAppResolverDeps {
  platform?: NodeJS.Platform
  env?: NodeJS.ProcessEnv
  homeDir?: string
  shell?: ShellLike
  execFile?: (file: string, args: readonly string[], timeoutMs?: number) => Promise<{ stdout: string; stderr: string }>
  spawnDetached?: (command: string, args: readonly string[]) => Promise<void>
  cacheTtlMs?: number
}

interface AliasRule {
  id: string
  name: string
  aliases: string[]
  windowsCommand?: string
  macApp?: string
  linuxCommand?: string
}

const ALIAS_RULES: readonly AliasRule[] = [
  {
    id: 'chrome',
    name: 'Google Chrome',
    aliases: ['chrome', 'google chrome', 'хром', 'гугл хром', 'браузер хром'],
    windowsCommand: 'chrome.exe',
    macApp: 'Google Chrome',
    linuxCommand: 'google-chrome'
  },
  {
    id: 'msedge',
    name: 'Microsoft Edge',
    aliases: ['msedge', 'edge', 'microsoft edge', 'эдж', 'майкрософт эдж'],
    windowsCommand: 'msedge.exe',
    macApp: 'Microsoft Edge',
    linuxCommand: 'microsoft-edge'
  },
  {
    id: 'firefox',
    name: 'Mozilla Firefox',
    aliases: ['firefox', 'mozilla firefox', 'фаерфокс', 'файрфокс', 'мозила', 'мозилла'],
    windowsCommand: 'firefox.exe',
    macApp: 'Firefox',
    linuxCommand: 'firefox'
  },
  {
    id: 'brave',
    name: 'Brave',
    aliases: ['brave', 'brave browser', 'брейв', 'брэйв'],
    windowsCommand: 'brave.exe',
    macApp: 'Brave Browser',
    linuxCommand: 'brave-browser'
  },
  {
    id: 'opera',
    name: 'Opera',
    aliases: ['opera', 'opera gx', 'опера', 'опера gx'],
    windowsCommand: 'opera.exe',
    macApp: 'Opera',
    linuxCommand: 'opera'
  },
  {
    id: 'telegram',
    name: 'Telegram',
    aliases: ['telegram', 'telegram desktop', 'tg', 'телеграм', 'телеграмм', 'телега', 'тг'],
    windowsCommand: 'Telegram.exe',
    macApp: 'Telegram',
    linuxCommand: 'telegram-desktop'
  },
  {
    id: 'discord',
    name: 'Discord',
    aliases: ['discord', 'дискорд'],
    windowsCommand: 'Discord.exe',
    macApp: 'Discord',
    linuxCommand: 'discord'
  },
  {
    id: 'code',
    name: 'Visual Studio Code',
    aliases: ['code', 'vscode', 'vs code', 'visual studio code', 'вскод', 'вс код', 'вижуал студио код', 'редактор кода'],
    windowsCommand: 'code',
    macApp: 'Visual Studio Code',
    linuxCommand: 'code'
  },
  {
    id: 'explorer',
    name: 'Проводник',
    aliases: ['explorer', 'file explorer', 'finder', 'files', 'проводник', 'файловый менеджер', 'файлы'],
    windowsCommand: 'explorer.exe',
    macApp: 'Finder',
    linuxCommand: 'xdg-open'
  },
  {
    id: 'notepad',
    name: 'Блокнот',
    aliases: ['notepad', 'textedit', 'блокнот', 'заметки'],
    windowsCommand: 'notepad.exe',
    macApp: 'TextEdit',
    linuxCommand: 'gedit'
  },
  {
    id: 'calc',
    name: 'Калькулятор',
    aliases: ['calc', 'calculator', 'калькулятор'],
    windowsCommand: 'calc.exe',
    macApp: 'Calculator',
    linuxCommand: 'gnome-calculator'
  },
  {
    id: 'spotify',
    name: 'Spotify',
    aliases: ['spotify', 'спотифай'],
    windowsCommand: 'Spotify.exe',
    macApp: 'Spotify',
    linuxCommand: 'spotify'
  },
  {
    id: 'obs',
    name: 'OBS Studio',
    aliases: ['obs', 'obs64', 'obs studio', 'обс', 'обс студио'],
    windowsCommand: 'obs64.exe',
    macApp: 'OBS',
    linuxCommand: 'obs'
  },
  {
    id: 'wt',
    name: 'Терминал',
    aliases: ['wt', 'windows terminal', 'terminal', 'powershell', 'cmd', 'терминал', 'консоль', 'командная строка'],
    windowsCommand: 'wt.exe',
    macApp: 'Terminal',
    linuxCommand: 'x-terminal-emulator'
  }
]

const SITE_URL_ALIASES: Record<string, string> = {
  youtube: 'https://www.youtube.com',
  ютуб: 'https://www.youtube.com',
  ютюб: 'https://www.youtube.com',
  google: 'https://www.google.com',
  гугл: 'https://www.google.com',
  yandex: 'https://ya.ru',
  яндекс: 'https://ya.ru',
  github: 'https://github.com',
  гитхаб: 'https://github.com',
  vk: 'https://vk.com',
  вк: 'https://vk.com',
  вконтакте: 'https://vk.com',
  twitch: 'https://www.twitch.tv',
  твич: 'https://www.twitch.tv',
  wikipedia: 'https://ru.wikipedia.org',
  википедия: 'https://ru.wikipedia.org',
  chatgpt: 'https://chatgpt.com',
  чатгпт: 'https://chatgpt.com',
  gmail: 'https://mail.google.com',
  почта: 'https://mail.google.com'
}

const RU_TO_LAT: Record<string, string> = {
  а: 'a', б: 'b', в: 'v', г: 'g', д: 'd', е: 'e', ё: 'e', ж: 'zh', з: 'z',
  и: 'i', й: 'y', к: 'k', л: 'l', м: 'm', н: 'n', о: 'o', п: 'p', р: 'r',
  с: 's', т: 't', у: 'u', ф: 'f', х: 'kh', ц: 'ts', ч: 'ch', ш: 'sh', щ: 'shch',
  ъ: '', ы: 'y', ь: '', э: 'e', ю: 'yu', я: 'ya'
}

const DEFAULT_CACHE_TTL_MS = 5 * 60 * 1000
const DEFAULT_FALLBACK_URL = 'https://www.google.com'

function getElectronShell(): ShellLike | undefined {
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const electron = require('electron') as { shell?: ShellLike }
    if (electron && typeof electron === 'object' && electron.shell) {
      return electron.shell
    }
  } catch {
    // Running outside Electron (e.g., node:test)
  }
  return undefined
}

async function defaultExecFile(
  file: string,
  args: readonly string[],
  timeoutMs = 3000
): Promise<{ stdout: string; stderr: string }> {
  const res = await execFileAsync(file, [...args], { timeout: timeoutMs, windowsHide: true })
  return { stdout: String(res.stdout ?? ''), stderr: String(res.stderr ?? '') }
}

async function defaultSpawnDetached(command: string, args: readonly string[]): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const child = spawn(command, [...args], {
      detached: true,
      stdio: 'ignore',
      windowsHide: false
    })
    let settled = false
    child.once('error', (err) => {
      if (settled) return
      settled = true
      reject(err)
    })
    child.once('spawn', () => {
      if (settled) return
      settled = true
      child.unref()
      resolve()
    })
  })
}

export function normalizeAppText(value: string): string {
  return value
    .toLowerCase()
    .replace(/ё/g, 'е')
    .replace(/\.(exe|lnk|app|desktop)$/gi, '')
    .replace(/[^\p{L}\p{N}\s]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

function transliterateRu(value: string): string {
  let out = ''
  for (const ch of value.toLowerCase()) {
    out += RU_TO_LAT[ch] ?? ch
  }
  return out
}

export function validateHttpUrl(rawUrl: string): string | null {
  const trimmed = rawUrl.trim()
  if (!trimmed) return null
  try {
    const parsed = new URL(trimmed)
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return null
    }
    return parsed.toString()
  } catch {
    return null
  }
}

function extractExecutableFromCommandLine(raw: string): string | null {
  const trimmed = raw.trim()
  if (!trimmed) return null
  if (trimmed.startsWith('"')) {
    const endQuote = trimmed.indexOf('"', 1)
    if (endQuote > 1) return trimmed.slice(1, endQuote)
  }
  const exeMatch = /^([^\s]+\.exe)\b/i.exec(trimmed)
  if (exeMatch) return exeMatch[1]
  const firstToken = trimmed.split(/\s+/)[0]
  return firstToken || null
}

function diceSimilarity(a: string, b: string): number {
  if (!a || !b) return 0
  if (a === b) return 1
  if (a.length < 2 || b.length < 2) return 0
  const bigrams = new Map<string, number>()
  for (let i = 0; i < a.length - 1; i++) {
    const bg = a.slice(i, i + 2)
    bigrams.set(bg, (bigrams.get(bg) ?? 0) + 1)
  }
  let overlap = 0
  for (let i = 0; i < b.length - 1; i++) {
    const bg = b.slice(i, i + 2)
    const count = bigrams.get(bg) ?? 0
    if (count > 0) {
      bigrams.set(bg, count - 1)
      overlap++
    }
  }
  return (2 * overlap) / (a.length + b.length - 2)
}

function scoreCandidate(queryNorm: string, queryLat: string, candidate: string): number {
  if (!candidate) return 0
  if (candidate === queryNorm || candidate === queryLat) return 1.0
  const queryTokens = queryNorm.split(' ').filter(Boolean)
  const candTokens = candidate.split(' ').filter(Boolean)
  if (queryTokens.length > 0 && queryTokens.every(tok => candTokens.includes(tok))) {
    return 0.92
  }
  if (candidate.startsWith(queryNorm) || queryNorm.startsWith(candidate)) {
    return 0.86
  }
  if (candidate.includes(queryNorm) || (queryLat && candidate.includes(queryLat))) {
    return 0.8
  }
  return Math.max(diceSimilarity(queryNorm, candidate), queryLat ? diceSimilarity(queryLat, candidate) : 0)
}

async function pathExists(targetPath: string): Promise<boolean> {
  try {
    await fs.access(targetPath)
    return true
  } catch {
    return false
  }
}

async function walkFilesByExt(rootDir: string, ext: string, maxDepth = 4): Promise<string[]> {
  const results: string[] = []
  async function visit(dir: string, depth: number): Promise<void> {
    if (depth > maxDepth) return
    let entries
    try {
      entries = await fs.readdir(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      const fullPath = path.join(dir, entry.name)
      if (entry.isDirectory()) {
        await visit(fullPath, depth + 1)
      } else if (entry.isFile() && entry.name.toLowerCase().endsWith(ext)) {
        results.push(fullPath)
      }
    }
  }
  await visit(rootDir, 0)
  return results
}

function parseIniDesktopFile(content: string): { name?: string; exec?: string; noDisplay?: boolean } {
  let inDesktopEntry = false
  let name: string | undefined
  let exec: string | undefined
  let noDisplay = false
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line || line.startsWith('#')) continue
    if (line.startsWith('[')) {
      inDesktopEntry = line === '[Desktop Entry]'
      continue
    }
    if (!inDesktopEntry) continue
    const eq = line.indexOf('=')
    if (eq <= 0) continue
    const key = line.slice(0, eq).trim()
    const val = line.slice(eq + 1).trim()
    if (key === 'Name' && !name) name = val
    else if (key === 'Exec' && !exec) exec = val
    else if (key === 'NoDisplay' && val.toLowerCase() === 'true') noDisplay = true
  }
  return { name, exec, noDisplay }
}

function findMatchingAliasRule(nameNorm: string): AliasRule | undefined {
  for (const rule of ALIAS_RULES) {
    if (rule.aliases.some(alias => normalizeAppText(alias) === nameNorm || nameNorm.includes(normalizeAppText(alias)))) {
      return rule
    }
  }
  return undefined
}

/**
 * Cross-platform cached index of installed applications + safe URL/browser/folder launcher.
 */
export class OsAppResolver {
  private readonly platform: NodeJS.Platform
  private readonly env: NodeJS.ProcessEnv
  private readonly homeDir: string
  private readonly customShell?: ShellLike
  private readonly execFile: (file: string, args: readonly string[], timeoutMs?: number) => Promise<{ stdout: string; stderr: string }>
  private readonly spawnDetached: (command: string, args: readonly string[]) => Promise<void>
  private readonly cacheTtlMs: number

  private cachedEntries: OsAppEntry[] | null = null
  private cacheTimestamp = 0

  constructor(deps: OsAppResolverDeps = {}) {
    this.platform = deps.platform ?? process.platform
    this.env = deps.env ?? process.env
    this.homeDir = deps.homeDir ?? os.homedir()
    this.customShell = deps.shell
    this.execFile = deps.execFile ?? defaultExecFile
    this.spawnDetached = deps.spawnDetached ?? defaultSpawnDetached
    this.cacheTtlMs = deps.cacheTtlMs ?? DEFAULT_CACHE_TTL_MS
  }

  private getShell(): ShellLike | undefined {
    return this.customShell ?? getElectronShell()
  }

  clearCache(): void {
    this.cachedEntries = null
    this.cacheTimestamp = 0
  }

  async getIndex(forceRefresh = false): Promise<readonly OsAppEntry[]> {
    const now = Date.now()
    if (!forceRefresh && this.cachedEntries && now - this.cacheTimestamp < this.cacheTtlMs) {
      return this.cachedEntries
    }
    const entries = await this.buildIndex()
    this.cachedEntries = entries
    this.cacheTimestamp = now
    return entries
  }

  async resolveTarget(query: string): Promise<OsTargetMatch | null> {
    const queryNorm = normalizeAppText(query)
    if (!queryNorm) return null
    const queryLat = normalizeAppText(transliterateRu(queryNorm))
    const entries = await this.getIndex()

    let best: OsTargetMatch | null = null
    const sourceBonus: Record<OsAppEntry['source'], number> = {
      shortcut: 0.04,
      registry: 0.03,
      mac_app: 0.04,
      desktop: 0.04,
      well_known: 0
    }

    for (const entry of entries) {
      const candidates = [entry.normalizedName, ...entry.aliases.map(normalizeAppText)]
      let maxScore = 0
      for (const cand of candidates) {
        const s = scoreCandidate(queryNorm, queryLat, cand)
        if (s > maxScore) maxScore = s
      }
      if (maxScore < 0.65) continue
      const finalScore = Math.min(1.05, maxScore + sourceBonus[entry.source])
      if (!best || finalScore > best.score) {
        best = { entry, score: finalScore }
      }
    }

    return best
  }

  async openTarget(
    kind: VoiceTargetKind,
    query?: string,
    url?: string,
    opener?: ShellLike
  ): Promise<OsOpenResult> {
    const shell = opener ?? this.getShell()

    if (kind === 'url') {
      return this.openUrlTarget(query, url, shell)
    }

    if (kind === 'browser') {
      return this.openBrowserTarget(url, shell)
    }

    if (kind === 'folder') {
      return this.openFolderTarget(query, shell)
    }

    const appQuery = (query || '').trim()
    if (!appQuery) {
      return { ok: false, title: 'Не указано приложение', fallbackToAgent: true }
    }

    const match = await this.resolveTarget(appQuery)
    if (!match) {
      return {
        ok: false,
        title: `Не удалось найти приложение «${appQuery}»`,
        fallbackToAgent: true
      }
    }

    return this.launchEntry(match.entry, shell)
  }

  private async openUrlTarget(query?: string, url?: string, shell?: ShellLike): Promise<OsOpenResult> {
    const candidate = this.resolveCandidateUrl(url, query)
    if (!candidate) {
      return {
        ok: false,
        title: 'Некорректная или неподдерживаемая ссылка',
        detail: url || query,
        fallbackToAgent: false
      }
    }
    if (!shell) {
      return { ok: false, title: 'Системный launcher недоступен', detail: candidate }
    }
    await shell.openExternal(candidate)
    return { ok: true, title: `Открываю ${new URL(candidate).hostname}`, detail: candidate, target: candidate }
  }

  private resolveCandidateUrl(url?: string, query?: string): string | null {
    if (typeof url === 'string' && url.trim()) {
      return validateHttpUrl(url)
    }
    const q = (query || '').trim()
    if (!q) return null
    const direct = validateHttpUrl(q)
    if (direct) return direct
    if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(q)) {
      return null
    }
    const aliasUrl = SITE_URL_ALIASES[normalizeAppText(q)]
    if (aliasUrl) return validateHttpUrl(aliasUrl)
    if (/^[a-z0-9-]+(\.[a-z0-9-]+)+(\/.*)?$/i.test(q)) {
      return validateHttpUrl(`https://${q}`)
    }
    return null
  }

  private async openBrowserTarget(url?: string, shell?: ShellLike): Promise<OsOpenResult> {
    if (typeof url === 'string' && url.trim()) {
      const valid = validateHttpUrl(url)
      if (!valid) {
        return { ok: false, title: 'Некорректная ссылка для браузера', detail: url }
      }
      if (!shell) {
        return { ok: false, title: 'Системный launcher недоступен', detail: valid }
      }
      await shell.openExternal(valid)
      return { ok: true, title: 'Открываю браузер', detail: valid, target: valid }
    }

    if (this.platform === 'win32') {
      const defaultBrowserExe = await this.resolveWindowsDefaultBrowserExe()
      if (defaultBrowserExe) {
        try {
          await this.spawnDetached(defaultBrowserExe, [])
          return { ok: true, title: 'Открываю браузер по умолчанию', target: defaultBrowserExe }
        } catch {
          // Fall back to shell.openExternal below
        }
      }
    }

    if (shell) {
      await shell.openExternal(DEFAULT_FALLBACK_URL)
      return { ok: true, title: 'Открываю браузер', detail: DEFAULT_FALLBACK_URL, target: DEFAULT_FALLBACK_URL }
    }

    return { ok: false, title: 'Не удалось запустить браузер', fallbackToAgent: true }
  }

  private async openFolderTarget(query?: string, shell?: ShellLike): Promise<OsOpenResult> {
    const resolved = await this.resolveFolderPath(query)
    if (!resolved) {
      return {
        ok: false,
        title: `Не удалось найти папку «${query || ''}»`,
        fallbackToAgent: true
      }
    }
    if (!shell) {
      return { ok: false, title: 'Системный launcher недоступен', detail: resolved }
    }
    const err = await shell.openPath(resolved)
    if (err) {
      return { ok: false, title: 'Не удалось открыть папку', detail: err }
    }
    return { ok: true, title: `Открываю папку ${path.basename(resolved) || resolved}`, detail: resolved, target: resolved }
  }

  private async resolveFolderPath(query?: string): Promise<string | null> {
    const raw = (query || '').trim()
    const norm = normalizeAppText(raw)
    const knownFolders: Record<string, string> = {
      home: this.homeDir,
      домашняя: this.homeDir,
      downloads: path.join(this.homeDir, 'Downloads'),
      загрузки: path.join(this.homeDir, 'Downloads'),
      documents: path.join(this.homeDir, 'Documents'),
      документы: path.join(this.homeDir, 'Documents'),
      desktop: path.join(this.homeDir, 'Desktop'),
      'рабочий стол': path.join(this.homeDir, 'Desktop')
    }
    const candidate = knownFolders[norm] || raw
    if (!candidate) return null
    try {
      const stat = await fs.stat(candidate)
      return stat.isDirectory() ? candidate : null
    } catch {
      return null
    }
  }

  private async launchEntry(entry: OsAppEntry, shell?: ShellLike): Promise<OsOpenResult> {
    try {
      if (entry.launchType === 'path') {
        if (shell) {
          const err = await shell.openPath(entry.target)
          if (!err) {
            return { ok: true, title: `Открываю ${entry.name}`, target: entry.target }
          }
        }
        if (entry.target.toLowerCase().endsWith('.exe')) {
          await this.spawnDetached(entry.target, entry.args ?? [])
          return { ok: true, title: `Открываю ${entry.name}`, target: entry.target }
        }
        return { ok: false, title: `Не удалось открыть ${entry.name}`, fallbackToAgent: true }
      }

      if (entry.launchType === 'mac_app') {
        await this.spawnDetached('open', ['-a', entry.target])
        return { ok: true, title: `Открываю ${entry.name}`, target: entry.target }
      }

      await this.spawnDetached(entry.target, entry.args ?? [])
      return { ok: true, title: `Открываю ${entry.name}`, target: entry.target }
    } catch (error) {
      return {
        ok: false,
        title: `Не удалось запустить ${entry.name}`,
        detail: error instanceof Error ? error.message : String(error),
        fallbackToAgent: true
      }
    }
  }

  private async buildIndex(): Promise<OsAppEntry[]> {
    const entries: OsAppEntry[] = []
    if (this.platform === 'win32') {
      entries.push(...(await this.scanWindowsShortcuts()))
      entries.push(...(await this.scanWindowsRegistryAppPaths()))
    } else if (this.platform === 'darwin') {
      entries.push(...(await this.scanMacApplications()))
    } else {
      entries.push(...(await this.scanLinuxDesktopFiles()))
    }

    for (const rule of ALIAS_RULES) {
      const command =
        this.platform === 'win32'
          ? rule.windowsCommand
          : this.platform === 'darwin'
            ? rule.macApp
            : rule.linuxCommand
      if (!command) continue
      entries.push({
        id: `well_known:${rule.id}`,
        name: rule.name,
        normalizedName: normalizeAppText(rule.name),
        aliases: [...rule.aliases],
        launchType: this.platform === 'darwin' ? 'mac_app' : 'command',
        target: command,
        source: 'well_known'
      })
    }

    return entries
  }

  private async scanWindowsShortcuts(): Promise<OsAppEntry[]> {
    const roots = [
      this.env.ProgramData ? path.join(this.env.ProgramData, 'Microsoft', 'Windows', 'Start Menu', 'Programs') : '',
      this.env.APPDATA ? path.join(this.env.APPDATA, 'Microsoft', 'Windows', 'Start Menu', 'Programs') : ''
    ].filter(Boolean)

    const entries: OsAppEntry[] = []
    const seen = new Set<string>()
    for (const root of roots) {
      const files = await walkFilesByExt(root, '.lnk', 4)
      for (const filePath of files) {
        const base = path.basename(filePath, path.extname(filePath))
        const norm = normalizeAppText(base)
        if (!norm || norm.includes('uninstall') || norm.includes('удалить') || seen.has(norm)) continue
        seen.add(norm)
        const rule = findMatchingAliasRule(norm)
        entries.push({
          id: `lnk:${norm}`,
          name: base,
          normalizedName: norm,
          aliases: rule ? [...rule.aliases] : [norm],
          launchType: 'path',
          target: filePath,
          source: 'shortcut'
        })
      }
    }
    return entries
  }

  private async scanWindowsRegistryAppPaths(): Promise<OsAppEntry[]> {
    const roots = [
      'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\App Paths',
      'HKLM\\Software\\Microsoft\\Windows\\CurrentVersion\\App Paths'
    ]
    const entries: OsAppEntry[] = []
    const seen = new Set<string>()

    for (const regRoot of roots) {
      try {
        const { stdout } = await this.execFile('reg', ['query', regRoot, '/s'], 2500)
        let currentKey = ''
        for (const rawLine of stdout.split(/\r?\n/)) {
          const line = rawLine.trim()
          if (!line) continue
          if (line.startsWith('HKEY_')) {
            currentKey = line
            continue
          }
          if (!currentKey) continue
          const match = /^\(Default\)\s+REG_(?:SZ|EXPAND_SZ)\s+(.+)$/i.exec(line)
          if (!match) continue
          const exePath = extractExecutableFromCommandLine(match[1])
          if (!exePath) continue
          const keyName = path.basename(currentKey)
          const norm = normalizeAppText(keyName)
          if (!norm || seen.has(norm)) continue
          seen.add(norm)
          const rule = findMatchingAliasRule(norm)
          entries.push({
            id: `reg:${norm}`,
            name: rule?.name ?? keyName.replace(/\.exe$/i, ''),
            normalizedName: norm,
            aliases: rule ? [...rule.aliases] : [norm],
            launchType: 'path',
            target: exePath,
            source: 'registry'
          })
        }
      } catch {
        // Ignore missing/inaccessible registry hive
      }
    }
    return entries
  }

  private async resolveWindowsDefaultBrowserExe(): Promise<string | null> {
    try {
      const userChoice = await this.execFile(
        'reg',
        [
          'query',
          'HKCU\\Software\\Microsoft\\Windows\\Shell\\Associations\\UrlAssociations\\https\\UserChoice',
          '/v',
          'ProgId'
        ],
        1500
      )
      const progMatch = /ProgId\s+REG_SZ\s+([^\r\n]+)/i.exec(userChoice.stdout)
      const progId = progMatch?.[1]?.trim()
      if (!progId) return null

      for (const commandKey of [
        `HKCU\\Software\\Classes\\${progId}\\shell\\open\\command`,
        `HKLM\\Software\\Classes\\${progId}\\shell\\open\\command`
      ]) {
        try {
          const cmdRes = await this.execFile('reg', ['query', commandKey, '/ve'], 1500)
          const valMatch = /\(Default\)\s+REG_(?:SZ|EXPAND_SZ)\s+(.+)$/im.exec(cmdRes.stdout)
          if (!valMatch) continue
          const exe = extractExecutableFromCommandLine(valMatch[1])
          if (exe && (await pathExists(exe))) {
            return exe
          }
        } catch {
          // Try next hive
        }
      }
    } catch {
      // Ignore registry lookup failures
    }
    return null
  }

  private async scanMacApplications(): Promise<OsAppEntry[]> {
    const dirs = ['/Applications', path.join(this.homeDir, 'Applications')]
    const entries: OsAppEntry[] = []
    const seen = new Set<string>()
    for (const dir of dirs) {
      let items
      try {
        items = await fs.readdir(dir, { withFileTypes: true })
      } catch {
        continue
      }
      for (const item of items) {
        if (!item.name.endsWith('.app')) continue
        const appName = item.name.slice(0, -4)
        const norm = normalizeAppText(appName)
        if (!norm || seen.has(norm)) continue
        seen.add(norm)
        const rule = findMatchingAliasRule(norm)
        entries.push({
          id: `mac:${norm}`,
          name: appName,
          normalizedName: norm,
          aliases: rule ? [...rule.aliases] : [norm],
          launchType: 'path',
          target: path.join(dir, item.name),
          source: 'mac_app'
        })
      }
    }
    return entries
  }

  private async scanLinuxDesktopFiles(): Promise<OsAppEntry[]> {
    const dirs = [
      '/usr/share/applications',
      path.join(this.homeDir, '.local', 'share', 'applications')
    ]
    const entries: OsAppEntry[] = []
    const seen = new Set<string>()
    for (const dir of dirs) {
      const files = await walkFilesByExt(dir, '.desktop', 2)
      for (const filePath of files) {
        try {
          const raw = await fs.readFile(filePath, 'utf8')
          const parsed = parseIniDesktopFile(raw)
          if (parsed.noDisplay || !parsed.name || !parsed.exec) continue
          const norm = normalizeAppText(parsed.name)
          if (!norm || seen.has(norm)) continue
          seen.add(norm)
          const cleanedExec = parsed.exec.replace(/%[a-zA-Z]/g, '').trim()
          const tokens = cleanedExec.split(/\s+/).filter(Boolean)
          if (!tokens.length) continue
          const rule = findMatchingAliasRule(norm)
          entries.push({
            id: `desktop:${norm}`,
            name: parsed.name,
            normalizedName: norm,
            aliases: rule ? [...rule.aliases] : [norm],
            launchType: 'command',
            target: tokens[0],
            args: tokens.slice(1),
            source: 'desktop'
          })
        } catch {
          // Ignore malformed .desktop entry
        }
      }
    }
    return entries
  }
}
