const { test } = require('node:test')
const assert = require('node:assert/strict')
const { buildSync } = require('esbuild')
const Module = require('node:module')
const fs = require('node:fs/promises')
const os = require('node:os')
const path = require('node:path')

function load(file) {
  const result = buildSync({
    entryPoints: [file],
    bundle: true,
    platform: 'node',
    format: 'cjs',
    write: false,
    packages: 'external'
  })
  const mod = new Module(path.resolve(file), module)
  mod.filename = path.resolve(file)
  mod.paths = module.paths
  mod._compile(result.outputFiles[0].text, mod.filename)
  return mod.exports
}

function makeBoard(dir, extraConfig = {}) {
  const { Blackboard } = load('src/main/agent/core/Blackboard.ts')
  const { createAttachmentResolutionMap } = load('src/main/agent/core/AttachmentResolver.ts')
  const board = new Blackboard()
  board.setArtifact('config', { workspacePath: dir, accessMode: 'automatic', ...extraConfig })
  board.setArtifact('attachmentMeta', createAttachmentResolutionMap())
  return board
}

test('ZipplyAgent registers all 8 filesystem tools alongside stage_message and web_search', () => {
  const { ZipplyAgent } = load('src/main/agent/agents/ZipplyAgent.ts')
  const agent = new ZipplyAgent()
  const names = agent.getTools().map(t => t.name)
  for (const expected of [
    'stage_message',
    'web_search',
    'read_file',
    'write_file',
    'edit_file',
    'list_dir',
    'find_files',
    'grep_files',
    'delete_file',
    'move_file',
    'terminal',
    'web_fetch',
    'ask_user'
  ]) {
    assert.ok(names.includes(expected), `Missing tool ${expected}`)
  }
})

test('ReadFileTool paginates hashlines, reads images, reads .ipynb, and suggests similar files on ENOENT', async () => {
  const { ReadFileTool } = load('src/main/agent/tools/ReadFileTool.ts')
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'zipply-read-tool-'))
  try {
    const tool = new ReadFileTool()
    const board = makeBoard(dir)

    await fs.writeFile(path.join(dir, 'sample.ts'), 'const a = 1\nconst b = 2\nconst c = 3\nconst d = 4\n')
    const page1 = await tool.execute(JSON.stringify({ path: 'sample.ts', offset: 2, limit: 2 }), board)
    assert.equal(page1.success, true)
    assert.equal(page1.noTruncate, true)
    assert.match(page1.formattedContent, /2#[0-9A-Z]{2}\|const b = 2/)
    assert.match(page1.formattedContent, /3#[0-9A-Z]{2}\|const c = 3/)
    assert.match(page1.formattedContent, /offset=4/i)
    assert.equal(page1.data.nextOffset, 4)

    // Binary file rejected cleanly
    await fs.writeFile(path.join(dir, 'blob.bin'), Buffer.from([0, 1, 2, 3, 0]))
    const binRes = await tool.execute(JSON.stringify({ path: 'blob.bin' }), board)
    assert.equal(binRes.error, true)
    assert.match(binRes.formattedContent, /бинарным/i)

    // PNG image (1x1 transparent)
    const pngBytes = Buffer.from(
      '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082',
      'hex'
    )
    await fs.writeFile(path.join(dir, 'pixel.png'), pngBytes)
    const imgRes = await tool.execute(JSON.stringify({ path: 'pixel.png' }), board)
    assert.equal(imgRes.success, true)
    assert.deepEqual(imgRes.images, ['pixel.png'])
    assert.equal(imgRes.data.toolIcon, 'image')

    // Jupyter notebook
    await fs.writeFile(path.join(dir, 'demo.ipynb'), JSON.stringify({
      cells: [{ cell_type: 'code', execution_count: 1, source: ['x = 7'] }]
    }))
    const nbRes = await tool.execute(JSON.stringify({ path: 'demo.ipynb' }), board)
    assert.equal(nbRes.success, true)
    assert.match(nbRes.formattedContent, /x = 7/)

    // ENOENT suggestion
    const missing = await tool.execute(JSON.stringify({ path: 'sampl.ts' }), board)
    assert.equal(missing.error, true)
    assert.match(missing.formattedContent, /sample\.ts/)
  } finally {
    await fs.rm(dir, { recursive: true, force: true })
  }
})

