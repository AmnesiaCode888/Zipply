import * as ts from 'typescript'
import type { AgentBase } from '../core/AgentBase'
import type { Blackboard } from '../core/Blackboard'
import { OutputTruncator } from '../core/OutputTruncator'
import { ToolBase, type ToolExecutionPolicy, type ToolParameterDef, type ToolResult } from '../core/ToolBase'
import { ToolExecutor } from '../core/ToolExecutor'

const DEFAULT_TIMEOUT_MS = 5000
const MAX_TIMEOUT_MS = 10000
const MAX_CALLS_PER_SCRIPT = 20
const MAX_SCRIPT_CHARS = 12_000
const MAX_INTERPRETER_STEPS = 50_000
const MAX_CALL_DEPTH = 32
const MAX_LOGS = 200
const ALLOWED_CODE_TOOLS = new Set([
  'read_file',
  'list_dir',
  'find_files',
  'grep_files',
  'code_intel',
  'workspace_diff'
])

const FORBIDDEN_PROPS = new Set([
  '__proto__',
  'constructor',
  'prototype',
  '__defineGetter__',
  '__defineSetter__',
  '__lookupGetter__',
  '__lookupSetter__'
])

const ARRAY_METHODS = new Set([
  'map', 'filter', 'forEach', 'find', 'findIndex', 'some', 'every',
  'reduce', 'reduceRight', 'flatMap', 'flat', 'sort', 'slice', 'concat',
  'join', 'includes', 'indexOf', 'lastIndexOf', 'reverse', 'push', 'pop',
  'shift', 'unshift', 'splice', 'at', 'keys', 'values', 'entries'
])

const STRING_METHODS = new Set([
  'includes', 'indexOf', 'lastIndexOf', 'startsWith', 'endsWith', 'slice',
  'substring', 'substr', 'split', 'trim', 'trimStart', 'trimEnd',
  'toLowerCase', 'toUpperCase', 'replace', 'replaceAll', 'match', 'matchAll',
  'search', 'padStart', 'padEnd', 'repeat', 'charAt', 'charCodeAt', 'at',
  'localeCompare', 'normalize'
])

const NUMBER_METHODS = new Set(['toFixed', 'toString', 'toPrecision'])
const REGEXP_METHODS = new Set(['test', 'exec'])
const REGEXP_PROPS = new Set(['source', 'flags', 'global', 'ignoreCase', 'multiline', 'lastIndex'])
const MAP_METHODS = new Set(['get', 'set', 'has', 'delete', 'clear', 'keys', 'values', 'entries', 'forEach'])
const SET_METHODS = new Set(['add', 'has', 'delete', 'clear', 'keys', 'values', 'entries', 'forEach'])
const DATE_METHODS = new Set([
  'getTime', 'toISOString', 'toJSON', 'toUTCString', 'toString',
  'getFullYear', 'getMonth', 'getDate', 'getDay', 'getHours', 'getMinutes', 'getSeconds'
])

const SCRIPT_FN = Symbol('scriptFn')
const SAFE_CALL = Symbol('safeCall')
const PROMISE_BOX = Symbol('promiseBox')

interface ScriptFunction {
  [SCRIPT_FN]: true
  isAsync: boolean
  call: (args: unknown[], thisArg: unknown) => Promise<unknown>
}

interface SafeCallable {
  [SAFE_CALL]: true
  call: (args: unknown[]) => unknown | Promise<unknown>
}

interface PromiseBox {
  [PROMISE_BOX]: true
  promise: Promise<unknown>
}

type ControlSignal =
  | { kind: 'return'; value: unknown }
  | { kind: 'break' }
  | { kind: 'continue' }

interface EvalResult {
  control?: ControlSignal
}

class Scope {
  private readonly values = new Map<string, unknown>()
  private readonly consts = new Set<string>()
  constructor(private readonly parent?: Scope) {}

  declare(name: string, value: unknown, isConst: boolean): void {
    this.values.set(name, value)
    if (isConst) this.consts.add(name)
    else this.consts.delete(name)
  }

  get(name: string): unknown {
    if (this.values.has(name)) return this.values.get(name)
    if (this.parent) return this.parent.get(name)
    return undefined
  }

  has(name: string): boolean {
    if (this.values.has(name)) return true
    return this.parent ? this.parent.has(name) : false
  }

  assign(name: string, value: unknown): void {
    if (this.values.has(name)) {
      if (this.consts.has(name)) {
        throw new Error(`Assignment to constant variable '${name}'.`)
      }
      this.values.set(name, value)
      return
    }
    if (this.parent?.has(name)) {
      this.parent.assign(name, value)
      return
    }
    throw new Error(`ReferenceError: ${name} is not defined`)
  }
}

function isScriptFunction(v: unknown): v is ScriptFunction {
  return typeof v === 'object' && v !== null && SCRIPT_FN in v
}

function isSafeCallable(v: unknown): v is SafeCallable {
  return typeof v === 'object' && v !== null && SAFE_CALL in v
}

function isPromiseBox(v: unknown): v is PromiseBox {
  return typeof v === 'object' && v !== null && PROMISE_BOX in v
}

function wrapPromise(promise: Promise<unknown>): PromiseBox {
  // Prevent unhandled rejection warnings when a script times out or drops a promise.
  promise.catch(() => {})
  return { [PROMISE_BOX]: true, promise }
}

function unwrapPromise(value: unknown): unknown {
  return isPromiseBox(value) ? value.promise : value
}

function boxIfPromise(value: unknown): unknown {
  if (value instanceof Promise) return wrapPromise(value)
  return value
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null) return false
  const proto = Object.getPrototypeOf(value)
  return proto === null || proto === Object.prototype
}

function sanitizeForJson(value: unknown, seen = new WeakSet<object>()): unknown {
  if (isPromiseBox(value)) return '[Promise]'
  if (isScriptFunction(value) || isSafeCallable(value)) return '[Function]'
  if (typeof value === 'bigint') return value.toString()
  if (value === null || typeof value !== 'object') return value
  if (value instanceof RegExp) return value.toString()
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value.toISOString()
  if (value instanceof Map) return Object.fromEntries([...value.entries()].map(([k, v]) => [String(k), sanitizeForJson(v, seen)]))
  if (value instanceof Set) return [...value.values()].map(v => sanitizeForJson(v, seen))
  if (seen.has(value)) return '[Circular]'
  seen.add(value)
  if (Array.isArray(value)) return value.map(item => sanitizeForJson(item, seen))
  const out: Record<string, unknown> = {}
  for (const key of Object.keys(value)) {
    if (FORBIDDEN_PROPS.has(key)) continue
    out[key] = sanitizeForJson((value as Record<string, unknown>)[key], seen)
  }
  return out
}

function safeFormatValue(value: unknown, pretty = false): string {
  if (typeof value === 'string') return value
  if (value === undefined) return 'undefined'
  try {
    return JSON.stringify(sanitizeForJson(value), null, pretty ? 2 : undefined) ?? String(value)
  } catch {
    return '[Unserializable]'
  }
}

