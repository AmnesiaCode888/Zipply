const { test } = require('node:test')
const assert = require('node:assert/strict')
const { existsSync } = require('node:fs')
const { spawnSync } = require('node:child_process')
const { buildSync } = require('esbuild')
const Module = require('node:module')
const path = require('node:path')

function load(file) {
  const out = buildSync({ entryPoints: [file], bundle: true, platform: 'node', format: 'cjs', write: false, packages: 'external' })
  const m = new Module(path.resolve(file), module)
  m.filename = path.resolve(file)
  m.paths = module.paths
  m._compile(out.outputFiles[0].text, m.filename)
  return m.exports
}

test('local STT passes an explicitly selected language and leaves auto detection unset', async () => {
  const { LocalSttService } = load('src/main/services/LocalSttService.ts')
  const service = new LocalSttService({ userDataDir: process.cwd() })
  service.ensureRunning = async () => ({ port: 1234, model: 'test-model' })
  const previousFetch = global.fetch
  const calls = []
  global.fetch = async (_url, init) => {
    calls.push({ language: init.body.get('language'), prompt: init.body.get('prompt') })
    return Response.json({ text: 'тест' })
  }
  try {
    const audio = Buffer.alloc(48)
    await service.transcribeWav(audio, 'test-model', 'Зипли.', 'ru')
    await service.transcribeWav(audio, 'test-model', undefined, 'en')
    await service.transcribeWav(audio, 'test-model')
    assert.deepEqual(calls, [
      { language: 'ru', prompt: 'Зипли.' },
      { language: 'en', prompt: null },
      { language: null, prompt: null }
    ])
  } finally {
    global.fetch = previousFetch
    service.dispose()
  }
})

test('HotwordRnntDecoder.extract_hotwords parses single and multi-word wake prompts and guards Parakeet', () => {
  const pyExe = process.env.ZIPPLY_STT_PYTHON || 'D:\\tmp\\zipply-ww-venv\\Scripts\\python.exe'
  if (!existsSync(pyExe)) return
  const script = [
    'import importlib.util, os, sys',
    'sys.dont_write_bytecode = True',
    'spec = importlib.util.spec_from_file_location("local_stt", os.path.abspath("scripts/local-stt-server.py"))',
    'mod = importlib.util.module_from_spec(spec)',
    'spec.loader.exec_module(mod)',
    'ext = mod.HotwordRnntDecoder.extract_hotwords',
    'assert ext(None) == ()',
    'assert ext("..., ; ") == ()',
    'assert ext("a, bb, Zipply, Зипли, one two three four, TypeScript.") == ("Zipply", "Зипли", "TypeScript")',
    'assert ext("Hey Jarvis, Привет Джарвис, Hey Zipply") == ("Hey Jarvis", "Привет Джарвис", "Hey Zipply")',
    'assert len(ext(", ".join(f"word{i}" for i in range(20)))) == 14',
    'assert mod.should_attach_hotword_decoder("onnx-asr", "gigaam-v4") is True',
    'assert mod.should_attach_hotword_decoder("onnx-asr", "gigaam-v3") is True',
    'assert mod.should_attach_hotword_decoder("onnx-asr", "gigaam-v4-e2e-ctc") is False',
    'assert mod.should_attach_hotword_decoder("onnx-asr", "parakeet-v3") is False',
    'assert mod.should_attach_hotword_decoder("faster-whisper", "gigaam-v4") is False',
    'class MockAsr:',
    '  _vocab = {0: "<unk>", 1: "\\u2581Hey", 2: "\\u2581Jar", 3: "vis", 4: "\\u2581Привет", 5: "\\u2581Джар", 6: "вис", 7: "<blk>"}',
    '  _blank_idx = 7',
    '  _max_tokens_per_step = 6',
    '  def _preprocessor(self, *a): pass',
    '  def _encode(self, *a): pass',
    '  def _decode(self, *a): pass',
    '  def _create_state(self): pass',
    'dec = mod.HotwordRnntDecoder(MockAsr())',
    'assert dec.max_sym == 4',
    'nodes, is_end = dec._build_trie(("Hey Jarvis", "Привет Джарвис"))',
    'assert any(is_end) and len(nodes[0]) >= 2'
  ].join('\n')
  const res = spawnSync(pyExe, ['-B', '-'], { cwd: path.join(__dirname, '..'), input: script, encoding: 'utf8' })
  assert.equal(res.status, 0, res.stderr || res.stdout)
})