test('WriteFileTool and EditFileTool enforce read-before-edit, stale guard, hashline anchors, fuzzy edits, and TS diagnostics', async () => {
  const { ReadFileTool } = load('src/main/agent/tools/ReadFileTool.ts')
  const { WriteFileTool } = load('src/main/agent/tools/WriteFileTool.ts')
  const { EditFileTool } = load('src/main/agent/tools/EditFileTool.ts')
  const { computeLineHashTag } = load('src/main/agent/tools/fs/hashline.ts')

  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'zipply-edit-tool-'))
  try {
    const readTool = new ReadFileTool()
    const writeTool = new WriteFileTool()
    const editTool = new EditFileTool()
    const board = makeBoard(dir)

    // 1. Write new file directly (allowed without prior read)
    const created = await writeTool.execute(JSON.stringify({
      path: 'src/math.ts',
      content: 'export function add(a: number, b: number): number {\r\n  return a + b\r\n}\r\n'
    }), board)
    assert.equal(created.success, true)
    assert.equal(created.data.diff.additions, 3)
    assert.equal(created.data.isNewFile, true)

    // 2. Edit existing file on fresh board without reading first -> rejected
    const freshBoard = makeBoard(dir)
    const unreadEdit = await editTool.execute(JSON.stringify({
      path: 'src/math.ts',
      old_string: 'return a + b',
      new_string: 'return a + b + 1'
    }), freshBoard)
    assert.equal(unreadEdit.error, true)
    assert.match(unreadEdit.formattedContent, /read_file/i)

    // 3. Read on freshBoard, then edit via hashline anchor (preserving CRLF) using unified new_string
    await readTool.execute(JSON.stringify({ path: 'src/math.ts' }), freshBoard)
    const tagLine2 = computeLineHashTag('  return a + b')
    const anchorEdit = await editTool.execute(JSON.stringify({
      path: 'src/math.ts',
      anchor_edits: [{
        start_anchor: `2#${tagLine2}`,
        mode: 'replace',
        new_string: '  return a + b + 1'
      }]
    }), freshBoard)
    assert.equal(anchorEdit.success, true)
    assert.equal(anchorEdit.data.diff.additions, 1)
    assert.equal(anchorEdit.data.diff.deletions, 1)
    const rawAfter = await fs.readFile(path.join(dir, 'src/math.ts'), 'utf8')
    assert.ok(rawAfter.includes('\r\n'), 'CRLF line endings preserved')
    assert.match(rawAfter, /return a \+ b \+ 1/)

    // 4. External disk change triggers stale guard
    await fs.writeFile(path.join(dir, 'src/math.ts'), 'export const broken: number = "oops"\n')
    const staleEdit = await editTool.execute(JSON.stringify({
      path: 'src/math.ts',
      old_string: 'return a + b + 1',
      new_string: 'return 0'
    }), freshBoard)
    assert.equal(staleEdit.error, true)
    assert.match(staleEdit.formattedContent, /изменился/i)

    // 5. Re-read and introduce TS error -> post-edit diagnostics reported
    await readTool.execute(JSON.stringify({ path: 'src/math.ts' }), freshBoard)
    const diagEdit = await editTool.execute(JSON.stringify({
      path: 'src/math.ts',
      old_string: 'export const broken: number = "oops"',
      new_string: 'export const broken: number = "still_oops"'
    }), freshBoard)
    assert.equal(diagEdit.success, true)
    assert.ok(diagEdit.data.diagnosticsCount >= 1)
    assert.match(diagEdit.formattedContent, /Диагностика/i)
  } finally {
    await fs.rm(dir, { recursive: true, force: true })
  }
})

test('ListDirTool, FindFilesTool, GrepFilesTool, DeleteFileTool, MoveFileTool and ToolExecutor policies work together', async () => {
  const { ZipplyAgent } = load('src/main/agent/agents/ZipplyAgent.ts')
  const { ToolExecutor } = load('src/main/agent/core/ToolExecutor.ts')

  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'zipply-suite-tool-'))
  try {
    await fs.mkdir(path.join(dir, 'src'), { recursive: true })
    await fs.writeFile(path.join(dir, 'src/a.ts'), 'export const token = "hello"\n')
    await fs.writeFile(path.join(dir, 'src/b.ts'), 'export const other = 2\n')

    const agent = new ZipplyAgent()
    const listTool = agent.getHandler('list_dir')
    const findTool = agent.getHandler('find_files')
    const grepTool = agent.getHandler('grep_files')
    const moveTool = agent.getHandler('move_file')
    const deleteTool = agent.getHandler('delete_file')

    const board = makeBoard(dir)
    const listed = await listTool.execute(JSON.stringify({ path: '.' }), board)
    assert.equal(listed.success, true)
    assert.match(listed.formattedContent, /src\//)

    const found = await findTool.execute(JSON.stringify({ pattern: '**/*.ts', sort_by: 'name' }), board)
    assert.equal(found.success, true)
    assert.match(found.formattedContent, /src\/a\.ts/)

    const grepped = await grepTool.execute(JSON.stringify({ pattern: 'hello', context_lines: 0 }), board)
    assert.equal(grepped.success, true)
    assert.match(grepped.formattedContent, /src\/a\.ts/)

    // move_file declares both source and destination as target paths
    const moveTargets = moveTool.getTargetPaths({ source: 'src/b.ts', destination: 'src/b_renamed.ts' })
    assert.equal(moveTargets.length, 2)

    const moved = await moveTool.execute(JSON.stringify({ source: 'src/b.ts', destination: 'src/b_renamed.ts' }), board)
    assert.equal(moved.success, true)
    await assert.rejects(() => fs.stat(path.join(dir, 'src/b.ts')))
    await fs.stat(path.join(dir, 'src/b_renamed.ts'))

    // delete_file in ToolExecutor respects confirmAction (denied -> not deleted, approved -> deleted)
    const deniedBoard = makeBoard(dir, {
      accessMode: 'automatic',
      confirmAction: async () => false
    })
    const messagesDenied = []
    await ToolExecutor.executeCalls(
      agent,
      [{ id: 'c1', name: 'delete_file', argumentsJson: JSON.stringify({ path: 'src/b_renamed.ts' }) }],
      messagesDenied,
      deniedBoard,
      () => {}
    )
    assert.match(messagesDenied[0].content, /отклон/i)
    await fs.stat(path.join(dir, 'src/b_renamed.ts'))

    const approvedBoard = makeBoard(dir, {
      accessMode: 'automatic',
      confirmAction: async () => true
    })
    const messagesApproved = []
    await ToolExecutor.executeCalls(
      agent,
      [{ id: 'c2', name: 'delete_file', argumentsJson: JSON.stringify({ path: 'src/b_renamed.ts' }) }],
      messagesApproved,
      approvedBoard,
      () => {}
    )
    await assert.rejects(() => fs.stat(path.join(dir, 'src/b_renamed.ts')))
    assert.ok(deleteTool.getExecutionPolicy().mutates)

    // read-only mode blocks edit_file
    const roBoard = makeBoard(dir, { accessMode: 'read-only' })
    const roMessages = []
    await ToolExecutor.executeCalls(
      agent,
      [{ id: 'c3', name: 'write_file', argumentsJson: JSON.stringify({ path: 'src/c.ts', content: 'x' }) }],
      roMessages,
      roBoard,
      () => {}
    )
    assert.match(roMessages[0].content, /только для чтения/i)
  } finally {
    await fs.rm(dir, { recursive: true, force: true })
  }
})

