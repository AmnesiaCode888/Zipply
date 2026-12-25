import type { ChildProcess } from 'child_process'
import * as fs from 'fs/promises'
import * as path from 'path'
import { fileURLToPath, pathToFileURL } from 'url'

export type LspAnalysisResult = {
  items?: Array<Record<string, unknown>>
  truncated?: boolean
  error?: string
}

export interface LspPreparedCleanup {
  cleanup?: () => Promise<void>
}

export function isPathInsideRoot(rootReal: string, candidate: string): boolean {
  const base = process.platform === 'win32' ? rootReal.toLowerCase() : rootReal
  const target = process.platform === 'win32' ? candidate.toLowerCase() : candidate
  const rel = path.relative(base, target)
  return rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel)
}

async function resolveVirtualPathWithAncestor(rawPath: string): Promise<string> {
  const absPath = path.resolve(rawPath)
  const suffixParts: string[] = []
  let current = absPath
  while (true) {
    try {
      const real = await fs.realpath(current)
      return suffixParts.length > 0 ? path.join(real, ...suffixParts.reverse()) : real
    } catch {
      const parent = path.dirname(current)
      if (parent === current) {
        return absPath
      }
      suffixParts.push(path.basename(current))
      current = parent
    }
  }
}

export async function resolveWorkspaceAnalysisTarget(
  rawPath: string,
  root: string,
  allowVirtualPath: boolean
): Promise<{ rootReal: string; targetPath: string } | { error: string }> {
  let rootReal: string
  try {
    rootReal = await fs.realpath(root)
  } catch (err) {
    return { error: `Не удалось прочитать файл: ${err instanceof Error ? err.message : String(err)}` }
  }

  let targetPath: string
  try {
    targetPath = await fs.realpath(rawPath)
  } catch (err) {
    if (!allowVirtualPath) {
      return { error: `Не удалось прочитать файл: ${err instanceof Error ? err.message : String(err)}` }
    }
    const candidate = path.isAbsolute(rawPath) ? rawPath : path.resolve(rootReal, rawPath)
    targetPath = await resolveVirtualPathWithAncestor(candidate)
  }

  if (!isPathInsideRoot(rootReal, targetPath)) {
    return { error: 'Файл находится вне рабочей папки.' }
  }
  return { rootReal, targetPath }
}

export async function mapLspLocations(value: unknown, rootReal: string): Promise<LspAnalysisResult> {
  const raw = Array.isArray(value) ? value : value ? [value] : []
  const items: Array<Record<string, unknown>> = []
  for (const entry of raw.slice(0, 1000) as Array<Record<string, any>>) {
    try {
      const targetUri = entry?.uri || entry?.targetUri
      const range = entry?.range || entry?.targetSelectionRange
      if (
        typeof targetUri !== 'string' ||
        !Number.isInteger(range?.start?.line) ||
        !Number.isInteger(range?.start?.character) ||
        range.start.line < 0 ||
        range.start.character < 0
      ) {
        continue
      }
      const file = await fs.realpath(fileURLToPath(targetUri))
      if (!isPathInsideRoot(rootReal, file)) continue
      const rel = path.relative(rootReal, file)
      items.push({ path: rel.replace(/\\/g, '/'), line: range.start.line + 1, column: range.start.character + 1 })
    } catch {
      /* Ignore external, invalid, or missing locations. */
    }
  }
  return { items: items.slice(0, 100), truncated: raw.length > 100 }
}

export function mapLspDiagnostics(
  diagnostics: unknown[],
  rootReal: string,
  targetPath: string,
  fallbackCode: string
): LspAnalysisResult {
  const relPath = path.relative(rootReal, targetPath).replace(/\\/g, '/')
  const items = diagnostics
    .slice(0, 100)
    .filter((d: any) => d?.range?.start && typeof d.message === 'string')
    .map((d: any) => ({
      path: relPath,
      line: d.range.start.line + 1,
      column: d.range.start.character + 1,
      endLine: (d.range.end?.line ?? d.range.start.line) + 1,
      endColumn: (d.range.end?.character ?? d.range.start.character + 1) + 1,
      category: d.severity === 1 ? 'Error' : 'Warning',
      code: d.code || d.source || fallbackCode,
      message: d.message
    }))
  return { items, truncated: diagnostics.length > 100 }
}

export interface LspSessionHelpers {
  send: (message: object) => void
  call: (method: string, params: unknown, callback: (message: any) => void) => void
  notify: (method: string, params: unknown) => void
  finish: (result: LspAnalysisResult) => void
  isDone: () => boolean
}

export interface RunLspSessionOptions {
  child: ChildProcess
  prepared?: LspPreparedCleanup
  rootReal: string
  targetPath: string
  timeoutMs?: number
  timeoutMessage: string
  serverLabel: string
  signal?: AbortSignal
  initializeParams: unknown
  emptyConfigValue?: unknown
  onInitializeResult?: (response: any, helpers: LspSessionHelpers) => void
  onPublishDiagnostics?: (diagnostics: unknown[], helpers: LspSessionHelpers) => void
  start?: (helpers: LspSessionHelpers) => void
}

