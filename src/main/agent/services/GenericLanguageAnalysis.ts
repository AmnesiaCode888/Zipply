import { spawn, ChildProcessWithoutNullStreams } from 'child_process'
import * as fs from 'fs/promises'
import * as path from 'path'
import { pathToFileURL } from 'url'
import type { SandboxPolicy } from '../../../shared/sandbox'
import { processSandbox } from './ProcessSandbox'
import {
  mapLspDiagnostics,
  mapLspLocations,
  resolveWorkspaceAnalysisTarget,
  runLspSession,
  type LspAnalysisResult
} from './LspClient'

export interface GenericRequest {
  operation: 'definition' | 'references' | 'diagnostics'
  path: string
  line?: number
  column?: number
  sourceText?: string
  sandbox?: SandboxPolicy
}
export interface LanguageServer { executable: string; args: string[]; languageId: string; name: string }
type Launcher = (server: LanguageServer, root: string) => ChildProcessWithoutNullStreams

// Only these fixed commands and arguments may be selected. The caller chooses the
// file; neither a model nor a workspace file can supply an executable or args.
const languages: Record<string, { command: string; args: string[]; id: string }> = {
  '.c': { command: 'clangd', args: ['--background-index=false'], id: 'c' },
  '.h': { command: 'clangd', args: ['--background-index=false'], id: 'c' },
  '.cc': { command: 'clangd', args: ['--background-index=false'], id: 'cpp' },
  '.cpp': { command: 'clangd', args: ['--background-index=false'], id: 'cpp' },
  '.cxx': { command: 'clangd', args: ['--background-index=false'], id: 'cpp' },
  '.hpp': { command: 'clangd', args: ['--background-index=false'], id: 'cpp' },
  '.hh': { command: 'clangd', args: ['--background-index=false'], id: 'cpp' },
  '.hxx': { command: 'clangd', args: ['--background-index=false'], id: 'cpp' },
  '.cs': { command: 'csharp-ls', args: [], id: 'csharp' },
  '.go': { command: 'gopls', args: ['serve'], id: 'go' },
  '.rs': { command: 'rust-analyzer', args: [], id: 'rust' },
  '.lua': { command: 'lua-language-server', args: [], id: 'lua' },
  '.java': { command: 'jdtls', args: [], id: 'java' },
  '.html': { command: 'vscode-html-language-server', args: ['--stdio'], id: 'html' },
  '.css': { command: 'vscode-css-language-server', args: ['--stdio'], id: 'css' },
  '.scss': { command: 'vscode-css-language-server', args: ['--stdio'], id: 'scss' },
  '.yml': { command: 'yaml-language-server', args: ['--stdio'], id: 'yaml' },
  '.yaml': { command: 'yaml-language-server', args: ['--stdio'], id: 'yaml' },
  '.sh': { command: 'bash-language-server', args: ['start'], id: 'shellscript' },
  '.bash': { command: 'bash-language-server', args: ['start'], id: 'shellscript' },
  '.toml': { command: 'taplo', args: ['lsp', 'stdio'], id: 'toml' },
  '.php': { command: 'phpactor', args: ['language-server'], id: 'php' },
  '.kt': { command: 'kotlin-language-server', args: [], id: 'kotlin' },
  '.swift': { command: 'sourcekit-lsp', args: [], id: 'swift' }
}

export function hasLanguageServer(file: string): boolean { return Boolean(languages[path.extname(file).toLowerCase()]) }
export function languageServerName(file: string): string | undefined { return languages[path.extname(file).toLowerCase()]?.command }

export async function detectLanguageServer(file: string, searchPath = process.env.PATH || ''): Promise<LanguageServer | undefined> {
  const config = languages[path.extname(file).toLowerCase()]
  if (!config) return undefined
  // Ignore relative/empty PATH entries, including the current working directory.
  for (const dir of searchPath.split(path.delimiter)) {
    if (!dir || !path.isAbsolute(dir)) continue
    const candidate = path.join(dir, config.command + (process.platform === 'win32' ? '.exe' : ''))
    try {
      const real = await fs.realpath(candidate)
      if (!(await fs.stat(real)).isFile()) continue
      if (process.platform !== 'win32') await fs.access(real, 1)
      return { executable: real, args: [...config.args], languageId: config.id, name: config.command }
    } catch { /* Try the next PATH entry. */ }
  }
  return undefined
}