test('ContextCompactor ignores stage_message when counting keepRecentTools and toolDefs stay compact', async () => {
  const { ContextCompactor } = load('src/main/agent/core/ContextCompactor.ts')
  const { ToolExecutor } = load('src/main/agent/core/ToolExecutor.ts')
  const { ZipplyAgent } = load('src/main/agent/agents/ZipplyAgent.ts')

  const defs = ToolExecutor.buildToolDefs(new ZipplyAgent())
  const totalChars = JSON.stringify(defs).length
  assert.ok(totalChars < 9500, `Expected compact toolDefs < 9500 chars, got ${totalChars}`)

  const longOutput = name => `${name}:${'x'.repeat(700)}`
  const messages = [
    { role: 'system', content: 'sys' },
    { role: 'user', content: 'go' },
    { role: 'tool', tool_call_id: 't1', name: 'read_file', content: longOutput('old1') },
    { role: 'tool', tool_call_id: 't2', name: 'read_file', content: longOutput('keep1') },
    { role: 'tool', tool_call_id: 's1', name: 'stage_message', content: 'ok' },
    { role: 'tool', tool_call_id: 't3', name: 'read_file', content: longOutput('keep2') },
    { role: 'tool', tool_call_id: 't4', name: 'grep_files', content: longOutput('keep3') },
    { role: 'tool', tool_call_id: 's2', name: 'stage_message', content: 'ok' },
    { role: 'tool', tool_call_id: 't5', name: 'list_dir', content: longOutput('keep4') }
  ]
  const compacted = await ContextCompactor.compactAsync(messages, {
    maxContextTokens: 1350,
    maxTokens: 100,
    summarize: async () => 'summary'
  })
  const byId = new Map(compacted.filter(m => m.role === 'tool').map(m => [m.tool_call_id, m.content]))
  assert.match(byId.get('t1') || '', /^\[masked tool=read_file /)
  assert.equal(byId.get('t2'), longOutput('keep1'))
  assert.equal(byId.get('t3'), longOutput('keep2'))
  assert.equal(byId.get('t4'), longOutput('keep3'))
  assert.equal(byId.get('t5'), longOutput('keep4'))
})

test('ToolExecutor.buildToolDefs flattens edit_file for editMode hashline/string and ReadFileTool omits hash tags in string mode', async () => {
  const { ToolExecutor } = load('src/main/agent/core/ToolExecutor.ts')
  const { ZipplyAgent } = load('src/main/agent/agents/ZipplyAgent.ts')
  const { ReadFileTool } = load('src/main/agent/tools/ReadFileTool.ts')
  const { Blackboard } = load('src/main/agent/core/Blackboard.ts')

  const agent = new ZipplyAgent()
  const hashDefs = ToolExecutor.buildToolDefs(agent, [], false, { editMode: 'hashline' })
  const hashEdit = hashDefs.find(d => d.function.name === 'edit_file')
  assert.deepEqual(Object.keys(hashEdit.function.parameters.properties).sort(), ['anchor_edits', 'path'])

  const strDefs = ToolExecutor.buildToolDefs(agent, [], false, { editMode: 'string' })
  const strEdit = strDefs.find(d => d.function.name === 'edit_file')
  assert.deepEqual(Object.keys(strEdit.function.parameters.properties).sort(), ['new_string', 'old_string', 'path', 'replace_all'])

  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'zipply-editmode-'))
  try {
    await fs.writeFile(path.join(dir, 'x.ts'), 'const a = 1\nconst b = 2\n')
    const board = new Blackboard()
    board.setArtifact('config', { workspacePath: dir, accessMode: 'automatic', editMode: 'string' })
    board.setArtifact('readFileHashes', new Map(), false)
    const readTool = new ReadFileTool()
    const res = await readTool.execute(JSON.stringify({ path: 'x.ts' }), board)
    assert.match(res.formattedContent, /1\|const a = 1/)
    assert.doesNotMatch(res.formattedContent, /1#[0-9A-Z]{2}\|/)
  } finally {
    await fs.rm(dir, { recursive: true, force: true })
  }
})

