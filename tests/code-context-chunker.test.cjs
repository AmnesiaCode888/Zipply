const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs/promises')
const os = require('node:os')
const path = require('node:path')
const Module = require('node:module')
const { buildSync } = require('esbuild')

const filename = path.resolve('tests/code-context-chunker.bundle.cjs')
const bundle = buildSync({
  stdin: {
    contents: `
      export { chunkSourceFile } from './src/main/services/context/AstChunker';
      export { collectIndexableFiles, isDeniedRelativePath } from './src/main/services/context/SecurityFilter';
    `,
    resolveDir: process.cwd()
  },
  bundle: true,
  platform: 'node',
  format: 'cjs',
  packages: 'external',
  write: false
}).outputFiles[0].text
const bundled = new Module(filename, module)
bundled.filename = filename
bundled.paths = module.paths
bundled._compile(bundle, filename)
const { chunkSourceFile, collectIndexableFiles, isDeniedRelativePath } = bundled.exports

test('AstChunker extracts TypeScript classes, methods, functions, interfaces, imports and calls', () => {
  const code = `
import { helperFn } from './utils'

/** Manages user authentication */
export class AuthService {
  /** Validates a session token */
  verifyToken(token: string): boolean {
    return helperFn(token)
  }
}

export interface SessionUser {
  id: string
}

export function createGuestUser(): SessionUser {
  return { id: 'guest' }
}
`
  const res = chunkSourceFile('src/auth.ts', code)
  assert.equal(res.language, 'typescript')
  const symbols = res.chunks.map(c => `${c.kind}:${c.parentSymbol ? c.parentSymbol + '.' : ''}${c.symbolName}`)
  assert.ok(symbols.includes('class:AuthService'))
  assert.ok(symbols.includes('method:AuthService.verifyToken'))
  assert.ok(symbols.includes('interface:SessionUser'))
  assert.ok(symbols.includes('function:createGuestUser'))

  const verifyChunk = res.chunks.find(c => c.symbolName === 'verifyToken')
  assert.equal(verifyChunk.docstring, 'Validates a session token')
  assert.ok(verifyChunk.calls.includes('helperFn'))
  assert.equal(res.rawImports.length, 1)
  assert.equal(res.rawImports[0].specifier, './utils')
  assert.deepEqual(res.rawImports[0].symbols, ['helperFn'])
})

test('AstChunker extracts Python classes, methods, functions and imports', () => {
  const py = `
from app.utils import hash_password

class UserRepo:
    def find_user(self, user_id):
        """Find user by ID"""
        return hash_password(user_id)

def standalone():
    return 42
`
  const res = chunkSourceFile('app/repo.py', py)
  assert.equal(res.language, 'python')
  const names = res.chunks.map(c => `${c.kind}:${c.parentSymbol ? c.parentSymbol + '.' : ''}${c.symbolName}`)
  assert.ok(names.includes('class:UserRepo'))
  assert.ok(names.includes('method:UserRepo.find_user'))
  assert.ok(names.includes('function:standalone'))
  assert.equal(res.rawImports[0].specifier, 'app.utils')
})

test('SecurityFilter blocks sensitive files and respects .gitignore', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'zipply-sec-'))
  t.after(() => fs.rm(root, { recursive: true, force: true }))

  await fs.writeFile(path.join(root, '.gitignore'), 'ignored_dir/\n*.log\n')
  await fs.writeFile(path.join(root, '.env'), 'SECRET=123')
  await fs.writeFile(path.join(root, 'private.pem'), 'KEY')
  await fs.writeFile(path.join(root, 'credentials.json'), '{}')
  await fs.writeFile(path.join(root, 'app.log'), 'log')
  await fs.mkdir(path.join(root, 'ignored_dir'), { recursive: true })
  await fs.writeFile(path.join(root, 'ignored_dir', 'secret.ts'), 'export const x = 1')
  await fs.mkdir(path.join(root, 'src'), { recursive: true })
  await fs.writeFile(path.join(root, 'src', 'index.ts'), 'export const ok = true')

  assert.equal(isDeniedRelativePath('.env.local'), true)
  assert.equal(isDeniedRelativePath('certs/server.key'), true)
  assert.equal(isDeniedRelativePath('src/index.ts'), false)

  const files = await collectIndexableFiles(root)
  const rels = files.map(f => f.relPath)
  assert.ok(rels.includes('src/index.ts'))
  assert.ok(!rels.includes('.env'))
  assert.ok(!rels.includes('private.pem'))
  assert.ok(!rels.includes('credentials.json'))
  assert.ok(!rels.includes('app.log'))
  assert.ok(!rels.includes('ignored_dir/secret.ts'))
})
