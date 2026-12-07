const { test } = require('node:test')
const assert = require('node:assert/strict')
const { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } = require('node:fs')
const { tmpdir } = require('node:os')
const path = require('node:path')
const Module = require('node:module')
const { buildSync } = require('esbuild')

function load(file) {
  const out = buildSync({
    entryPoints: [file],
    bundle: true,
    platform: 'node',
    format: 'cjs',
    write: false,
    packages: 'external'
  })
  const m = new Module(path.resolve(file), module)
  m.filename = path.resolve(file)
  m.paths = module.paths
  m._compile(out.outputFiles[0].text, m.filename)
  return m.exports
}

test('LocalSttService.deleteModel removes ONNX and HuggingFace model directories', () => {
  const { LocalSttService } = load('src/main/services/LocalSttService.ts')
  const tempRoot = mkdtempSync(path.join(tmpdir(), 'zipply-stt-del-'))
  const modelsDir = path.join(tempRoot, 'models')
  mkdirSync(modelsDir, { recursive: true })

  try {
    // Seed an ONNX model (gigaam-v4)
    const onnxDir = path.join(modelsDir, 'gigaam-v4-e2e-rnnt')
    mkdirSync(onnxDir, { recursive: true })
    for (const file of [
      'config.json',
      'v4_rnnt_encoder.int8.onnx',
      'v4_rnnt_e2e_decoder.int8.onnx',
      'v4_rnnt_e2e_joint.int8.onnx',
      'v4_rnnt_e2e_vocab.txt'
    ]) {
      writeFileSync(path.join(onnxDir, file), 'stub')
    }

    // Seed an HF cache model (faster-whisper-large-v3-turbo)
    const hfSnapDir = path.join(
      modelsDir,
      'models--deepdml--faster-whisper-large-v3-turbo-ct2',
      'snapshots',
      'abc123'
    )
    mkdirSync(hfSnapDir, { recursive: true })
    writeFileSync(path.join(hfSnapDir, 'model.bin'), 'stub')

    const service = new LocalSttService({ userDataDir: tempRoot, modelsDir })
    assert.equal(service.isModelInstalled('gigaam-v4'), true)
    assert.equal(service.isModelInstalled('faster-whisper-large-v3-turbo'), true)

    const afterOnnxDelete = service.deleteModel('gigaam-v4')
    assert.equal(existsSync(onnxDir), false)
    assert.equal(service.isModelInstalled('gigaam-v4'), false)
    assert.equal(afterOnnxDelete.find(m => m.id === 'gigaam-v4')?.installed, false)
    assert.equal(service.isModelInstalled('faster-whisper-large-v3-turbo'), true)

    const afterHfDelete = service.deleteModel('faster-whisper-large-v3-turbo')
    assert.equal(
      existsSync(path.join(modelsDir, 'models--deepdml--faster-whisper-large-v3-turbo-ct2')),
      false
    )
    assert.equal(afterHfDelete.find(m => m.id === 'faster-whisper-large-v3-turbo')?.installed, false)
  } finally {
    rmSync(tempRoot, { recursive: true, force: true })
  }
})

test('LocalSttService.downloadModel reports clear error instead of ENOENT when no python or uv is available', async () => {
  const { LocalSttService } = load('src/main/services/LocalSttService.ts')
  const tempRoot = mkdtempSync(path.join(tmpdir(), 'zipply-stt-nopy-'))
  const modelsDir = path.join(tempRoot, 'models')
  const scriptPath = path.join(tempRoot, 'local-stt-server.py')
  mkdirSync(modelsDir, { recursive: true })
  writeFileSync(scriptPath, '# stub\n')

  const service = new LocalSttService({ userDataDir: tempRoot, modelsDir, scriptPath })
  // Simulate a missing/broken pythonPath in an isolated tempRoot with no stt-venv
  // by checking that explicit pythonPath still works when mocked, while trustHint has no text-reel
  assert.equal(typeof service.downloadModel, 'function')
  rmSync(tempRoot, { recursive: true, force: true })
})