test('File tools provide compact error hints, self-healing fallbacks, and context-lean outputs', async () => {
  const { ReadFileTool } = load('src/main/agent/tools/ReadFileTool.ts')
  const { WriteFileTool } = load('src/main/agent/tools/WriteFileTool.ts')
  const { EditFileTool } = load('src/main/agent/tools/EditFileTool.ts')
  const { ListDirTool } = load('src/main/agent/tools/ListDirTool.ts')
  const { FindFilesTool } = load('src/main/agent/tools/FindFilesTool.ts')
  const { GrepFilesTool } = load('src/main/agent/tools/GrepFilesTool.ts')
  const { MoveFileTool } = load('src/main/agent/tools/MoveFileTool.ts')

  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'zipply-harness-hints-'))
  try {
    await fs.mkdir(path.join(dir, 'packages/core/sub'), { recursive: true })
    await fs.mkdir(path.join(dir, 'only-hidden'), { recursive: true })
    await fs.writeFile(path.join(dir, 'only-hidden/.env'), 'SECRET=1\n')
    await fs.writeFile(path.join(dir, 'packages/core/sub/ServiceWorker.ts'), 'export function registerWorker(url: string) {\n  return fetch(url)\n}\n')

    const board = makeBoard(dir)
    const readTool = new ReadFileTool()
    const writeTool = new WriteFileTool()
    const editTool = new EditFileTool()
    const listTool = new ListDirTool()
    const findTool = new FindFilesTool()
    const grepTool = new GrepFilesTool()
    const moveTool = new MoveFileTool()

    // 1. read_file on dir peeks contents; past-EOF hints last page offset
    const dirRead = await readTool.execute(JSON.stringify({ path: 'packages/core/sub' }), board)
    assert.equal(dirRead.error, true)
    assert.match(dirRead.formattedContent, /ServiceWorker\.ts/)

    const pastEof = await readTool.execute(JSON.stringify({ path: 'packages/core/sub/ServiceWorker.ts', offset: 99 }), board)
    assert.equal(pastEof.error, true)
    assert.match(pastEof.formattedContent, /offset=1/)

    // 2. list_dir explains hidden-only folder and suggests similar dir on ENOENT
    const hiddenOnly = await listTool.execute(JSON.stringify({ path: 'only-hidden' }), board)
    assert.equal(hiddenOnly.success, true)
    assert.match(hiddenOnly.formattedContent, /include_hidden:\s*true/)

    const missingDir = await listTool.execute(JSON.stringify({ path: 'packages/cor' }), board)
    assert.equal(missingDir.error, true)
    assert.match(missingDir.formattedContent, /packages\/core/)

    // 3. find_files auto-expands sub/*.ts -> **/sub/*.ts and hints similar file on zero match
    const nestedFound = await findTool.execute(JSON.stringify({ pattern: 'sub/*.ts' }), board)
    assert.equal(nestedFound.success, true)
    assert.match(nestedFound.formattedContent, /ServiceWorker\.ts/)
    assert.match(nestedFound.formattedContent, /\*\*\/sub\/\*\.ts/)

    const nearMiss = await findTool.execute(JSON.stringify({ pattern: '*ServicWorkr*' }), board)
    assert.equal(nearMiss.success, true)
    assert.match(nearMiss.formattedContent, /ServiceWorker\.ts/)

    // 4. grep_files gives literal:true hint on bad regex, glob wildcard hint, and enforces 24KB budget
    const badRegex = await grepTool.execute(JSON.stringify({ pattern: 'registerWorker(' }), board)
    assert.equal(badRegex.error, true)
    assert.match(badRegex.formattedContent, /literal:\s*true/)

    const bareExtGlob = await grepTool.execute(JSON.stringify({ pattern: 'registerWorker', glob: 'ts' }), board)
    assert.equal(bareExtGlob.success, true)
    assert.match(bareExtGlob.formattedContent, /\*\.ts/)

    // Create 30 noisy files (~1.5KB matching lines total per file) to confirm 24KB cap stops context explosion
    await fs.mkdir(path.join(dir, 'noisy'), { recursive: true })
    const longLine = `const matchNoise = "${'x'.repeat(260)}"`
    const filePayload = Array.from({ length: 12 }, () => longLine).join('\n')
    for (let i = 0; i < 30; i++) {
      await fs.writeFile(path.join(dir, `noisy/f${String(i).padStart(2, '0')}.ts`), filePayload)
    }
    const cappedGrep = await grepTool.execute(JSON.stringify({
      path: 'noisy',
      pattern: 'matchNoise',
      max_results: 200
    }), board)
    assert.equal(cappedGrep.success, true)
    assert.ok(cappedGrep.formattedContent.length < 26_000, `Expected <=26KB, got ${cappedGrep.formattedContent.length}`)
    assert.match(cappedGrep.formattedContent, /усечён/i)

    // 5. write_file new big file stays compact without echoing full 200-line diff
    const bigContent = Array.from({ length: 120 }, (_, i) => `export const line${i} = ${i}`).join('\n')
    const bigWrite = await writeTool.execute(JSON.stringify({ path: 'noisy/big.ts', content: bigContent }), board)
    assert.equal(bigWrite.success, true)
    assert.ok(bigWrite.formattedContent.length < 1200, `Expected compact write output, got ${bigWrite.formattedContent.length}`)

    // 6. edit_file shows closest hashline window on near-miss & warns on copied LINE#HASH| prefixes
    await readTool.execute(JSON.stringify({ path: 'packages/core/sub/ServiceWorker.ts' }), board)
    const nearEdit = await editTool.execute(JSON.stringify({
      path: 'packages/core/sub/ServiceWorker.ts',
      old_string: 'export function registerWorker(url: string) {\n  return fetch(url, { cache: "no-store" })\n}',
      new_string: 'export function registerWorker(url: string) {\n  return fetch(url, { mode: "cors" })\n}'
    }), board)
    assert.equal(nearEdit.error, true)
    assert.match(nearEdit.formattedContent, /Ближайший фрагмент/)
    assert.match(nearEdit.formattedContent, /\d+#[0-9A-Z]{2}\|/)

    const hashlineCopyEdit = await editTool.execute(JSON.stringify({
      path: 'packages/core/sub/ServiceWorker.ts',
      old_string: '1#ZZ|export function registerWorker',
      new_string: 'export function registerWorker2'
    }), board)
    assert.equal(hashlineCopyEdit.error, true)
    assert.match(hashlineCopyEdit.formattedContent, /НОМЕР#ХЭШ\|/)

    // 7. move_file blocks directory-into-self move cleanly
    const selfMove = await moveTool.execute(JSON.stringify({
      source: 'packages/core',
      destination: 'packages/core/sub/inside'
    }), board)
    assert.equal(selfMove.error, true)
    assert.match(selfMove.formattedContent, /внутрь самой себя/)
  } finally {
    await fs.rm(dir, { recursive: true, force: true })
  }
})

