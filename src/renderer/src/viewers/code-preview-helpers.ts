import hljs from 'highlight.js/lib/common'
import { resolveTargetFileIcon } from '../file-icons'

export const HIGHLIGHT_CHAR_LIMIT = 60_000

const HLJS_EXTENSION_MAP: Record<string, string> = {
  ts: 'typescript',
  mts: 'typescript',
  cts: 'typescript',
  tsx: 'typescript',
  js: 'javascript',
  mjs: 'javascript',
  cjs: 'javascript',
  jsx: 'javascript',
  py: 'python',
  pyi: 'python',
  pyw: 'python',
  json: 'json',
  jsonc: 'json',
  json5: 'json',
  md: 'markdown',
  mdx: 'markdown',
  markdown: 'markdown',
  yml: 'yaml',
  yaml: 'yaml',
  html: 'xml',
  htm: 'xml',
  xml: 'xml',
  svg: 'xml',
  vue: 'xml',
  svelte: 'xml',
  css: 'css',
  scss: 'scss',
  less: 'less',
  sh: 'bash',
  bash: 'bash',
  zsh: 'bash',
  ps1: 'powershell',
  psm1: 'powershell',
  psd1: 'powershell',
  bat: 'dos',
  cmd: 'dos',
  sql: 'sql',
  rs: 'rust',
  go: 'go',
  c: 'c',
  h: 'c',
  cpp: 'cpp',
  cc: 'cpp',
  cxx: 'cpp',
  hpp: 'cpp',
  cs: 'csharp',
  java: 'java',
  kt: 'kotlin',
  rb: 'ruby',
  php: 'php',
  swift: 'swift',
  lua: 'lua',
  toml: 'ini',
  ini: 'ini',
  cfg: 'ini',
  conf: 'ini',
  env: 'ini',
  diff: 'diff',
  patch: 'diff'
}

export function renderPathBadgeIcon(target: string, fallbackClass = 'icon-document'): HTMLElement {
  const resolved = resolveTargetFileIcon(target, fallbackClass)
  if (resolved?.url) {
    const img = document.createElement('img')
    img.className = 'ws-file-icon'
    img.src = resolved.url
    img.alt = ''
    img.draggable = false
    return img
  }
  const span = document.createElement('span')
  span.className = `ui-icon pack-icon ws-file-icon-pack ${resolved?.fallbackClass || fallbackClass}`
  span.ariaHidden = 'true'
  return span
}

export function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
}

export function resolveHljsLanguage(filePath: string): string | undefined {
  const base = filePath.split(/[\\/]/u).pop()?.toLowerCase() || ''
  if (base === 'dockerfile') return hljs.getLanguage('dockerfile') ? 'dockerfile' : undefined
  if (base === 'makefile') return hljs.getLanguage('makefile') ? 'makefile' : undefined
  if (base.startsWith('.env')) return hljs.getLanguage('ini') ? 'ini' : undefined
  const dot = base.lastIndexOf('.')
  if (dot <= 0 || dot >= base.length - 1) return undefined
  const ext = base.slice(dot + 1)
  const candidate = HLJS_EXTENSION_MAP[ext] ?? ext
  return hljs.getLanguage(candidate) ? candidate : undefined
}

export function renderCodePreviewGrid(filePath: string, text: string): {
  grid: HTMLDivElement
  gutter: HTMLDivElement
  pre: HTMLPreElement
  code: HTMLElement
  lineCount: number
} {
  const lines = text.split('\n')
  const grid = document.createElement('div')
  grid.className = 'ws-code-view'

  const gutter = document.createElement('div')
  gutter.className = 'ws-code-gutter'
  gutter.ariaHidden = 'true'
  gutter.textContent = lines.map((_, idx) => String(idx + 1)).join('\n')

  const pre = document.createElement('pre')
  pre.className = 'ws-code-pre'
  const code = document.createElement('code')
  const lang = resolveHljsLanguage(filePath)
  if (lang && text.length <= HIGHLIGHT_CHAR_LIMIT) {
    try {
      code.innerHTML = hljs.highlight(text, { language: lang, ignoreIllegals: true }).value
    } catch {
      code.textContent = text
    }
  } else {
    code.textContent = text
  }
  pre.append(code)
  grid.append(gutter, pre)
  return { grid, gutter, pre, code, lineCount: lines.length }
}