function makeCallable(fn: (args: unknown[]) => unknown | Promise<unknown>): SafeCallable {
  return { [SAFE_CALL]: true, call: fn }
}

function assertAllowedProp(prop: string): void {
  if (FORBIDDEN_PROPS.has(prop)) {
    throw new Error(`Access to property '${prop}' is blocked in code_exec.`)
  }
}

function createSafeGlobals(
  toolsBridge: Record<string, unknown>,
  logs: string[],
  checkBudget: () => void,
  callCallback: (fn: unknown, args: unknown[]) => Promise<unknown>
): Scope {
  const globalScope = new Scope()
  const jsonObj = Object.create(null)
  jsonObj.parse = makeCallable(args => {
    const raw = String(args[0] ?? '')
    return JSON.parse(raw, (_k, v) => {
      if (isPlainObject(v)) {
        const safe = Object.create(null)
        for (const key of Object.keys(v)) {
          if (!FORBIDDEN_PROPS.has(key)) safe[key] = v[key]
        }
        return safe
      }
      return v
    })
  })
  jsonObj.stringify = makeCallable(args => {
    const space = typeof args[2] === 'number' || typeof args[2] === 'string' ? args[2] : undefined
    return JSON.stringify(sanitizeForJson(args[0]), null, space)
  })

  const mathObj = Object.create(null)
  for (const name of Object.getOwnPropertyNames(Math)) {
    const val = (Math as unknown as Record<string, unknown>)[name]
    if (typeof val === 'function') {
      mathObj[name] = makeCallable(args => (val as (...a: unknown[]) => unknown)(...args))
    } else if (typeof val === 'number') {
      mathObj[name] = val
    }
  }

  const objectObj = Object.create(null)
  objectObj.keys = makeCallable(args => (args[0] && typeof args[0] === 'object' ? Object.keys(args[0] as object).filter(k => !FORBIDDEN_PROPS.has(k)) : []))
  objectObj.values = makeCallable(args => {
    if (!args[0] || typeof args[0] !== 'object') return []
    const o = args[0] as Record<string, unknown>
    return Object.keys(o).filter(k => !FORBIDDEN_PROPS.has(k)).map(k => o[k])
  })
  objectObj.entries = makeCallable(args => {
    if (!args[0] || typeof args[0] !== 'object') return []
    const o = args[0] as Record<string, unknown>
    return Object.keys(o).filter(k => !FORBIDDEN_PROPS.has(k)).map(k => [k, o[k]])
  })
  objectObj.fromEntries = makeCallable(args => {
    const out = Object.create(null)
    const entries = args[0] as Iterable<[unknown, unknown]> | undefined
    if (entries) {
      for (const pair of entries) {
        checkBudget()
        if (!Array.isArray(pair) || pair.length < 1) continue
        const key = String(pair[0])
        if (FORBIDDEN_PROPS.has(key)) continue
        out[key] = pair[1]
      }
    }
    return out
  })
  objectObj.assign = makeCallable(args => {
    const target = isPlainObject(args[0]) ? args[0] : Object.create(null)
    for (let i = 1; i < args.length; i++) {
      const src = args[i]
      if (!isPlainObject(src)) continue
      for (const key of Object.keys(src)) {
        if (!FORBIDDEN_PROPS.has(key)) target[key] = src[key]
      }
    }
    return target
  })
  objectObj.freeze = makeCallable(args => (args[0] && typeof args[0] === 'object' ? Object.freeze(args[0] as object) : args[0]))

  const arrayObj = Object.create(null)
  arrayObj.isArray = makeCallable(args => Array.isArray(args[0]))
  arrayObj.from = makeCallable(async args => {
    const source = args[0]
    const mapFn = args[1]
    const items = Array.from(source as Iterable<unknown>)
    if (!mapFn) return items
    const out: unknown[] = []
    for (let i = 0; i < items.length; i++) {
      checkBudget()
      out.push(await callCallback(mapFn, [items[i], i]))
    }
    return out
  })

  const stringFn = makeCallable(args => String(args[0] ?? ''))
  const numberFn = makeCallable(args => Number(args[0]))
  Object.assign(numberFn, {
    isFinite: makeCallable(args => Number.isFinite(args[0])),
    isInteger: makeCallable(args => Number.isInteger(args[0])),
    isNaN: makeCallable(args => Number.isNaN(args[0])),
    parseInt: makeCallable(args => Number.parseInt(String(args[0]), args[1] as number | undefined)),
    parseFloat: makeCallable(args => Number.parseFloat(String(args[0])))
  })
  const booleanFn = makeCallable(args => Boolean(args[0]))

  const dateObj = Object.create(null)
  dateObj.now = makeCallable(() => Date.now())
  dateObj.parse = makeCallable(args => Date.parse(String(args[0] ?? '')))

  const promiseObj = Object.create(null)
  promiseObj.resolve = makeCallable(args => wrapPromise(Promise.resolve(unwrapPromise(args[0]))))
  promiseObj.reject = makeCallable(args => wrapPromise(Promise.reject(unwrapPromise(args[0]))))
  promiseObj.all = makeCallable(args => {
    const list = Array.isArray(args[0]) ? args[0].map(unwrapPromise) : []
    return wrapPromise(Promise.all(list))
  })
  promiseObj.allSettled = makeCallable(args => {
    const list = Array.isArray(args[0]) ? args[0].map(unwrapPromise) : []
    return wrapPromise(Promise.allSettled(list))
  })
  promiseObj.race = makeCallable(args => {
    const list = Array.isArray(args[0]) ? args[0].map(unwrapPromise) : []
    return wrapPromise(Promise.race(list))
  })

  const consoleObj = Object.create(null)
  consoleObj.log = makeCallable(args => {
    if (logs.length < MAX_LOGS) {
      logs.push(args.map(v => safeFormatValue(v, false)).join(' '))
    }
  })

  globalScope.declare('tools', toolsBridge, true)
  globalScope.declare('JSON', Object.freeze(jsonObj), true)
  globalScope.declare('Math', Object.freeze(mathObj), true)
  globalScope.declare('Object', Object.freeze(objectObj), true)
  globalScope.declare('Array', Object.freeze(arrayObj), true)
  globalScope.declare('String', stringFn, true)
  globalScope.declare('Number', numberFn, true)
  globalScope.declare('Boolean', booleanFn, true)
  globalScope.declare('Date', Object.freeze(dateObj), true)
  globalScope.declare('Promise', Object.freeze(promiseObj), true)
  globalScope.declare('console', Object.freeze(consoleObj), true)
  globalScope.declare('parseInt', makeCallable(args => Number.parseInt(String(args[0]), args[1] as number | undefined)), true)
  globalScope.declare('parseFloat', makeCallable(args => Number.parseFloat(String(args[0]))), true)
  globalScope.declare('isNaN', makeCallable(args => Number.isNaN(Number(args[0]))), true)
  globalScope.declare('isFinite', makeCallable(args => Number.isFinite(Number(args[0]))), true)
  globalScope.declare('undefined', undefined, true)
  globalScope.declare('NaN', Number.NaN, true)
  globalScope.declare('Infinity', Number.POSITIVE_INFINITY, true)
  return globalScope
}