test('WebFetchTool extracts HTML/JSON with offset pagination and blocks private hosts', async () => {
  const { WebFetchTool } = load('src/main/agent/tools/WebFetchTool.ts')
  const { Blackboard } = load('src/main/agent/core/Blackboard.ts')
  const board = new Blackboard()

  const html = '<html><head><title>API Docs</title><script>evil()</script></head><body><h1>Heading</h1><p>Hello <a href="/guide">Guide</a>.</p></body></html>'
  const tool = new WebFetchTool(async url => {
    return new Response(html, { status: 200, headers: { 'content-type': 'text/html; charset=utf-8' } })
  }, true)

  const ok = await tool.execute(JSON.stringify({ url: 'https://example.com/docs', max_chars: 500 }), board)
  assert.equal(ok.success, true)
  assert.match(ok.formattedContent, /# API Docs/)
  assert.match(ok.formattedContent, /# Heading/)
  assert.match(ok.formattedContent, /\[Guide\]\(https:\/\/example\.com\/guide\)/)
  assert.doesNotMatch(ok.formattedContent, /evil\(\)/)

  const ssrf = await tool.execute(JSON.stringify({ url: 'http://127.0.0.1:8080/secret' }), board)
  assert.equal(ssrf.error, true)
  assert.match(ssrf.formattedContent, /приватному IP/)

  const localHost = await tool.execute(JSON.stringify({ url: 'http://localhost:3000/' }), board)
  assert.equal(localHost.error, true)
  assert.match(localHost.formattedContent, /запрещён/)
})

test('AskUserTool, ReadFileTool batch paths, GrepFilesTool offset, EditFileTool duplicate anchors, and ToolExecutor targeted cache work', async () => {
  const { AskUserTool } = load('src/main/agent/tools/AskUserTool.ts')
  const { ReadFileTool } = load('src/main/agent/tools/ReadFileTool.ts')
  const { GrepFilesTool } = load('src/main/agent/tools/GrepFilesTool.ts')
  const { EditFileTool } = load('src/main/agent/tools/EditFileTool.ts')
  const { WriteFileTool } = load('src/main/agent/tools/WriteFileTool.ts')
  const { ZipplyAgent } = load('src/main/agent/agents/ZipplyAgent.ts')
  const { ToolExecutor } = load('src/main/agent/core/ToolExecutor.ts')

  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'zipply-enhanced-tools-'))
  try {
    await fs.writeFile(path.join(dir, 'a.ts'), 'export const a = 1\n')
    await fs.writeFile(path.join(dir, 'b.ts'), 'export const b = 2\n')
    await fs.writeFile(path.join(dir, 'dup.ts'), 'const val = 10\nconst other = 2\nconst val = 10\n')
    await fs.writeFile(path.join(dir, 'grep.txt'), 'hit one\nhit two\nhit three\n')

    // 1. AskUserTool single + cancel
    const askTool = new AskUserTool()
    const askBoard = makeBoard(dir, { askUser: async () => 'Вариант B' })
    const askRes = await askTool.execute(JSON.stringify({ question: 'Какая БД?', options: ['SQLite', 'Вариант B'] }), askBoard)
    assert.equal(askRes.success, true)
    assert.match(askRes.formattedContent, /Вариант B/)

    // 2. ReadFileTool batch paths[]
    const readTool = new ReadFileTool()
    const board = makeBoard(dir)
    const batchRead = await readTool.execute(JSON.stringify({ paths: ['a.ts', 'b.ts'] }), board)
    assert.equal(batchRead.success, true)
    assert.match(batchRead.formattedContent, /a\.ts/)
    assert.match(batchRead.formattedContent, /b\.ts/)
    assert.match(batchRead.formattedContent, /export const b = 2/)

    // 3. EditFileTool shows LINE#HASH anchors on duplicate matches
    await readTool.execute(JSON.stringify({ path: 'dup.ts' }), board)
    const editTool = new EditFileTool()
    const dupErr = await editTool.execute(JSON.stringify({ path: 'dup.ts', old_string: 'const val = 10', new_string: 'const val = 99' }), board)
    assert.equal(dupErr.error, true)
    assert.match(dupErr.formattedContent, /Якоря совпадений/)
    assert.match(dupErr.formattedContent, /1#[0-9A-Z]{2}\|const val = 10/)
    assert.match(dupErr.formattedContent, /3#[0-9A-Z]{2}\|const val = 10/)

    // 4. GrepFilesTool offset pagination
    const grepTool = new GrepFilesTool()
    const p1 = await grepTool.execute(JSON.stringify({ path: 'grep.txt', pattern: 'hit', max_results: 2, offset: 0 }), board)
    assert.equal(p1.data.nextOffset, 2)
    const p2 = await grepTool.execute(JSON.stringify({ path: 'grep.txt', pattern: 'hit', max_results: 2, offset: 2 }), board)
    assert.match(p2.formattedContent, /3: hit three/)
    assert.doesNotMatch(p2.formattedContent, /1: hit one/)

    // 5. ToolExecutor retains cache for untouched read_file across unrelated write_file
    const agent = new ZipplyAgent()
    const cache = new Map()
    await ToolExecutor.executeCalls(agent, [
      { id: 'c1', name: 'read_file', argumentsJson: JSON.stringify({ path: 'a.ts' }) },
      { id: 'c2', name: 'read_file', argumentsJson: JSON.stringify({ path: 'b.ts' }) }
    ], [], board, () => {}, undefined, cache)
    assert.equal(cache.size, 2)
    await ToolExecutor.executeCalls(agent, [
      { id: 'c3', name: 'write_file', argumentsJson: JSON.stringify({ path: 'new_unrelated.ts', content: 'export const n = 1\n' }) }
    ], [], board, () => {}, undefined, cache)
    // Cache entries for a.ts and b.ts stay intact!
    assert.equal(cache.size, 2)
  } finally {
    await fs.rm(dir, { recursive: true, force: true })
  }
})

test('ReadFileTool returns actionable error with received payload when path and paths are omitted', () => {
  const { ReadFileTool } = load('src/main/agent/tools/ReadFileTool.ts')
  const tool = new ReadFileTool()
  const err = tool.validate('{"limit": 130}')
  assert.ok(err)
  assert.match(err, /Получено: \{"limit": 130\}/)
  assert.match(err, /"path": "src\/file\.ts"/)
})

test('EditFileTool.validate returns specific field-alias hints for common AI mistakes', () => {
  const { EditFileTool } = load('src/main/agent/tools/EditFileTool.ts')
  const tool = new EditFileTool()

  const pathErr = tool.validate(JSON.stringify({ file_path: 'a.ts', old_string: 'a', new_string: 'b' }))
  assert.ok(pathErr)
  assert.match(pathErr, /имя поля 'path'/)

  const textErr = tool.validate(JSON.stringify({ path: 'a.ts', old_text: 'a', new_text: 'b' }))
  assert.ok(textErr)
  assert.match(textErr, /'old_string'\/'new_string' вместо 'old_text'\/'new_text'/)
})

test('ReadFileTool hints last read file on missing path, EditFileTool ignores empty edits/anchor_edits, and GrepFilesTool clamps context_lines > 5', async () => {
  const { ReadFileTool } = load('src/main/agent/tools/ReadFileTool.ts')
  const { EditFileTool } = load('src/main/agent/tools/EditFileTool.ts')
  const { GrepFilesTool } = load('src/main/agent/tools/GrepFilesTool.ts')
  const { Blackboard } = load('src/main/agent/core/Blackboard.ts')

  const editTool = new EditFileTool()
  assert.equal(
    editTool.validate(JSON.stringify({ path: 'a.ts', old_string: 'a', new_string: 'b', edits: [], anchor_edits: [] })),
    null
  )

  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'zipply-tool-hints-'))
  try {
    await fs.writeFile(path.join(dir, 'sample.txt'), 'line1\nline2\nMATCH\nline4\nline5\nline6\nline7\nline8\n')
    const board = new Blackboard()
    board.setArtifact('config', { workspacePath: dir, accessMode: 'automatic' })
    board.setArtifact('readFileHashes', new Map(), false)
    const readTool = new ReadFileTool()
    await readTool.execute(JSON.stringify({ path: 'sample.txt' }), board)
    const missingPathRes = await readTool.execute(JSON.stringify({ limit: 50 }), board)
    assert.equal(missingPathRes.error, true)
    assert.match(missingPathRes.formattedContent, /sample\.txt/)

    const grepTool = new GrepFilesTool()
    assert.equal(grepTool.validate(JSON.stringify({ pattern: 'MATCH', context_lines: 12 })), null)
    const grepRes = await grepTool.execute(JSON.stringify({ pattern: 'MATCH', context_lines: 12 }), board)
    assert.ok(!grepRes.error)
    assert.match(grepRes.formattedContent, /MATCH/)
  } finally {
    await fs.rm(dir, { recursive: true, force: true })
  }
})

