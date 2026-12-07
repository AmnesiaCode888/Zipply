const languageIcons = import.meta.glob<string>('./assets/language-icons/*.svg', {
  eager: true,
  import: 'default',
  query: '?url'
})

const pluginIcons = import.meta.glob<string>('./assets/plugin-icons/*.svg', {
  eager: true,
  import: 'default',
  query: '?url'
})

const fileTypeIcons = import.meta.glob<string>('./assets/file-type-icons/*.svg', {
  eager: true,
  import: 'default',
  query: '?url'
})

const FILE_TYPE_ICON_MAP = new Map<string, string>(Object.entries({
  csv: 'csv',
  tsv: 'csv',
  xlsx: 'xlsx',
  xlsm: 'xlsx',
  ods: 'xlsx',
  docx: 'docx',
  doc: 'docx',
  odt: 'docx',
  rtf: 'docx',
  pptx: 'pptx',
  zip: 'zip',
  mp3: 'audio',
  wav: 'audio',
  ogg: 'audio',
  flac: 'audio',
  m4a: 'audio',
  aac: 'audio',
  opus: 'audio',
  weba: 'audio',
  ipynb: 'ipynb'
}))

export const languageAliases = new Map(Object.entries({
  js: 'javascript',
  mjs: 'javascript',
  cjs: 'javascript',
  ts: 'typescript',
  mts: 'typescript',
  cts: 'typescript',
  py: 'python',
  pyi: 'python',
  pyw: 'python',
  ipynb: 'python',
  rs: 'rust',
  golang: 'go',
  yml: 'yaml',
  md: 'markdown',
  mdx: 'markdown',
  htm: 'html',
  xml: 'html',
  svg: 'html',
  'c++': 'cpp',
  cc: 'cpp',
  cxx: 'cpp',
  h: 'c',
  hpp: 'cpp',
  hxx: 'cpp',
  cs: 'csharp',
  'c#': 'csharp',
  jsonc: 'json',
  json5: 'json',
  scss: 'css',
  less: 'css',
  jsx: 'react',
  tsx: 'react',
  ps1: 'powershell',
  psm1: 'powershell',
  psd1: 'powershell',
  pwsh: 'powershell',
  bash: 'console',
  sh: 'console',
  shell: 'console',
  zsh: 'console',
  fish: 'console',
  bat: 'console',
  cmd: 'console',
  sql: 'database',
  postgres: 'database',
  mysql: 'database',
  sqlite: 'database',
  sqlite3: 'database',
  db: 'database',
  s3db: 'database',
  db3: 'database',
  dockerfile: 'docker',
  diff: 'git',
  patch: 'git'
}))

export const languageLabels = new Map(Object.entries({
  javascript: 'JavaScript',
  typescript: 'TypeScript',
  python: 'Python',
  rust: 'Rust',
  go: 'Go',
  yaml: 'YAML',
  markdown: 'Markdown',
  html: 'HTML',
  xml: 'XML',
  svg: 'SVG',
  c: 'C',
  cpp: 'C++',
  csharp: 'C#',
  json: 'JSON',
  jsonc: 'JSONC',
  json5: 'JSON5',
  css: 'CSS',
  scss: 'SCSS',
  jsx: 'JSX',
  tsx: 'TSX',
  powershell: 'PowerShell',
  bash: 'Bash',
  sh: 'Shell',
  shell: 'Shell',
  zsh: 'Zsh',
  sql: 'SQL',
  postgres: 'PostgreSQL',
  mysql: 'MySQL',
  sqlite: 'SQLite',
  docker: 'Docker',
  java: 'Java',
  php: 'PHP',
  ruby: 'Ruby',
  swift: 'Swift',
  lua: 'Lua',
  diff: 'Diff'
}))

const specialFilenameIcons = new Map(Object.entries({
  dockerfile: 'docker',
  'docker-compose.yml': 'docker',
  'docker-compose.yaml': 'docker',
  '.gitignore': 'git',
  '.gitattributes': 'git',
  '.gitmodules': 'git',
  'package.json': 'json',
  'package-lock.json': 'json',
  'tsconfig.json': 'typescript',
  'requirements.txt': 'python'
}))

export function resolveLanguageIconUrl(language: string): string | undefined {
  const clean = language.trim().toLowerCase()
  if (!clean) return undefined
  const key = languageAliases.get(clean) ?? clean
  return languageIcons[`./assets/language-icons/${key}.svg`]
}

export interface FileBadgeIcon {
  url?: string
  fallbackClass?: string
}

const GENERIC_FILE_EXTENSIONS = new Set([
  'txt', 'log', 'env', 'example', 'toml', 'ini', 'cfg', 'conf', 'lock'
])

export function resolveTargetFileIcon(target: string, toolIconClass?: string): FileBadgeIcon | undefined {
  if (!target || toolIconClass === 'icon-search' || (toolIconClass === 'icon-folder' && !target.includes('→'))) {
    return undefined
  }
  const cleanTarget = target.includes('→') ? target.split('→').pop()!.trim() : target.trim()
  if (!cleanTarget || /[*?\n\r]/u.test(cleanTarget)) return undefined

  const base = cleanTarget.split(/[\\/]/u).pop()?.toLowerCase() || ''
  if (!base || base === '.' || base === '..') return undefined

  const special = specialFilenameIcons.get(base)
  if (special) {
    const url = languageIcons[`./assets/language-icons/${special}.svg`]
    if (url) return { url }
  }

  if (base.startsWith('.env')) {
    return { fallbackClass: 'icon-document' }
  }

  const dotIdx = base.lastIndexOf('.')
  if (dotIdx > 0 && dotIdx < base.length - 1) {
    const ext = base.slice(dotIdx + 1)
    if (ext === 'pdf') {
      const pdfUrl = pluginIcons['./assets/plugin-icons/pdf.svg']
      if (pdfUrl) return { url: pdfUrl }
    }
    const fileTypeKey = FILE_TYPE_ICON_MAP.get(ext)
    if (fileTypeKey) {
      const fileTypeUrl = fileTypeIcons[`./assets/file-type-icons/${fileTypeKey}.svg`]
      if (fileTypeUrl) return { url: fileTypeUrl }
    }
    const langUrl = resolveLanguageIconUrl(ext)
    if (langUrl) return { url: langUrl }
    if (['png', 'jpg', 'jpeg', 'webp', 'gif', 'bmp', 'ico', 'avif'].includes(ext)) {
      return { fallbackClass: 'icon-image' }
    }
    if (GENERIC_FILE_EXTENSIONS.has(ext)) {
      return { fallbackClass: 'icon-document' }
    }
  }

  return undefined
}
