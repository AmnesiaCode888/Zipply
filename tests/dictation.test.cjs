const { test } = require('node:test')
const assert = require('node:assert/strict')
const { buildSync } = require('esbuild')
const Module = require('node:module')
const path = require('node:path')

function load(file, mocks = {}) {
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

  const origRequire = m.require.bind(m)
  m.require = (id) => (Object.prototype.hasOwnProperty.call(mocks, id) ? mocks[id] : origRequire(id))

  m._compile(out.outputFiles[0].text, m.filename)
  return m.exports
}

test('encodePcm16Wav creates valid 16kHz mono PCM16 WAV header and clamped samples', () => {
  const { encodePcm16Wav } = load('src/renderer/src/voice/wav-encoder.ts')
  const wav = encodePcm16Wav([new Float32Array([0, 1, -1, 2, -2])], 16000)
  const view = new DataView(wav)

  assert.equal(wav.byteLength, 44 + 10)
  assert.equal(String.fromCharCode(view.getUint8(0), view.getUint8(1), view.getUint8(2), view.getUint8(3)), 'RIFF')
  assert.equal(String.fromCharCode(view.getUint8(8), view.getUint8(9), view.getUint8(10), view.getUint8(11)), 'WAVE')
  assert.equal(view.getUint32(24, true), 16000)
  assert.equal(view.getInt16(44, true), 0)
  assert.equal(view.getInt16(46, true), 32767)
  assert.equal(view.getInt16(48, true), -32768)
  assert.equal(view.getInt16(50, true), 32767)
  assert.equal(view.getInt16(52, true), -32768)
})

test('SpeechRecognitionService transcribes strictly via installed local STT model', async () => {
  const { SpeechRecognitionService } = load('src/main/services/SpeechRecognitionService.ts')
  const fakeWav = Buffer.concat([Buffer.alloc(44), Buffer.from([1, 2, 3, 4])])

  const missingService = new SpeechRecognitionService(() => ({ voiceModel: 'gigaam-v3' }))
  await assert.rejects(missingService.transcribeWav(fakeWav), /Локальный сервис распознавания речи не подключён/)

  const notInstalledService = new SpeechRecognitionService(
    () => ({ voiceModel: 'gigaam-v3' }),
    {
      isModelInstalled: () => false,
      listModels: () => [{ id: 'gigaam-v3', installed: false }],
      transcribeWav: async () => ({ text: '', model: 'gigaam-v3', protocol: 'local_whisper' })
    }
  )
  await assert.rejects(notInstalledService.transcribeWav(fakeWav), /Модель распознавания речи не скачана/)

  const localCalls = []
  const localService = new SpeechRecognitionService(
    () => ({ voiceModel: 'faster-whisper-large-v3-turbo' }),
    {
      isModelInstalled: () => false,
      listModels: () => [{ id: 'gigaam-v3', installed: true }],
      transcribeWav: async (_buf, model, prompt, language) => {
        localCalls.push([model, prompt, language])
        return { text: 'джарвис открой настройки', model, protocol: 'local_whisper' }
      }
    }
  )
  const localRes = await localService.transcribeWav(fakeWav, 'Джарвис', { language: 'ru' })
  assert.deepEqual(localCalls, [['gigaam-v3', 'Джарвис', 'ru']])
  assert.equal(localRes.protocol, 'local_whisper')
  assert.equal(localRes.text, 'джарвис открой настройки')
})

