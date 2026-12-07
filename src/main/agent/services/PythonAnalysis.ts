import { spawn } from 'child_process'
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

export interface PythonRequest {
  operation: 'definition' | 'references' | 'diagnostics'
  path: string
  line?: number
  column?: number
  sourceText?: string
  sandbox?: SandboxPolicy
}

/** Each request has its own bundled server and is terminated on completion. */
export async function analyzePython(request: PythonRequest, root: string, signal?: AbortSignal): Promise<LspAnalysisResult> {
  if (signal?.aborted) return { error: 'Анализ отменён.' }
  const targetInfo = await resolveWorkspaceAnalysisTarget(request.path, root, request.sourceText !== undefined)
  if ('error' in targetInfo) return { error: targetInfo.error }
  const { rootReal, targetPath } = targetInfo

  let serverPath: string
  try { serverPath = require.resolve('pyright/langserver.index.js') }
  catch { return { error: 'Анализ Python недоступен: пакет pyright не установлен.' } }

  let source: string
  try { source = request.sourceText ?? await fs.readFile(targetPath, 'utf8') }
  catch (error) { return { error: `Не удалось прочитать файл: ${error instanceof Error ? error.message : String(error)}` } }
  if (signal?.aborted) return { error: 'Анализ отменён.' }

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

  const uri = pathToFileURL(targetPath).href
  const policy: SandboxPolicy = request.sandbox ?? { profile: 'read-only', network: 'off', writableRoots: [] }
  let prepared: Awaited<ReturnType<typeof processSandbox.prepareSpawn>>
  try {
    prepared = await processSandbox.prepareSpawn({
      shell: process.execPath,
      args: [serverPath, '--stdio'],
      cwd: rootReal,
      workspaceRoot: rootReal,
      env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' } as Record<string, string>,
      policy
    })
  } catch (err) {
    return { error: `Не удалось изолировать анализатор Python: ${err instanceof Error ? err.message : String(err)}` }
  }
  if (signal?.aborted) {
    await prepared.cleanup?.().catch(() => {})
    return { error: 'Анализ отменён.' }
  }

  const child = spawn(prepared.command, prepared.args, {
    cwd: prepared.cwd,
    windowsHide: true,
    env: prepared.env,
    stdio: ['pipe', 'pipe', 'pipe']
  })

  let responseStarted = false
  let requestSent = false
  return runLspSession({
    child,
    prepared,
    rootReal,
    targetPath,
    timeoutMessage: 'Превышено время анализа Python (20 секунд).',
    serverLabel: 'анализатора Python',
    signal,
    emptyConfigValue: {},
    initializeParams: {
      processId: process.pid,
      rootUri: pathToFileURL(rootReal).href,
      workspaceFolders: [{ uri: pathToFileURL(rootReal).href, name: path.basename(rootReal) }],
      capabilities: { workspace: { workspaceFolders: true } },
      initializationOptions: {}
    },
    onInitializeResult: (message, helpers) => {
      if (message.error) {
        helpers.finish({ error: `Ошибка запуска анализатора Python: ${message.error.message}` })
        return
      }
      helpers.notify('initialized', {})
      responseStarted = true
      helpers.notify('textDocument/didOpen', { textDocument: { uri, languageId: 'python', version: 1, text: source } })
    },
    onPublishDiagnostics: (diagnostics, helpers) => {
      if (!responseStarted) return
      if (request.operation !== 'diagnostics') {
        if (requestSent || helpers.isDone()) return
        requestSent = true
        const method = request.operation === 'definition' ? 'textDocument/definition' : 'textDocument/references'
        helpers.call(
          method,
          {
            textDocument: { uri },
            position: { line: request.line! - 1, character: request.column! - 1 },
            ...(request.operation === 'references' ? { context: { includeDeclaration: true } } : {})
          },
          (answer) => {
            if (answer.error) helpers.finish({ error: `Ошибка анализа Python: ${answer.error.message}` })
            else void mapLspLocations(answer.result, rootReal).then((res) => helpers.finish(res))
          }
        )
        return
      }
      helpers.finish(mapLspDiagnostics(diagnostics, rootReal, targetPath, 'pyright'))
    }
  })
}
