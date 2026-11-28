const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs/promises')
const Module = require('node:module')
const os = require('node:os')
const path = require('node:path')
const { buildSync } = require('esbuild')

function load(file) {
  const filename = path.resolve(file)
  const built = buildSync({
    entryPoints: [filename],
    bundle: true,
    platform: 'node',
    format: 'cjs',
    write: false,
    packages: 'external',
    logLevel: 'silent'
  })
  const mod = new Module(filename, module)
  mod.filename = filename
  mod.paths = module.paths
  mod._compile(built.outputFiles[0].text, filename)
  return mod.exports
}

test('ToolClassification path containment distinguishes within vs strictly inside', () => {
  const { isWithinDirectory, isStrictlyInsideDirectory } = load('src/main/agent/core/ToolClassification.ts')
  const root = path.resolve('/tmp/workspace-root')
  const child = path.join(root, 'sub', 'file.ts')
  const siblingPrefix = path.resolve('/tmp/workspace-root-2/file.ts')
  const parent = path.resolve('/tmp')

  assert.equal(isWithinDirectory(root, root), true)
  assert.equal(isWithinDirectory(root, child), true)
  assert.equal(isWithinDirectory(root, siblingPrefix), false)
  assert.equal(isWithinDirectory(root, parent), false)

  assert.equal(isStrictlyInsideDirectory(root, root), false)
  assert.equal(isStrictlyInsideDirectory(root, child), true)
  assert.equal(isStrictlyInsideDirectory(root, siblingPrefix), false)
  assert.equal(isStrictlyInsideDirectory(root, parent), false)
})

test('ToolClassification sanitizeUntrustedText, parseToolArgumentsObject, extractPrimaryTargetPath, ensureToolCallIds', () => {
  const {
    FILE_PATH_TOOLS,
    DIR_OR_PATH_TOOLS,
    FILE_TOOLS_ALL,
    WORKSPACE_EDIT_TOOLS,
    SHELL_START_TOOLS,
    SHELL_PROGRESS_TOOLS,
    sanitizeUntrustedText,
    parseToolArgumentsObject,
    extractPrimaryTargetPath,
    ensureToolCallIds
  } = load('src/main/agent/core/ToolClassification.ts')

  assert.equal(FILE_PATH_TOOLS.has('code_intelligence'), true)
  assert.equal(FILE_TOOLS_ALL.has('code_intelligence'), true)
  assert.equal(FILE_TOOLS_ALL.has('read_files'), true)
  for (const name of FILE_PATH_TOOLS) assert.equal(FILE_TOOLS_ALL.has(name), true)
  for (const name of DIR_OR_PATH_TOOLS) assert.equal(FILE_TOOLS_ALL.has(name), true)
  assert.equal(FILE_TOOLS_ALL.has('apply_patch'), false)
  assert.equal(WORKSPACE_EDIT_TOOLS.has('apply_patch'), true)
  assert.equal(SHELL_START_TOOLS.has('exec_command'), true)
  assert.equal(SHELL_PROGRESS_TOOLS.has('process_poll'), true)

  assert.equal(sanitizeUntrustedText('<tag>\n\x00hello\x7f</tag>', 18), '‹tag›  hello ‹/tag')
  assert.equal(parseToolArgumentsObject(''), null)
  assert.equal(parseToolArgumentsObject('   '), null)
  assert.equal(parseToolArgumentsObject('[]'), null)
  assert.equal(parseToolArgumentsObject('null'), null)
  assert.equal(parseToolArgumentsObject('"text"'), null)
  assert.equal(parseToolArgumentsObject('{invalid'), null)
  assert.deepEqual(parseToolArgumentsObject('{"a": 1}'), { a: 1 })

  assert.equal(extractPrimaryTargetPath({ filePath: 'b.ts', path: 'a.ts' }), 'a.ts')
  assert.equal(extractPrimaryTargetPath({ path: '  ', file_path: 'c.ts' }), 'c.ts')
  assert.equal(extractPrimaryTargetPath({ filepath: 'd.ts' }), 'd.ts')
  assert.equal(extractPrimaryTargetPath({ filename: 'e.ts' }), 'e.ts')
  assert.equal(extractPrimaryTargetPath({ file: 'f.ts' }), 'f.ts')
  assert.equal(extractPrimaryTargetPath({}, '.'), '.')

  const calls = [
    { id: 'keep', type: 'function', function: { name: 'a', arguments: '{}' } },
    { id: '', type: 'function', function: { name: 'b', arguments: '{}' } },
    { type: 'function', function: { name: 'c', arguments: '{}' } }
  ]
  ensureToolCallIds(calls)
  assert.equal(calls[0].id, 'keep')
  assert.ok(calls[1].id && calls[1].id.startsWith('call_'))
  assert.ok(calls[2].id && calls[2].id.startsWith('call_'))
  assert.doesNotThrow(() => ensureToolCallIds(undefined))
})