/** Launch only after the caller has obtained approval for the trusted server and workspace. */
export async function analyzeGeneric(
  request: GenericRequest,
  root: string,
  server: LanguageServer,
  signal?: AbortSignal,
  launcher?: Launcher
): Promise<LspAnalysisResult> {
  if (signal?.aborted) return { error: 'Анализ отменён.' }
  const targetInfo = await resolveWorkspaceAnalysisTarget(request.path, root, false)
  if ('error' in targetInfo) return { error: targetInfo.error }
  const { rootReal, targetPath: target } = targetInfo

  let source: string
  try {
    source = request.sourceText ?? await fs.readFile(target, 'utf8')
  } catch (e) {
    return { error: `Не удалось прочитать файл: ${e instanceof Error ? e.message : String(e)}` }
  }
  if (signal?.aborted) return { error: 'Анализ отменён.' }
  if (!['diagnostics', 'definition', 'references'].includes(request.operation)) return { error: 'Операция не поддерживается.' }

  const lines = source.split(/\r?\n/)
  if (
    request.operation !== 'diagnostics' &&
    (!Number.isInteger(request.line) ||
      !Number.isInteger(request.column) ||
      request.line! < 1 ||
      request.column! < 1 ||
      request.line! > lines.length ||
      request.column! > lines[request.line! - 1].length + 1)
  ) {
    return { error: 'Координаты за пределами файла.' }
  }

  const uri = pathToFileURL(target).href
  const policy: SandboxPolicy = request.sandbox ?? { profile: 'read-only', network: 'off', writableRoots: [] }
  let prepared: Awaited<ReturnType<typeof processSandbox.prepareSpawn>> | undefined
  if (!launcher) {
    try {
      prepared = await processSandbox.prepareSpawn({
        shell: server.executable,
        args: server.args,
        cwd: rootReal,
        workspaceRoot: rootReal,
        env: { ...process.env } as Record<string, string>,
        policy
      })
    } catch (e) {
      return { error: `Не удалось изолировать ${server.name}: ${e instanceof Error ? e.message : String(e)}` }
    }
    if (signal?.aborted) {
      await prepared.cleanup?.().catch(() => {})
      return { error: 'Анализ отменён.' }
    }
  }

  let child: ChildProcessWithoutNullStreams
  try {
    child = launcher
      ? launcher(server, rootReal)
      : spawn(prepared!.command, prepared!.args, { cwd: prepared!.cwd, env: prepared!.env, windowsHide: true, stdio: 'pipe', shell: false })
  } catch (e) {
    await prepared?.cleanup?.().catch(() => {})
    return { error: `Не удалось запустить ${server.name}: ${e instanceof Error ? e.message : String(e)}` }
  }

  let opened = false
  return runLspSession({
    child,
    prepared,
    rootReal,
    targetPath: target,
    timeoutMessage: `Превышено время анализа ${server.name}; результат не получен.`,
    serverLabel: server.name,
    signal,
    emptyConfigValue: null,
    initializeParams: {
      processId: process.pid,
      rootUri: pathToFileURL(rootReal).href,
      workspaceFolders: [{ uri: pathToFileURL(rootReal).href, name: path.basename(rootReal) }],
      capabilities: { general: { positionEncodings: ['utf-16'] }, workspace: { workspaceFolders: true } }
    },
    onInitializeResult: (response, helpers) => {
      if (response.error) {
        helpers.finish({ error: `Ошибка инициализации ${server.name}: ${response.error.message}` })
        return
      }
      const caps = response.result?.capabilities || {}
      if (caps.positionEncoding && caps.positionEncoding !== 'utf-16') {
        helpers.finish({ error: 'Сервер не поддерживает позиции UTF-16.' })
        return
      }
      if (
        (request.operation === 'definition' && !caps.definitionProvider) ||
        (request.operation === 'references' && !caps.referencesProvider)
      ) {
        helpers.finish({ error: 'Сервер не поддерживает эту операцию.' })
        return
      }
      helpers.notify('initialized', {})
      opened = true
      helpers.notify('textDocument/didOpen', { textDocument: { uri, languageId: server.languageId, version: 1, text: source } })
      if (request.operation !== 'diagnostics') {
        helpers.call(
          request.operation === 'definition' ? 'textDocument/definition' : 'textDocument/references',
          {
            textDocument: { uri },
            position: { line: request.line! - 1, character: request.column! - 1 },
            ...(request.operation === 'references' ? { context: { includeDeclaration: true } } : {})
          },
          (answer) => {
            if (answer.error) helpers.finish({ error: `Ошибка ${server.name}: ${answer.error.message}` })
            else void mapLspLocations(answer.result, rootReal).then((res) => helpers.finish(res))
          }
        )
      }
    },
    onPublishDiagnostics: (diagnostics, helpers) => {
      if (!opened || request.operation !== 'diagnostics') return
      helpers.finish(mapLspDiagnostics(diagnostics, rootReal, target, server.name))
    }
  })
}