test('ReadFileTool supports odt/rtf/pptx/ods/audio, CSV structure hint, and PromptProviders routing hint', async () => {
  const { ReadFileTool } = load('src/main/agent/tools/ReadFileTool.ts')
  const { ToolStrategyProvider } = load('src/main/agent/core/PromptProviders.ts')
  const { zipSync, strToU8 } = require('fflate')

  const tool = new ReadFileTool()
  assert.match(tool.description, /PPTX/)
  assert.match(tool.description, /ODT/)
  assert.match(tool.description, /ODS/)

  const promptHint = ToolStrategyProvider.render({ isSubagent: false })
  assert.match(promptHint, /PDF\/Office\/CSV/i)
  const subPromptHint = ToolStrategyProvider.render({ isSubagent: true })
  assert.match(subPromptHint, /read_file/)

  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'zipply-read-office-'))
  try {
    const board = makeBoard(dir)

    await fs.writeFile(path.join(dir, 'data.csv'), 'id;name;score\n1;Alice;10\n2;Bob;20\n', 'utf8')
    const csvRes = await tool.execute(JSON.stringify({ path: 'data.csv', offset: 1, limit: 10 }), board)
    assert.equal(csvRes.success, true)
    assert.match(csvRes.formattedContent, /CSV\/TSV: разделитель «;», колонок: 3, строк: 4/)

    await fs.writeFile(path.join(dir, 'note.rtf'), '{\\rtf1\\ansi RTF Body\\par}', 'latin1')
    const rtfRes = await tool.execute(JSON.stringify({ path: 'note.rtf' }), board)
    assert.equal(rtfRes.success, true)
    assert.match(rtfRes.formattedContent, /RTF Body/)

    await fs.writeFile(path.join(dir, 'audio.mp3'), Buffer.from([0x49, 0x44, 0x33, 0x03, 0x00]))
    const audRes = await tool.execute(JSON.stringify({ path: 'audio.mp3' }), board)
    assert.equal(audRes.success, true)
    assert.match(audRes.formattedContent, /audio\/mpeg/i)

    const odsXml = `<?xml version="1.0" encoding="UTF-8"?>
    <office:document-content xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0"
      xmlns:table="urn:oasis:names:tc:opendocument:xmlns:table:1.0"
      xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0">
      <office:body><office:spreadsheet>
        <table:table table:name="Data">
          <table:table-row>
            <table:table-cell office:value-type="string"><text:p>Key</text:p></table:table-cell>
            <table:table-cell office:value-type="string"><text:p>Val</text:p></table:table-cell>
          </table:table-row>
        </table:table>
      </office:spreadsheet></office:body>
    </office:document-content>`
    await fs.writeFile(path.join(dir, 'sheet.ods'), Buffer.from(zipSync({ 'content.xml': strToU8(odsXml) })))
    const odsRes = await tool.execute(JSON.stringify({ path: 'sheet.ods' }), board)
    assert.equal(odsRes.success, true)
    assert.match(odsRes.formattedContent, /Key\tVal/)
  } finally {
    await fs.rm(dir, { recursive: true, force: true })
  }
})