test('skillValidation constants, parseSkillFrontmatter, validateRelativeSkillPath, and normalizeSkillSlugName', () => {
  const {
    MAX_SKILL_BYTES,
    MAX_SUPPORT_FILE_BYTES,
    MAX_SUPPORT_PATH_LENGTH,
    MAX_SUPPORT_FILES,
    SKILL_NAME_PATTERN,
    parseSkillFrontmatter,
    validateRelativeSkillPath,
    normalizeSkillSlugName
  } = load('src/main/agent/skills/skillValidation.ts')

  assert.equal(MAX_SKILL_BYTES, 512 * 1024)
  assert.equal(MAX_SUPPORT_FILE_BYTES, 2 * 1024 * 1024)
  assert.equal(MAX_SUPPORT_PATH_LENGTH, 1024)
  assert.equal(MAX_SUPPORT_FILES, 128)
  assert.equal(SKILL_NAME_PATTERN.test('my-skill-1'), true)
  assert.equal(SKILL_NAME_PATTERN.test('My_Skill'), false)

  const parsed = parseSkillFrontmatter('\uFEFF---\r\nname: my-skill\r\ndescription: Does things.\r\ndisable-model-invocation: true\r\nuser-invocable: false\r\nextra: 1\r\n---\r\nBody text\n')
  assert.equal(parsed.name, 'my-skill')
  assert.equal(parsed.description, 'Does things.')
  assert.equal(parsed.disableModelInvocation, true)
  assert.equal(parsed.userInvocable, false)
  assert.deepEqual(parsed.metadata, { extra: 1 })
  assert.equal(parsed.body, 'Body text\n')

  assert.throws(
    () => parseSkillFrontmatter('---\nname: Bad Name\ndescription: Ok\n---\nBody', { strictName: true }),
    { code: 'INVALID_SKILL_METADATA' }
  )
  assert.throws(
    () => parseSkillFrontmatter('---\nname: ok\ndescription: Ok\n---\n   \n', { requireNonEmptyBody: true }),
    { code: 'INVALID_SKILL_METADATA' }
  )
  assert.throws(
    () => parseSkillFrontmatter('---\na: &anchor 1\nb: *anchor\nname: ok\ndescription: Ok\n---\nBody'),
    { code: 'INVALID_SKILL_METADATA' }
  )

  assert.deepEqual(validateRelativeSkillPath('references/guide.md'), ['references', 'guide.md'])
  assert.deepEqual(validateRelativeSkillPath('SKILL.md'), ['SKILL.md'])
  assert.throws(() => validateRelativeSkillPath('SKILL.md', { forbidRootSkillMd: true }), { code: 'INVALID_SKILL_PATH' })
  assert.deepEqual(validateRelativeSkillPath('nested/SKILL.md', { forbidRootSkillMd: true }), ['nested', 'SKILL.md'])

  for (const badPath of [
    '',
    '/',
    '/etc/passwd',
    'C:foo.txt',
    'a\\b.txt',
    'a/../b.txt',
    './a.txt',
    'a//b.txt',
    'dir/',
    'a\0b.txt',
    'CON',
    'com1.txt',
    'file?.md',
    'trailing.',
    'trailing ',
    'x'.repeat(1025)
  ]) {
    assert.throws(() => validateRelativeSkillPath(badPath), { code: 'INVALID_SKILL_PATH' }, `Expected rejection for ${JSON.stringify(badPath)}`)
  }

  assert.equal(normalizeSkillSlugName('  Café Skill_v2!  '), 'cafe-skill-v2')
})