function unescapeRegex(literal: string): { pattern: string; flags: string } {
  const lastSlash = literal.lastIndexOf('/')
  return {
    pattern: literal.slice(1, lastSlash),
    flags: literal.slice(lastSlash + 1)
  }
}

async function runAstScript(
  code: string,
  toolsBridge: Record<string, unknown>,
  logs: string[],
  timeoutMs: number,
  abortSignal?: AbortSignal
): Promise<unknown> {
  const sourceFile = ts.createSourceFile('code_exec.js', code, ts.ScriptTarget.ES2022, true, ts.ScriptKind.JS)
  const parseDiagnostics = (sourceFile as unknown as { parseDiagnostics?: ts.Diagnostic[] }).parseDiagnostics
  if (parseDiagnostics && parseDiagnostics.length > 0) {
    const msg = ts.flattenDiagnosticMessageText(parseDiagnostics[0].messageText, '\n')
    throw new Error(`SyntaxError: ${msg}`)
  }

  const deadline = Date.now() + timeoutMs
  let steps = 0
  let callDepth = 0

  const checkBudget = (): void => {
    if (abortSignal?.aborted) throw new Error('Cancelled by user.')
    if (++steps > MAX_INTERPRETER_STEPS) {
      throw new Error(`code_exec exceeded max steps (${MAX_INTERPRETER_STEPS}).`)
    }
    if (Date.now() > deadline) {
      throw new Error(`code_exec timed out after ${timeoutMs}ms`)
    }
  }

  const callValue = async (callee: unknown, args: unknown[], thisArg?: unknown): Promise<unknown> => {
    checkBudget()
    if (++callDepth > MAX_CALL_DEPTH) {
      callDepth--
      throw new Error(`code_exec exceeded max call depth (${MAX_CALL_DEPTH}).`)
    }
    try {
      if (isScriptFunction(callee)) {
        const result = callee.call(args, thisArg)
        return callee.isAsync ? wrapPromise(result) : await result
      }
      if (isSafeCallable(callee)) {
        const result = await callee.call(args)
        return boxIfPromise(result)
      }
      throw new Error('Value is not callable.')
    } finally {
      callDepth--
    }
  }

  const callCallback = async (fn: unknown, args: unknown[]): Promise<unknown> => {
    const raw = await callValue(fn, args, undefined)
    return isPromiseBox(raw) ? await raw.promise : raw
  }

  const globalScope = createSafeGlobals(toolsBridge, logs, checkBudget, callCallback)

  const getProperty = (target: unknown, prop: string): unknown => {
    assertAllowedProp(prop)
    if (target === null || target === undefined) {
      throw new Error(`Cannot read properties of ${String(target)} (reading '${prop}')`)
    }
    if (Array.isArray(target)) {
      if (prop === 'length') return target.length
      if (ARRAY_METHODS.has(prop)) {
        return makeCallable(async args => {
          switch (prop) {
            case 'map': {
              const out: unknown[] = []
              for (let i = 0; i < target.length; i++) {
                checkBudget()
                out.push(await callCallback(args[0], [target[i], i, target]))
              }
              return out
            }
            case 'filter': {
              const out: unknown[] = []
              for (let i = 0; i < target.length; i++) {
                checkBudget()
                if (await callCallback(args[0], [target[i], i, target])) out.push(target[i])
              }
              return out
            }
            case 'forEach': {
              for (let i = 0; i < target.length; i++) {
                checkBudget()
                await callCallback(args[0], [target[i], i, target])
              }
              return undefined
            }
            case 'find': {
              for (let i = 0; i < target.length; i++) {
                checkBudget()
                if (await callCallback(args[0], [target[i], i, target])) return target[i]
              }
              return undefined
            }
            case 'findIndex': {
              for (let i = 0; i < target.length; i++) {
                checkBudget()
                if (await callCallback(args[0], [target[i], i, target])) return i
              }
              return -1
            }
            case 'some': {
              for (let i = 0; i < target.length; i++) {
                checkBudget()
                if (await callCallback(args[0], [target[i], i, target])) return true
              }
              return false
            }
            case 'every': {
              for (let i = 0; i < target.length; i++) {
                checkBudget()
                if (!(await callCallback(args[0], [target[i], i, target]))) return false
              }
              return true
            }
            case 'reduce': {
              let hasInit = args.length >= 2
              let acc = hasInit ? args[1] : undefined
              let start = 0
              if (!hasInit) {
                if (target.length === 0) throw new Error('Reduce of empty array with no initial value')
                acc = target[0]
                start = 1
              }
              for (let i = start; i < target.length; i++) {
                checkBudget()
                acc = await callCallback(args[0], [acc, target[i], i, target])
              }
              return acc
            }
            case 'reduceRight': {
              let hasInit = args.length >= 2
              let acc = hasInit ? args[1] : undefined
              let start = target.length - 1
              if (!hasInit) {
                if (target.length === 0) throw new Error('Reduce of empty array with no initial value')
                acc = target[start]
                start--
              }
              for (let i = start; i >= 0; i--) {
                checkBudget()
                acc = await callCallback(args[0], [acc, target[i], i, target])
              }
              return acc
            }
            case 'flatMap': {
              const out: unknown[] = []
              for (let i = 0; i < target.length; i++) {
                checkBudget()
                const mapped = await callCallback(args[0], [target[i], i, target])
                if (Array.isArray(mapped)) out.push(...mapped)
                else out.push(mapped)
              }
              return out
            }
            case 'sort': {
              if (!args[0]) return target.sort()
              const decorated = target.map((item, idx) => ({ item, idx }))
              for (let i = 1; i < decorated.length; i++) {
                const current = decorated[i]
                let j = i - 1
                while (j >= 0) {
                  checkBudget()
                  const cmp = Number(await callCallback(args[0], [decorated[j].item, current.item]))
                  if (cmp > 0) {
                    decorated[j + 1] = decorated[j]
                    j--
                  } else {
                    break
                  }
                }
                decorated[j + 1] = current
              }
              target.splice(0, target.length, ...decorated.map(d => d.item))
              return target
            }
            default: {
              const method = (target as unknown as Record<string, (...a: unknown[]) => unknown>)[prop]
              const res = method.apply(target, args)
              return res && typeof res === 'object' && Symbol.iterator in res && !Array.isArray(res)
                ? Array.from(res as Iterable<unknown>)
                : res
            }
          }
        })
      }
      if (/^(?:0|[1-9]\d*)$/.test(prop)) return target[Number(prop)]
      return undefined
    }
    if (typeof target === 'string') {
      if (prop === 'length') return target.length
      if (/^(?:0|[1-9]\d*)$/.test(prop)) return target[Number(prop)]
      if (STRING_METHODS.has(prop)) {
        const method = (String.prototype as unknown as Record<string, (...a: unknown[]) => unknown>)[prop]
        return makeCallable(args => {
          const res = method.apply(target, args)
          return res && typeof res === 'object' && Symbol.iterator in res && !Array.isArray(res)
            ? Array.from(res as Iterable<unknown>)
            : res
        })
      }
      return undefined
    }
    if (typeof target === 'number') {
      if (NUMBER_METHODS.has(prop)) {
        const method = (Number.prototype as unknown as Record<string, (...a: unknown[]) => unknown>)[prop]
        return makeCallable(args => method.apply(target, args))
      }
      return undefined
    }
    if (target instanceof RegExp) {
      if (REGEXP_PROPS.has(prop)) return (target as unknown as Record<string, unknown>)[prop]
      if (REGEXP_METHODS.has(prop)) {
        const method = (RegExp.prototype as unknown as Record<string, (...a: unknown[]) => unknown>)[prop]
        return makeCallable(args => method.apply(target, args))
      }
      return undefined
    }
    if (target instanceof Map) {
      if (prop === 'size') return target.size
      if (MAP_METHODS.has(prop)) {
        return makeCallable(async args => {
          if (prop === 'forEach') {
            for (const [k, v] of target.entries()) {
              checkBudget()
              await callCallback(args[0], [v, k, target])
            }
            return undefined
          }
          const method = (Map.prototype as unknown as Record<string, (...a: unknown[]) => unknown>)[prop]
          const res = method.apply(target, args)
          return res && typeof res === 'object' && Symbol.iterator in res && !Array.isArray(res)
            ? Array.from(res as Iterable<unknown>)
            : res
        })
      }
      return undefined
    }
    if (target instanceof Set) {
      if (prop === 'size') return target.size
      if (SET_METHODS.has(prop)) {
        return makeCallable(async args => {
          if (prop === 'forEach') {
            for (const v of target.values()) {
              checkBudget()
              await callCallback(args[0], [v, v, target])
            }
            return undefined
          }
          const method = (Set.prototype as unknown as Record<string, (...a: unknown[]) => unknown>)[prop]
          const res = method.apply(target, args)
          return res && typeof res === 'object' && Symbol.iterator in res && !Array.isArray(res)
            ? Array.from(res as Iterable<unknown>)
            : res
        })
      }
      return undefined
    }
    if (target instanceof Date) {
      if (DATE_METHODS.has(prop)) {
        const method = (Date.prototype as unknown as Record<string, (...a: unknown[]) => unknown>)[prop]
        return makeCallable(args => method.apply(target, args))
      }
      return undefined
    }
    if (isPromiseBox(target)) {
      if (prop === 'then') {
        return makeCallable(args => wrapPromise(target.promise.then(
          args[0] ? v => callCallback(args[0], [v]) : undefined,
          args[1] ? e => callCallback(args[1], [e]) : undefined
        )))
      }
      if (prop === 'catch') {
        return makeCallable(args => wrapPromise(target.promise.catch(
          args[0] ? e => callCallback(args[0], [e]) : undefined
        )))
      }
      if (prop === 'finally') {
        return makeCallable(args => wrapPromise(target.promise.finally(
          args[0] ? () => { void callCallback(args[0], []) } : undefined
        )))
      }
      return undefined
    }
    if (isSafeCallable(target)) {
      if (Object.prototype.hasOwnProperty.call(target, prop)) {
        return (target as unknown as Record<string, unknown>)[prop]
      }
      return undefined
    }
    if (isScriptFunction(target)) return undefined
    if (isPlainObject(target)) {
      return Object.prototype.hasOwnProperty.call(target, prop) ? target[prop] : undefined
    }
    return undefined
  }

  const setProperty = (target: unknown, prop: string, value: unknown): void => {
    assertAllowedProp(prop)
    if (Array.isArray(target)) {
      if (prop === 'length') {
        target.length = Number(value)
        return
      }
      if (/^(?:0|[1-9]\d*)$/.test(prop)) {
        target[Number(prop)] = value
        return
      }
      throw new Error(`Cannot assign property '${prop}' on Array in code_exec.`)
    }
    if (target instanceof RegExp && prop === 'lastIndex') {
      target.lastIndex = Number(value)
      return
    }
    if (isPlainObject(target) && !Object.isFrozen(target)) {
      target[prop] = value
      return
    }
    throw new Error(`Cannot assign property '${prop}' in code_exec.`)
  }

  const bindPattern = async (pattern: ts.BindingName, value: unknown, scope: Scope, isConst: boolean): Promise<void> => {
    checkBudget()
    if (ts.isIdentifier(pattern)) {
      scope.declare(pattern.text, value, isConst)
      return
    }
    if (ts.isObjectBindingPattern(pattern)) {
      const obj = value as Record<string, unknown> | null | undefined
      const used = new Set<string>()
      for (const el of pattern.elements) {
        if (el.dotDotDotToken && ts.isIdentifier(el.name)) {
          const rest = Object.create(null)
          if (obj && typeof obj === 'object') {
            for (const key of Object.keys(obj)) {
              if (!FORBIDDEN_PROPS.has(key) && !used.has(key)) rest[key] = obj[key]
            }
          }
          scope.declare(el.name.text, rest, isConst)
          continue
        }
        const keyNode = el.propertyName ?? el.name
        const key = ts.isIdentifier(keyNode)
          ? keyNode.text
          : ts.isStringLiteral(keyNode) || ts.isNumericLiteral(keyNode)
            ? keyNode.text
            : ts.isComputedPropertyName(keyNode)
              ? String(await evalExpr(keyNode.expression, scope))
              : ''
        used.add(key)
        let propVal = obj !== null && obj !== undefined ? getProperty(obj, key) : undefined
        if (propVal === undefined && el.initializer) {
          propVal = await evalExpr(el.initializer, scope)
        }
        await bindPattern(el.name, propVal, scope, isConst)
      }
      return
    }
    if (ts.isArrayBindingPattern(pattern)) {
      const arr = Array.isArray(value) ? value : Array.from((value ?? []) as Iterable<unknown>)
      for (let i = 0; i < pattern.elements.length; i++) {
        const el = pattern.elements[i]
        if (ts.isOmittedExpression(el)) continue
        if (el.dotDotDotToken) {
          await bindPattern(el.name, arr.slice(i), scope, isConst)
          break
        }
        let item = arr[i]
        if (item === undefined && el.initializer) {
          item = await evalExpr(el.initializer, scope)
        }
        await bindPattern(el.name, item, scope, isConst)
      }
      return
    }
    throw new Error('Unsupported binding pattern in code_exec.')
  }

  const createScriptFn = (
    params: ts.NodeArray<ts.ParameterDeclaration>,
    body: ts.ConciseBody,
    closureScope: Scope,
    isAsync: boolean
  ): ScriptFunction => {
    const invoke = async (args: unknown[], _thisArg: unknown): Promise<unknown> => {
      const fnScope = new Scope(closureScope)
      for (let i = 0; i < params.length; i++) {
        const p = params[i]
        if (p.dotDotDotToken) {
          await bindPattern(p.name, args.slice(i), fnScope, false)
          break
        }
        let argVal = args[i]
        if (argVal === undefined && p.initializer) {
          argVal = await evalExpr(p.initializer, fnScope)
        }
        await bindPattern(p.name, argVal, fnScope, false)
      }
      if (ts.isBlock(body)) {
        const res = await execStatements(body.statements, fnScope)
        return res.control?.kind === 'return' ? res.control.value : undefined
      }
      return await evalExpr(body, fnScope)
    }
    return {
      [SCRIPT_FN]: true,
      isAsync,
      call: (args, thisArg) => invoke(args, thisArg)
    }
  }

  const evalAssignTarget = async (lhs: ts.Expression, scope: Scope, compute: (current: unknown) => unknown): Promise<unknown> => {
    if (ts.isIdentifier(lhs)) {
      const next = compute(scope.get(lhs.text))
      scope.assign(lhs.text, next)
      return next
    }
    if (ts.isPropertyAccessExpression(lhs)) {
      const obj = await evalExpr(lhs.expression, scope)
      const prop = lhs.name.text
      const next = compute(getProperty(obj, prop))
      setProperty(obj, prop, next)
      return next
    }
    if (ts.isElementAccessExpression(lhs)) {
      const obj = await evalExpr(lhs.expression, scope)
      const prop = String(await evalExpr(lhs.argumentExpression, scope))
      const next = compute(getProperty(obj, prop))
      setProperty(obj, prop, next)
      return next
    }
    throw new Error(`Unsupported assignment target in code_exec: ${ts.SyntaxKind[lhs.kind]}`)
  }

  const evalExpr = async (node: ts.Expression, scope: Scope): Promise<unknown> => {
    checkBudget()
    if (ts.isParenthesizedExpression(node)) return evalExpr(node.expression, scope)
    if (ts.isNumericLiteral(node)) return Number(node.text)
    if (ts.isBigIntLiteral(node)) return BigInt(node.text.slice(0, -1))
    if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) return node.text
    if (ts.isRegularExpressionLiteral(node)) {
      const { pattern, flags } = unescapeRegex(node.text)
      return new RegExp(pattern, flags)
    }
    if (node.kind === ts.SyntaxKind.TrueKeyword) return true
    if (node.kind === ts.SyntaxKind.FalseKeyword) return false
    if (node.kind === ts.SyntaxKind.NullKeyword) return null
    if (ts.isIdentifier(node)) return scope.get(node.text)
    if (ts.isTemplateExpression(node)) {
      let out = node.head.text
      for (const span of node.templateSpans) {
        out += String(await evalExpr(span.expression, scope))
        out += span.literal.text
      }
      return out
    }
    if (ts.isArrayLiteralExpression(node)) {
      const arr: unknown[] = []
      for (const el of node.elements) {
        if (ts.isSpreadElement(el)) {
          const val = await evalExpr(el.expression, scope)
          if (Array.isArray(val)) arr.push(...val)
          else if (val && typeof val === 'object' && Symbol.iterator in val) arr.push(...Array.from(val as Iterable<unknown>))
        } else if (ts.isOmittedExpression(el)) {
          arr.push(undefined)
        } else {
          arr.push(await evalExpr(el, scope))
        }
      }
      return arr
    }
    if (ts.isObjectLiteralExpression(node)) {
      const obj = Object.create(null) as Record<string, unknown>
      for (const prop of node.properties) {
        if (ts.isPropertyAssignment(prop)) {
          const key = ts.isIdentifier(prop.name) || ts.isStringLiteral(prop.name) || ts.isNumericLiteral(prop.name)
            ? prop.name.text
            : ts.isComputedPropertyName(prop.name)
              ? String(await evalExpr(prop.name.expression, scope))
              : ''
          assertAllowedProp(key)
          obj[key] = await evalExpr(prop.initializer, scope)
        } else if (ts.isShorthandPropertyAssignment(prop)) {
          const key = prop.name.text
          assertAllowedProp(key)
          obj[key] = scope.get(key)
        } else if (ts.isSpreadAssignment(prop)) {
          const src = await evalExpr(prop.expression, scope)
          if (src && typeof src === 'object') {
            for (const key of Object.keys(src)) {
              if (!FORBIDDEN_PROPS.has(key)) obj[key] = (src as Record<string, unknown>)[key]
            }
          }
        } else if (ts.isMethodDeclaration(prop) && prop.body) {
          const key = ts.isIdentifier(prop.name) || ts.isStringLiteral(prop.name) ? prop.name.text : ''
          assertAllowedProp(key)
          const isAsync = Boolean(prop.modifiers?.some(m => m.kind === ts.SyntaxKind.AsyncKeyword))
          obj[key] = createScriptFn(prop.parameters, prop.body, scope, isAsync)
        } else {
          throw new Error(`Unsupported object property in code_exec: ${ts.SyntaxKind[prop.kind]}`)
        }
      }
      return obj
    }
    if (ts.isArrowFunction(node)) {
      const isAsync = Boolean(node.modifiers?.some(m => m.kind === ts.SyntaxKind.AsyncKeyword))
      return createScriptFn(node.parameters, node.body, scope, isAsync)
    }
    if (ts.isFunctionExpression(node) && node.body) {
      const isAsync = Boolean(node.modifiers?.some(m => m.kind === ts.SyntaxKind.AsyncKeyword))
      return createScriptFn(node.parameters, node.body, scope, isAsync)
    }
    if (ts.isPropertyAccessExpression(node)) {
      const target = await evalExpr(node.expression, scope)
      if (node.questionDotToken && (target === null || target === undefined)) return undefined
      return getProperty(target, node.name.text)
    }
    if (ts.isElementAccessExpression(node)) {
      const target = await evalExpr(node.expression, scope)
      if (node.questionDotToken && (target === null || target === undefined)) return undefined
      const key = String(await evalExpr(node.argumentExpression, scope))
      return getProperty(target, key)
    }
    if (ts.isCallExpression(node)) {
      const callee = await evalExpr(node.expression, scope)
      if (node.questionDotToken && (callee === null || callee === undefined)) return undefined
      const args: unknown[] = []
      for (const arg of node.arguments) {
        if (ts.isSpreadElement(arg)) {
          const spread = await evalExpr(arg.expression, scope)
          if (Array.isArray(spread)) args.push(...spread)
        } else {
          args.push(await evalExpr(arg, scope))
        }
      }
      return await callValue(callee, args)
    }
    if (ts.isNewExpression(node)) {
      if (!ts.isIdentifier(node.expression)) {
        throw new Error('Only allowlisted constructors are allowed in code_exec.')
      }
      const args: unknown[] = []
      for (const arg of node.arguments ?? []) {
        args.push(await evalExpr(arg, scope))
      }
      switch (node.expression.text) {
        case 'Map': return new Map(args[0] as Iterable<[unknown, unknown]> | undefined)
        case 'Set': return new Set(args[0] as Iterable<unknown> | undefined)
        case 'RegExp': return new RegExp(String(args[0] ?? ''), args[1] !== undefined ? String(args[1]) : undefined)
        case 'Date': return args.length === 0 ? new Date() : new Date(args[0] as string | number)
        case 'Array': return args.length === 1 && typeof args[0] === 'number' ? new Array(Math.min(100_000, Math.max(0, args[0]))) : [...args]
        case 'Object': return Object.create(null)
        case 'Error': return new Error(args[0] !== undefined ? String(args[0]) : '')
        default: throw new Error(`Constructor '${node.expression.text}' is not allowed in code_exec.`)
      }
    }
    if (ts.isAwaitExpression(node)) {
      const val = await evalExpr(node.expression, scope)
      return isPromiseBox(val) ? await val.promise : val
    }
    if (ts.isTypeOfExpression(node)) {
      const val = ts.isIdentifier(node.expression)
        ? scope.get(node.expression.text)
        : await evalExpr(node.expression, scope)
      if (isScriptFunction(val) || isSafeCallable(val)) return 'function'
      return typeof val
    }
    if (ts.isVoidExpression(node)) {
      await evalExpr(node.expression, scope)
      return undefined
    }
    if (ts.isPrefixUnaryExpression(node)) {
      const op = node.operator
      if (op === ts.SyntaxKind.PlusPlusToken) return evalAssignTarget(node.operand, scope, v => Number(v) + 1)
      if (op === ts.SyntaxKind.MinusMinusToken) return evalAssignTarget(node.operand, scope, v => Number(v) - 1)
      const val = await evalExpr(node.operand, scope)
      switch (op) {
        case ts.SyntaxKind.ExclamationToken: return !val
        case ts.SyntaxKind.PlusToken: return +Number(val)
        case ts.SyntaxKind.MinusToken: return -Number(val)
        case ts.SyntaxKind.TildeToken: return ~Number(val)
        default: throw new Error(`Unsupported unary operator in code_exec: ${ts.SyntaxKind[op]}`)
      }
    }
    if (ts.isPostfixUnaryExpression(node)) {
      let prev: unknown
      const delta = node.operator === ts.SyntaxKind.PlusPlusToken ? 1 : -1
      await evalAssignTarget(node.operand, scope, v => {
        prev = Number(v)
        return Number(v) + delta
      })
      return prev
    }
    if (ts.isConditionalExpression(node)) {
      return (await evalExpr(node.condition, scope))
        ? await evalExpr(node.whenTrue, scope)
        : await evalExpr(node.whenFalse, scope)
    }
    if (ts.isBinaryExpression(node)) {
      const op = node.operatorToken.kind
      if (op === ts.SyntaxKind.EqualsToken) {
        const rhs = await evalExpr(node.right, scope)
        return evalAssignTarget(node.left, scope, () => rhs)
      }
      if (op === ts.SyntaxKind.PlusEqualsToken) {
        const rhs = await evalExpr(node.right, scope)
        return evalAssignTarget(node.left, scope, v => (typeof v === 'string' || typeof rhs === 'string') ? String(v) + String(rhs) : Number(v) + Number(rhs))
      }
      if (op === ts.SyntaxKind.MinusEqualsToken) {
        const rhs = Number(await evalExpr(node.right, scope))
        return evalAssignTarget(node.left, scope, v => Number(v) - rhs)
      }
      if (op === ts.SyntaxKind.AsteriskEqualsToken) {
        const rhs = Number(await evalExpr(node.right, scope))
        return evalAssignTarget(node.left, scope, v => Number(v) * rhs)
      }
      if (op === ts.SyntaxKind.SlashEqualsToken) {
        const rhs = Number(await evalExpr(node.right, scope))
        return evalAssignTarget(node.left, scope, v => Number(v) / rhs)
      }
      if (op === ts.SyntaxKind.PercentEqualsToken) {
        const rhs = Number(await evalExpr(node.right, scope))
        return evalAssignTarget(node.left, scope, v => Number(v) % rhs)
      }
      if (op === ts.SyntaxKind.AmpersandAmpersandToken) {
        const lhs = await evalExpr(node.left, scope)
        return lhs ? await evalExpr(node.right, scope) : lhs
      }
      if (op === ts.SyntaxKind.BarBarToken) {
        const lhs = await evalExpr(node.left, scope)
        return lhs ? lhs : await evalExpr(node.right, scope)
      }
      if (op === ts.SyntaxKind.QuestionQuestionToken) {
        const lhs = await evalExpr(node.left, scope)
        return lhs !== null && lhs !== undefined ? lhs : await evalExpr(node.right, scope)
      }
      if (op === ts.SyntaxKind.CommaToken) {
        await evalExpr(node.left, scope)
        return await evalExpr(node.right, scope)
      }
      const l = await evalExpr(node.left, scope)
      const r = await evalExpr(node.right, scope)
      switch (op) {
        case ts.SyntaxKind.PlusToken: return (typeof l === 'string' || typeof r === 'string') ? String(l) + String(r) : Number(l) + Number(r)
        case ts.SyntaxKind.MinusToken: return Number(l) - Number(r)
        case ts.SyntaxKind.AsteriskToken: return Number(l) * Number(r)
        case ts.SyntaxKind.SlashToken: return Number(l) / Number(r)
        case ts.SyntaxKind.PercentToken: return Number(l) % Number(r)
        case ts.SyntaxKind.AsteriskAsteriskToken: return Number(l) ** Number(r)
        case ts.SyntaxKind.EqualsEqualsToken: return l == r
        case ts.SyntaxKind.ExclamationEqualsToken: return l != r
        case ts.SyntaxKind.EqualsEqualsEqualsToken: return l === r
        case ts.SyntaxKind.ExclamationEqualsEqualsToken: return l !== r
        case ts.SyntaxKind.LessThanToken: return (l as number) < (r as number)
        case ts.SyntaxKind.LessThanEqualsToken: return (l as number) <= (r as number)
        case ts.SyntaxKind.GreaterThanToken: return (l as number) > (r as number)
        case ts.SyntaxKind.GreaterThanEqualsToken: return (l as number) >= (r as number)
        case ts.SyntaxKind.AmpersandToken: return Number(l) & Number(r)
        case ts.SyntaxKind.BarToken: return Number(l) | Number(r)
        case ts.SyntaxKind.CaretToken: return Number(l) ^ Number(r)
        case ts.SyntaxKind.LessThanLessThanToken: return Number(l) << Number(r)
        case ts.SyntaxKind.GreaterThanGreaterThanToken: return Number(l) >> Number(r)
        case ts.SyntaxKind.GreaterThanGreaterThanGreaterThanToken: return Number(l) >>> Number(r)
        case ts.SyntaxKind.InKeyword: {
          const k = String(l)
          return !FORBIDDEN_PROPS.has(k) && r !== null && typeof r === 'object' && Object.prototype.hasOwnProperty.call(r, k)
        }
        default: throw new Error(`Unsupported operator in code_exec: ${ts.SyntaxKind[op]}`)
      }
    }
    throw new Error(`Unsupported expression in code_exec: ${ts.SyntaxKind[node.kind]}`)
  }

  const execStatement = async (stmt: ts.Statement, scope: Scope): Promise<EvalResult> => {
    checkBudget()
    if (ts.isEmptyStatement(stmt)) return {}
    if (ts.isBlock(stmt)) return execStatements(stmt.statements, new Scope(scope))
    if (ts.isExpressionStatement(stmt)) {
      await evalExpr(stmt.expression, scope)
      return {}
    }
    if (ts.isVariableStatement(stmt)) {
      const isConst = Boolean(stmt.declarationList.flags & ts.NodeFlags.Const)
      for (const decl of stmt.declarationList.declarations) {
        const val = decl.initializer ? await evalExpr(decl.initializer, scope) : undefined
        await bindPattern(decl.name, val, scope, isConst)
      }
      return {}
    }
    if (ts.isReturnStatement(stmt)) {
      const value = stmt.expression ? await evalExpr(stmt.expression, scope) : undefined
      return { control: { kind: 'return', value } }
    }
    if (ts.isBreakStatement(stmt)) return { control: { kind: 'break' } }
    if (ts.isContinueStatement(stmt)) return { control: { kind: 'continue' } }
    if (ts.isThrowStatement(stmt)) {
      const errVal = await evalExpr(stmt.expression, scope)
      throw errVal instanceof Error ? errVal : new Error(safeFormatValue(errVal))
    }
    if (ts.isIfStatement(stmt)) {
      if (await evalExpr(stmt.expression, scope)) return execStatement(stmt.thenStatement, scope)
      if (stmt.elseStatement) return execStatement(stmt.elseStatement, scope)
      return {}
    }
    if (ts.isWhileStatement(stmt)) {
      while (await evalExpr(stmt.expression, scope)) {
        checkBudget()
        const res = await execStatement(stmt.statement, scope)
        if (res.control?.kind === 'break') break
        if (res.control?.kind === 'return') return res
      }
      return {}
    }
    if (ts.isDoStatement(stmt)) {
      do {
        checkBudget()
        const res = await execStatement(stmt.statement, scope)
        if (res.control?.kind === 'break') break
        if (res.control?.kind === 'return') return res
      } while (await evalExpr(stmt.expression, scope))
      return {}
    }
    if (ts.isForStatement(stmt)) {
      const loopScope = new Scope(scope)
      if (stmt.initializer) {
        if (ts.isVariableDeclarationList(stmt.initializer)) {
          const isConst = Boolean(stmt.initializer.flags & ts.NodeFlags.Const)
          for (const decl of stmt.initializer.declarations) {
            const val = decl.initializer ? await evalExpr(decl.initializer, loopScope) : undefined
            await bindPattern(decl.name, val, loopScope, isConst)
          }
        } else {
          await evalExpr(stmt.initializer, loopScope)
        }
      }
      while (!stmt.condition || (await evalExpr(stmt.condition, loopScope))) {
        checkBudget()
        const res = await execStatement(stmt.statement, loopScope)
        if (res.control?.kind === 'break') break
        if (res.control?.kind === 'return') return res
        if (stmt.incrementor) await evalExpr(stmt.incrementor, loopScope)
      }
      return {}
    }
    if (ts.isForOfStatement(stmt)) {
      const iterable = await evalExpr(stmt.expression, scope)
      const items = iterable && typeof iterable === 'object' && Symbol.iterator in iterable
        ? Array.from(iterable as Iterable<unknown>)
        : []
      for (const item of items) {
        checkBudget()
        const iterScope = new Scope(scope)
        if (ts.isVariableDeclarationList(stmt.initializer)) {
          const isConst = Boolean(stmt.initializer.flags & ts.NodeFlags.Const)
          await bindPattern(stmt.initializer.declarations[0].name, item, iterScope, isConst)
        } else {
          await evalAssignTarget(stmt.initializer, scope, () => item)
        }
        const res = await execStatement(stmt.statement, iterScope)
        if (res.control?.kind === 'break') break
        if (res.control?.kind === 'return') return res
      }
      return {}
    }
    if (ts.isForInStatement(stmt)) {
      const obj = await evalExpr(stmt.expression, scope)
      const keys = obj && typeof obj === 'object' ? Object.keys(obj).filter(k => !FORBIDDEN_PROPS.has(k)) : []
      for (const key of keys) {
        checkBudget()
        const iterScope = new Scope(scope)
        if (ts.isVariableDeclarationList(stmt.initializer)) {
          const isConst = Boolean(stmt.initializer.flags & ts.NodeFlags.Const)
          await bindPattern(stmt.initializer.declarations[0].name, key, iterScope, isConst)
        } else {
          await evalAssignTarget(stmt.initializer, scope, () => key)
        }
        const res = await execStatement(stmt.statement, iterScope)
        if (res.control?.kind === 'break') break
        if (res.control?.kind === 'return') return res
      }
      return {}
    }
    if (ts.isSwitchStatement(stmt)) {
      const target = await evalExpr(stmt.expression, scope)
      const switchScope = new Scope(scope)
      let matched = false
      let defaultClause: ts.DefaultClause | undefined
      for (const clause of stmt.caseBlock.clauses) {
        if (ts.isDefaultClause(clause)) {
          defaultClause = clause
          continue
        }
        if (!matched && (await evalExpr(clause.expression, switchScope)) === target) {
          matched = true
        }
        if (matched) {
          const res = await execStatements(clause.statements, switchScope)
          if (res.control?.kind === 'break') return {}
          if (res.control) return res
        }
      }
      if (!matched && defaultClause) {
        const res = await execStatements(defaultClause.statements, switchScope)
        if (res.control?.kind === 'break') return {}
        if (res.control) return res
      }
      return {}
    }
    if (ts.isTryStatement(stmt)) {
      let res: EvalResult = {}
      let caught = false
      let pendingErr: unknown
      try {
        res = await execStatements(stmt.tryBlock.statements, new Scope(scope))
      } catch (err) {
        if (stmt.catchClause) {
          const catchScope = new Scope(scope)
          if (stmt.catchClause.variableDeclaration) {
            const errMsg = err instanceof Error ? err.message : String(err)
            await bindPattern(stmt.catchClause.variableDeclaration.name, errMsg, catchScope, false)
          }
          res = await execStatements(stmt.catchClause.block.statements, catchScope)
        } else {
          caught = true
          pendingErr = err
        }
      } finally {
        if (stmt.finallyBlock) {
          const finRes = await execStatements(stmt.finallyBlock.statements, new Scope(scope))
          if (finRes.control) {
            caught = false
            res = finRes
          }
        }
      }
      if (caught) throw pendingErr
      return res
    }
    if (ts.isFunctionDeclaration(stmt) && stmt.name && stmt.body) {
      const isAsync = Boolean(stmt.modifiers?.some(m => m.kind === ts.SyntaxKind.AsyncKeyword))
      scope.declare(stmt.name.text, createScriptFn(stmt.parameters, stmt.body, scope, isAsync), false)
      return {}
    }
    throw new Error(`Unsupported statement in code_exec: ${ts.SyntaxKind[stmt.kind]}`)
  }

  const execStatements = async (statements: ts.NodeArray<ts.Statement>, scope: Scope): Promise<EvalResult> => {
    for (const stmt of statements) {
      const res = await execStatement(stmt, scope)
      if (res.control) return res
    }
    return {}
  }

  const res = await execStatements(sourceFile.statements, globalScope)
  return res.control?.kind === 'return' ? unwrapPromise(res.control.value) : undefined
}