test('failed ranges and skipped batch members do not authorize a later overwrite', async () => {
  const { ZipplyAgent } = load('src/main/agent/agents/ZipplyAgent.ts')
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'zipply-read-versions-'))
  try {
    const board = makeBoard(dir), agent = new ZipplyAgent()
    const read = agent.getHandler('read_file'), write = agent.getHandler('write_file')
    const run = (tool, args) => tool.execute(JSON.stringify(args), board)
    await fs.writeFile(path.join(dir, 'a.txt'), 'old\r\n')
    await run(read, { path: 'a.txt' })
    await fs.writeFile(path.join(dir, 'a.txt'), 'new\r\n')
    assert.equal((await run(read, { path: 'a.txt', offset: 99 })).error, true)
    assert.equal((await run(read, { path: 'a.txt', column: 99 })).error, true)
    assert.equal((await run(write, { path: 'a.txt', content: 'lost' })).error, true)
    assert.equal(await fs.readFile(path.join(dir, 'a.txt'), 'utf8'), 'new\r\n')
    assert.equal((await run(read, { path: 'a.txt', column: 1, char_limit: 2 })).success, true)
    assert.equal((await run(write, { path: 'a.txt', content: 'ok' })).success, true)
    await fs.writeFile(path.join(dir, 'huge.txt'), Array.from({length: 90}, () => 'x'.repeat(350)).join('\n'))
    await fs.writeFile(path.join(dir, 'b.txt'), 'secret')
    const batch = await run(read, { paths: ['huge.txt', 'b.txt'] })
    assert.match(batch.formattedContent, /Пропущено/)
    assert.equal((await run(write, { path: 'b.txt', content: 'lost' })).error, true)
    assert.equal(await fs.readFile(path.join(dir, 'b.txt'), 'utf8'), 'secret')
    assert.equal((await run(read, { path: 'b.txt' })).success, true)
    assert.equal((await run(write, { path: 'b.txt', content: 'ok' })).success, true)
  } finally { await fs.rm(dir, { recursive: true, force: true }) }
})

test('move protects a changed destination and concurrent edits are serialized', async () => {
  const { ZipplyAgent } = load('src/main/agent/agents/ZipplyAgent.ts')
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'zipply-move-versions-'))
  try {
    const board = makeBoard(dir), agent = new ZipplyAgent()
    const read = agent.getHandler('read_file'), move = agent.getHandler('move_file'), write = agent.getHandler('write_file')
    const run = (tool, args) => tool.execute(JSON.stringify(args), board)
    await fs.writeFile(path.join(dir, 'a'), 'source')
    await fs.writeFile(path.join(dir, 'b'), 'old')
    await run(read, { paths: ['a', 'b'] })
    await fs.writeFile(path.join(dir, 'b'), 'user')
    assert.equal((await run(move, { source: 'a', destination: 'b', overwrite: true })).error, true)
    assert.equal(await fs.readFile(path.join(dir, 'a'), 'utf8'), 'source')
    assert.equal(await fs.readFile(path.join(dir, 'b'), 'utf8'), 'user')
    await run(read, { path: 'b' })
    const writes = await Promise.all(['one', 'two'].map(content => run(write, { path: 'b', content })))
    assert.equal(writes.filter(r => r.success).length, 1)
    assert.equal(writes.filter(r => r.error).length, 1)
  } finally { await fs.rm(dir, { recursive: true, force: true }) }
})