test('LocalSttService.listModels and isModelInstalled detect Whisper HF cache and ONNX ASR folders', () => {
  const fs = require('node:fs')
  const os = require('node:os')
  const { LocalSttService, resolveLocalWhisperModelId } = load('src/main/services/LocalSttService.ts')

  assert.equal(resolveLocalWhisperModelId('gigaam-v3'), 'gigaam-v3-e2e-rnnt')
  assert.equal(resolveLocalWhisperModelId('gigaam-v4'), 'gigaam-v4-e2e-rnnt')
  assert.equal(resolveLocalWhisperModelId('istupakov/gigaam-v4-onnx'), 'gigaam-v4-e2e-rnnt')
  assert.equal(resolveLocalWhisperModelId('parakeet-v3'), 'nemo-parakeet-tdt-0.6b-v3')

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zipply-stt-test-'))
  try {
    const modelsDir = path.join(tmpDir, 'models')
    const snapshotDir = path.join(modelsDir, 'models--deepdml--faster-whisper-large-v3-turbo-ct2', 'snapshots', 'rev1')
    fs.mkdirSync(snapshotDir, { recursive: true })
    fs.writeFileSync(path.join(snapshotDir, 'model.bin'), Buffer.alloc(1024))

    const gigaDir = path.join(modelsDir, 'gigaam-v3-e2e-rnnt')
    fs.mkdirSync(gigaDir, { recursive: true })
    fs.writeFileSync(path.join(gigaDir, 'config.json'), '{}')
    fs.writeFileSync(path.join(gigaDir, 'v3_e2e_rnnt_encoder.int8.onnx'), Buffer.alloc(64))
    fs.writeFileSync(path.join(gigaDir, 'v3_e2e_rnnt_decoder.int8.onnx'), Buffer.alloc(32))
    fs.writeFileSync(path.join(gigaDir, 'v3_e2e_rnnt_joint.int8.onnx'), Buffer.alloc(32))
    fs.writeFileSync(path.join(gigaDir, 'v3_e2e_rnnt_vocab.txt'), '<unk> 0\n')

    const gigaV4Dir = path.join(modelsDir, 'gigaam-v4-e2e-rnnt')
    fs.mkdirSync(gigaV4Dir, { recursive: true })
    fs.writeFileSync(path.join(gigaV4Dir, 'config.json'), '{}')
    fs.writeFileSync(path.join(gigaV4Dir, 'v4_rnnt_encoder.int8.onnx'), Buffer.alloc(64))

    const svc = new LocalSttService({ userDataDir: tmpDir, modelsDir })
    assert.equal(svc.isModelInstalled('faster-whisper-large-v3-turbo'), true)
    assert.equal(svc.isModelInstalled('gigaam-v3'), true)
    assert.equal(svc.isModelInstalled('gigaam-v4'), false)
    fs.writeFileSync(path.join(gigaV4Dir, 'v4_rnnt_e2e_decoder.int8.onnx'), Buffer.alloc(32))
    fs.writeFileSync(path.join(gigaV4Dir, 'v4_rnnt_e2e_joint.int8.onnx'), Buffer.alloc(32))
    fs.writeFileSync(path.join(gigaV4Dir, 'v4_rnnt_e2e_vocab.txt'), '<unk> 0\n')
    assert.equal(svc.isModelInstalled('gigaam-v4'), true)
    assert.equal(svc.isModelInstalled('parakeet-v3'), false)
    assert.equal(svc.isModelInstalled('faster-whisper-small'), false)

    const list = svc.listModels()
    assert.ok(list.length >= 7)
    const giga = list.find((m) => m.id === 'gigaam-v3')
    const gigaV4 = list.find((m) => m.id === 'gigaam-v4')
    const turbo = list.find((m) => m.id === 'faster-whisper-large-v3-turbo')
    const parakeet = list.find((m) => m.id === 'parakeet-v3')
    assert.equal(giga?.installed, true)
    assert.equal(gigaV4?.installed, true)
    assert.equal(turbo?.installed, true)
    assert.equal(parakeet?.installed, false)
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})

test('local dictation distinguishes missing models from missing application files', async () => {
  const { SpeechRecognitionService } = load('src/main/services/SpeechRecognitionService.ts')
  const { LocalSttService } = load('src/main/services/LocalSttService.ts')
  const root = path.join(__dirname, 'absent-voice-module')
  const stt = new LocalSttService({userDataDir: root, modelsDir: root, scriptPath: path.join(root, 'missing.py')})
  const speech = new SpeechRecognitionService(() => ({voiceModel:'gigaam-v4'}), stt)
  await assert.rejects(speech.transcribeWav(Buffer.alloc(100)), /Модель распознавания речи не скачана/)
  await assert.rejects(stt.downloadModel('gigaam-v4'), /Модуль голосового ввода отсутствует/)
  await assert.rejects(stt.ensureRunning('gigaam-v4'), err =>
    err.message.includes('Модуль голосового ввода отсутствует') && !err.message.includes(root))
})