/**
 * Sandboxed batch script tool (Code Mode).
 * Runs short AST-interpreted async JS orchestration over read-only workspace tools in one LLM round.
 * Never uses node:vm, eval, or host object prototypes; every tool call routes through ToolExecutor.
 */
export class CodeModeTool extends ToolBase {
  constructor(private readonly resolveAgent?: (board: Blackboard) => AgentBase | undefined) {
    super()
  }

  get name(): string {
    return 'code_exec'
  }

  get description(): string {
    return 'Run a short sandboxed async JS script (return value printed) to batch read/search calls in one round via tools.read_file(args), tools.grep_files(args), tools.find_files(args), tools.list_dir(args), tools.code_intel(args), tools.workspace_diff(args).'
  }

  get parameters(): Record<string, ToolParameterDef> {
    return {
      code: { type: 'string', description: 'Async JS body using `await tools.<name>(args)`.', required: true },
      timeout_ms: { type: 'integer', minimum: 100, maximum: MAX_TIMEOUT_MS }
    }
  }

  getExecutionPolicy(): ToolExecutionPolicy {
    return {
      domain: 'analysis',
      mutates: false,
      parallelSafe: false,
      cacheable: false,
      skipApproval: true
    }
  }

  validate(raw: string): string | null {
    try {
      const parsed = JSON.parse(raw || '{}') as Record<string, unknown>
      if (typeof parsed.code !== 'string' || !parsed.code.trim()) {
        return 'Error: code must be a non-empty string.'
      }
      if (parsed.code.length > MAX_SCRIPT_CHARS) {
        return `Error: code exceeds max length (${MAX_SCRIPT_CHARS} chars).`
      }
      return null
    } catch {
      return 'Error: arguments must be a JSON object.'
    }
  }