export function runLspSession(options: RunLspSessionOptions): Promise<LspAnalysisResult> {
  const {
    child,
    prepared,
    rootReal,
    targetPath,
    timeoutMs = 20000,
    timeoutMessage,
    serverLabel,
    signal,
    emptyConfigValue = null
  } = options

  return new Promise((resolve) => {
    let done = false
    let buffer = Buffer.alloc(0)
    let id = 0
    const pending = new Map<number, (message: any) => void>()

    const finish = (result: LspAnalysisResult): void => {
      if (done) return
      done = true
      clearTimeout(timer)
      signal?.removeEventListener('abort', cancel)
      try {
        child.stdin?.destroy()
      } catch {
        /* ignore */
      }
      const finalize = (res: LspAnalysisResult): void => {
        void (prepared?.cleanup ? prepared.cleanup().catch(() => {}) : Promise.resolve()).finally(() => resolve(res))
      }
      if (child.exitCode !== null || child.signalCode !== null) {
        finalize(result)
        return
      }
      let resolved = false
      const complete = (): void => {
        if (!resolved) {
          resolved = true
          clearTimeout(cleanupTimer)
          finalize(result)
        }
      }
      const cleanupTimer = setTimeout(complete, 2000)
      child.once('close', complete)
      try {
        if (!child.kill()) complete()
      } catch {
        complete()
      }
    }

    const cancel = (): void => finish({ error: 'Анализ отменён.' })
    const timer = setTimeout(() => finish({ error: timeoutMessage }), timeoutMs)
    const onPipeError = (error: Error): void => finish({ error: `Ошибка связи с ${serverLabel}: ${error.message}` })
    child.stdin?.on('error', onPipeError)
    child.stdout?.on('error', onPipeError)
    child.stderr?.on('error', onPipeError)
    child.on('error', (error) => finish({ error: `Не удалось запустить ${serverLabel}: ${error.message}` }))
    signal?.addEventListener('abort', cancel, { once: true })
    if (signal?.aborted) {
      cancel()
      return
    }

    const send = (message: object): void => {
      if (done || !child.stdin || child.stdin.destroyed) return
      const json = JSON.stringify(message)
      child.stdin.write(`Content-Length: ${Buffer.byteLength(json)}\r\n\r\n${json}`)
    }
    const call = (method: string, params: unknown, callback: (message: any) => void): void => {
      const current = ++id
      pending.set(current, callback)
      send({ jsonrpc: '2.0', id: current, method, params })
    }
    const notify = (method: string, params: unknown): void => {
      send({ jsonrpc: '2.0', method, params })
    }

    const helpers: LspSessionHelpers = {
      send,
      call,
      notify,
      finish,
      isDone: () => done
    }

    child.stdout?.on('data', (chunk: Buffer) => {
      buffer = Buffer.concat([buffer, chunk])
      if (buffer.length > 8 * 1024 * 1024) {
        finish({ error: `Ответ ${serverLabel} превышает лимит.` })
        return
      }
      while (!done) {
        const end = buffer.indexOf('\r\n\r\n')
        if (end < 0) break
        const header = buffer.subarray(0, end).toString('ascii')
        const match = /(?:^|\r\n)content-length:\s*(\d+)\s*(?:\r\n|$)/i.exec(header)
        if (!match) {
          finish({ error: `Некорректный ответ ${serverLabel}.` })
          return
        }
        const length = Number(match[1])
        if (length > 8 * 1024 * 1024) {
          finish({ error: `Ответ ${serverLabel} превышает лимит.` })
          return
        }
        if (buffer.length < end + 4 + length) break
        let message: any
        try {
          message = JSON.parse(buffer.subarray(end + 4, end + 4 + length).toString('utf8'))
        } catch {
          finish({ error: `Некорректный JSON ${serverLabel}.` })
          return
        }
        buffer = buffer.subarray(end + 4 + length)

        if (!message || typeof message !== 'object' || Array.isArray(message)) {
          finish({ error: `Некорректный ответ ${serverLabel}.` })
          return
        }
        if (message.id !== undefined && message.method) {
          if (message.method === 'workspace/configuration') {
            const items = Array.isArray(message.params?.items) ? message.params.items : []
            send({ jsonrpc: '2.0', id: message.id, result: items.map(() => emptyConfigValue) })
          } else if (message.method === 'workspace/workspaceFolders') {
            send({
              jsonrpc: '2.0',
              id: message.id,
              result: [{ uri: pathToFileURL(rootReal).href, name: path.basename(rootReal) }]
            })
          } else {
            send({ jsonrpc: '2.0', id: message.id, error: { code: -32601, message: 'Method not supported' } })
          }
          continue
        }
        if (message.id !== undefined) {
          const handler = pending.get(message.id)
          pending.delete(message.id)
          handler?.(message)
          continue
        }
        let sameFile = false
        if (typeof message.params?.uri === 'string') {
          try {
            const received = path.resolve(fileURLToPath(message.params.uri))
            const expected = path.resolve(targetPath)
            sameFile = process.platform === 'win32'
              ? received.toLowerCase() === expected.toLowerCase()
              : received === expected
          } catch {
            /* Ignore malformed URIs. */
          }
        }
        if (message.method === 'textDocument/publishDiagnostics' && sameFile) {
          options.onPublishDiagnostics?.(
            Array.isArray(message.params?.diagnostics) ? message.params.diagnostics : [],
            helpers
          )
        }
      }
    })

    child.stderr?.resume()
    child.on('exit', (code) => finish({ error: `Сервер ${serverLabel} завершился с кодом ${code}.` }))

    if (options.start) {
      options.start(helpers)
      return
    }

    call('initialize', options.initializeParams, (response) => {
      options.onInitializeResult?.(response, helpers)
    })
  })
}