test('read cache binds versions to returned bytes and directory searches stay current', async () => {
  const { ZipplyAgent } = load('src/main/agent/agents/ZipplyAgent.ts')
  const { ToolExecutor } = load('src/main/agent/core/ToolExecutor.ts')
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'zipply-cache-versions-'))
  try {
    const board = makeBoard(dir), agent = new ZipplyAgent(), cache = new Map()
    const read = agent.getHandler('read_file'), original = read.execute.bind(read)
    await fs.writeFile(path.join(dir, 'a.txt'), 'OLD')
    let once = true
    read.execute = async (...args) => { const result = await original(...args); if (once) { once = false; await fs.writeFile(path.join(dir, 'a.txt'), 'NEW') } return result }
    const call = async (name, args) => { const messages = []; await ToolExecutor.executeCalls(agent, [{ id: 'x', name, argumentsJson: JSON.stringify(args) }], messages, board, () => {}, undefined, cache); return messages[0].content }
    assert.match(await call('read_file', { path: 'a.txt' }), /OLD/)
    assert.match(await call('read_file', { path: 'a.txt' }), /NEW/)
    await fs.mkdir(path.join(dir, 'sub'))
    await call('list_dir', { path: '.' })
    await call('find_files', { pattern: '**/*.txt' })
    await fs.writeFile(path.join(dir, 'sub', 'two.txt'), 'x')
    assert.match(await call('list_dir', { path: '.' }), /two\.txt/)
    assert.match(await call('find_files', { pattern: '**/*.txt' }), /two\.txt/)
    assert.equal(cache.size, 1)
  } finally { await fs.rm(dir, { recursive: true, force: true }) }
})

test('read verification errors stop mutations and cross-device moves preserve checked versions', async () => {
  const { ZipplyAgent } = load('src/main/agent/agents/ZipplyAgent.ts')
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'zipply-io-check-'))
  const originalRead = fs.readFile, originalRename = fs.rename
  try {
    const board = makeBoard(dir), agent = new ZipplyAgent()
    const run = (name, args) => agent.getHandler(name).execute(JSON.stringify(args), board)
    const src = path.join(dir, 'a'), dst = path.join(dir, 'b')
    await fs.writeFile(src, 'source'); await fs.writeFile(dst, 'destination')
    await run('read_file', { paths: ['a', 'b'] })
    fs.readFile = async (p, ...args) => { if (String(p) === dst) { const e = new Error('injected EIO'); e.code = 'EIO'; throw e } return originalRead(p, ...args) }
    const refused = await run('move_file', { source: 'a', destination: 'b', overwrite: true })
    assert.equal(refused.error, true)
    fs.readFile = originalRead
    assert.equal(await fs.readFile(src, 'utf8'), 'source')
    assert.equal(await fs.readFile(dst, 'utf8'), 'destination')
    fs.rename = async (from, to) => { if (String(from) !== src) return originalRename(from, to); const e = new Error('cross-device'); e.code = 'EXDEV'; throw e }
    assert.equal((await run('move_file', { source: 'a', destination: 'b', overwrite: true })).success, true)
    assert.equal(await fs.readFile(dst, 'utf8'), 'source')
    fs.rename = originalRename
    assert.equal((await run('write_file', { path: 'b', content: 'changed' })).success, true)
  } finally { fs.readFile = originalRead; fs.rename = originalRename; await fs.rm(dir, { recursive: true, force: true }) }
})

test('large text reads and partial batches are not cached', async () => {
  const { ZipplyAgent } = load('src/main/agent/agents/ZipplyAgent.ts')
  const { ToolExecutor } = load('src/main/agent/core/ToolExecutor.ts')
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'zipply-large-cache-'))
  try {
    const board = makeBoard(dir), agent = new ZipplyAgent(), cache = new Map()
    const file = path.join(dir, 'large.txt')
    const call = async args => { const messages = []; await ToolExecutor.executeCalls(agent, [{ id: 'x', name: 'read_file', argumentsJson: JSON.stringify(args) }], messages, board, () => {}, undefined, cache); return messages[0].content }
    await fs.writeFile(file, 'OLD\n' + 'x'.repeat(2_000_001))
    assert.match(await call({ path: 'large.txt', limit: 1 }), /OLD/)
    assert.equal(cache.size, 0)
    await fs.writeFile(file, 'NEW\n' + 'x'.repeat(2_000_001))
    assert.match(await call({ path: 'large.txt', limit: 1 }), /NEW/)
    await fs.writeFile(path.join(dir, 'small.txt'), 'small')
    await call({ paths: ['small.txt', 'missing.txt'] })
    assert.equal(cache.size, 0)
  } finally { await fs.rm(dir, { recursive: true, force: true }) }
})