  async execute(raw: string, blackboard: Blackboard, abortSignal?: AbortSignal): Promise<ToolResult> {
    const valErr = this.validate(raw)
    if (valErr) return { formattedContent: valErr, error: true }

    const args = JSON.parse(raw) as { code: string; timeout_ms?: number }
    const timeoutMs = Math.max(
      100,
      Math.min(MAX_TIMEOUT_MS, typeof args.timeout_ms === 'number' && Number.isFinite(args.timeout_ms) ? Math.floor(args.timeout_ms) : DEFAULT_TIMEOUT_MS)
    )
    const parentTools = blackboard.getArtifact<ToolBase[]>('parentAgentTools') || []
    const toolByName = new Map<string, ToolBase>()
    for (const tool of parentTools) {
      if (ALLOWED_CODE_TOOLS.has(tool.name) && !tool.getExecutionPolicy().mutates) {
        toolByName.set(tool.name, tool)
      }
    }
    const agent = this.resolveAgent?.(blackboard) ?? {
      id: 'code_exec_proxy',
      name: 'CodeExec',
      getTools: () => [...toolByName.values()],
      getHandler: (name: string) => toolByName.get(name),
      getSystemPrompt: () => ''
    } as unknown as AgentBase

    const timeoutController = new AbortController()
    const onParentAbort = (): void => timeoutController.abort(abortSignal?.reason)
    if (abortSignal) {
      if (abortSignal.aborted) timeoutController.abort(abortSignal.reason)
      else abortSignal.addEventListener('abort', onParentAbort, { once: true })
    }
    const combinedSignal = timeoutController.signal

    let callCount = 0
    const callLog: string[] = []
    const invokeTool = async (name: string, toolArgs: Record<string, unknown> = {}): Promise<string> => {
      if (combinedSignal.aborted) throw new Error('Cancelled by user.')
      if (!ALLOWED_CODE_TOOLS.has(name)) {
        throw new Error(`Tool '${name}' is not allowed in code_exec.`)
      }
      const handler = agent.getHandler(name)
      if (!handler || handler.getExecutionPolicy(toolArgs).mutates) {
        throw new Error(`Tool '${name}' is unavailable or mutating.`)
      }
      if (++callCount > MAX_CALLS_PER_SCRIPT) {
        throw new Error(`Exceeded max tool calls per script (${MAX_CALLS_PER_SCRIPT}).`)
      }
      callLog.push(name)
      const scratchMessages: Array<{ role: 'system' | 'developer' | 'user' | 'assistant' | 'tool'; content: string | null; tool_call_id?: string; name?: string }> = []
      await ToolExecutor.executeCalls(
        agent,
        [{ id: `cm_${callCount}`, name, argumentsJson: JSON.stringify(toolArgs ?? {}) }],
        scratchMessages,
        blackboard,
        () => {},
        combinedSignal
      )
      const resultMsg = scratchMessages.find(m => m.role === 'tool')
      return typeof resultMsg?.content === 'string' ? resultMsg.content : ''
    }

    const toolsBridge = Object.create(null) as Record<string, unknown>
    for (const name of ALLOWED_CODE_TOOLS) {
      toolsBridge[name] = makeCallable(params => {
        const argObj = isPlainObject(params[0]) ? params[0] : {}
        return wrapPromise(invokeTool(name, argObj))
      })
    }
    Object.freeze(toolsBridge)

    const logs: string[] = []
    let handle: ReturnType<typeof setTimeout> | undefined
    const runPromise = runAstScript(args.code, toolsBridge, logs, timeoutMs, combinedSignal)
    runPromise.catch(() => {})
    const timer = new Promise<never>((_, reject) => {
      handle = setTimeout(() => {
        timeoutController.abort()
        reject(new Error(`code_exec timed out after ${timeoutMs}ms`))
      }, timeoutMs)
      handle.unref?.()
    })

    try {
      const value = await Promise.race([runPromise, timer])
      const outputParts: string[] = []
      if (logs.length > 0) outputParts.push(logs.join('\n'))
      if (value !== undefined) {
        outputParts.push(safeFormatValue(value, true))
      }
      const rawOut = outputParts.join('\n').trim() || '(no output)'
      return {
        formattedContent: OutputTruncator.truncate(rawOut),
        success: true,
        data: { toolIcon: 'code', calls: callCount, toolsUsed: [...new Set(callLog)] }
      }
    } catch (err) {
      return {
        formattedContent: `code_exec error: ${err instanceof Error ? err.message : String(err)}`,
        error: true,
        data: { calls: callCount }
      }
    } finally {
      if (handle) clearTimeout(handle)
      if (abortSignal) abortSignal.removeEventListener('abort', onParentAbort)
      timeoutController.abort()
    }
  }
}