test('ToolExecutor.executeSequential treats code_intelligence as a file tool and applies external guard', async t => {
  const { ToolExecutor } = load('src/main/agent/core/ToolExecutor.ts')
  const { Blackboard } = load('src/main/agent/core/Blackboard.ts')
  const { CodeIntelligenceTool } = load('src/main/agent/tools/CodeIntelligenceTool.ts')

  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'zipply-ci-guard-'))
  t.after(() => fs.rm(root, { recursive: true, force: true }))
  const workspace = path.join(root, 'workspace')
  const outside = path.join(root, 'outside')
  await fs.mkdir(workspace, { recursive: true })
  await fs.mkdir(outside, { recursive: true })
  const outsideTs = path.join(outside, 'secret.ts')
  const outsidePy = path.join(outside, 'secret.py')
  await fs.writeFile(outsideTs, 'export const x = 1\n')
  await fs.writeFile(outsidePy, 'x = 1\n')

  const realOutsideTs = await fs.realpath(outsideTs)
  const realOutsidePy = await fs.realpath(outsidePy)
  const tool = new CodeIntelligenceTool()
  const fakeAgent = { getHandler: (name) => (name === 'code_intelligence' ? tool : undefined) }

  // 1. Without confirmAction, external code_intelligence read must be denied before tool.execute
  const boardNoConfirm = new Blackboard()
  boardNoConfirm.setArtifact('config', { workspacePath: workspace, accessMode: 'confirm' })
  const msgsNoConfirm = []
  await ToolExecutor.executeCalls(
    fakeAgent,
    [{ id: 'ci-1', name: 'code_intelligence', argumentsJson: JSON.stringify({ operation: 'diagnostics', path: '../outside/secret.ts' }) }],
    msgsNoConfirm,
    boardNoConfirm,
    () => {}
  )
  assert.match(msgsNoConfirm.at(-1).content, /отклонена пользователем или подтверждение недоступно/i)

  // 2. With confirmAction, ToolExecutor prompts with kind='file' and canonicalized external target
  const prompts = []
  const boardDeny = new Blackboard()
  boardDeny.setArtifact('config', {
    workspacePath: workspace,
    accessMode: 'confirm',
    confirmAction: async (action) => {
      prompts.push(action)
      return false
    }
  })
  const msgsDeny = []
  await ToolExecutor.executeCalls(
    fakeAgent,
    [{ id: 'ci-2', name: 'code_intelligence', argumentsJson: JSON.stringify({ operation: 'diagnostics', path: outsideTs }) }],
    msgsDeny,
    boardDeny,
    () => {}
  )
  assert.equal(prompts.length, 1)
  assert.equal(prompts[0].kind, 'file')
  assert.equal(prompts[0].target, realOutsideTs)
  assert.match(msgsDeny.at(-1).content, /отклонена пользователем/i)

  // 3. With mutating language (Python) outside workspace, kind='command' and target=realOutsidePy
  const pyPrompts = []
  const boardPyDeny = new Blackboard()
  boardPyDeny.setArtifact('config', {
    workspacePath: workspace,
    accessMode: 'confirm',
    confirmAction: async (action) => {
      pyPrompts.push(action)
      return false
    }
  })
  const msgsPyDeny = []
  await ToolExecutor.executeCalls(
    fakeAgent,
    [{ id: 'ci-3', name: 'code_intelligence', argumentsJson: JSON.stringify({ operation: 'diagnostics', path: outsidePy }) }],
    msgsPyDeny,
    boardPyDeny,
    () => {}
  )
  assert.equal(pyPrompts.length, 1)
  assert.equal(pyPrompts[0].kind, 'command')
  assert.equal(pyPrompts[0].target, realOutsidePy)

  // 4. Allowed external read roots must NOT bypass code_intelligence external guard (only read_file/read_files allowed)
  const boardAllowedRoot = new Blackboard()
  boardAllowedRoot.setArtifact('config', { workspacePath: workspace, accessMode: 'confirm' })
  boardAllowedRoot.setArtifact('allowedExternalReadRoots', new Set([await fs.realpath(outside)]))
  const msgsAllowedRoot = []
  await ToolExecutor.executeCalls(
    fakeAgent,
    [{ id: 'ci-4', name: 'code_intelligence', argumentsJson: JSON.stringify({ operation: 'diagnostics', path: outsideTs }) }],
    msgsAllowedRoot,
    boardAllowedRoot,
    () => {}
  )
  assert.match(msgsAllowedRoot.at(-1).content, /отклонена пользователем или подтверждение недоступно/i)
})
