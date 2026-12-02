# Voice Recognition & GigaAM v4 Completion Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Complete the unfinished voice recognition, GigaAM v4 integration, dictionary/brand accuracy (`Zipply` / `Зипли`), two-stage Siri-style wake verification, and empirical quality benchmarking left in progress.

**Architecture:** Build `onnx-asr` from the fetched `0f2e6efc` source so the local Python STT sidecar (`scripts/local-stt-server.py`) supports `gigaam-v4-e2e-rnnt` (bilingual RU+EN with punctuation) and CUDA DLL discovery on Windows. Measure `gigaam-v3`, `gigaam-v4`, and `faster-whisper-large-v3-turbo` head-to-head with `scripts/voice-quality-eval.cjs`, then layer deterministic dictionary/phonetic post-correction, Whisper silence-hallucination filtering, and two-stage borderline wake verification on top of `WakeWordEngine` + `voice-audio-wakeword.ts`.

**Tech Stack:** Electron + TypeScript (`src/main/services/LocalSttService.ts`, `src/renderer/src/voice/*`), Python 3.11 venv (`D:\tmp\zipply-ww-venv`) with `faster-whisper==1.2.1` + `onnx-asr` (`0f2e6efc`) + `onnxruntime`, Node built-in test runner (`node --test`), `esbuild`, `uv`.

**Spec / Context:** Builds directly on [docs/voice-quality-evaluation.md](../../voice-quality-evaluation.md), [2026-11-30-offline-wakeword-design.md](../specs/2026-11-30-offline-wakeword-design.md), and [2026-11-30-voice-query-stt-design.md](../specs/2026-11-30-voice-query-stt-design.md).

## Global Constraints

- Do not claim model quality improvements without running `scripts/voice-quality-eval.cjs` on independent real-mic WAV recordings stored **outside** the git repository.
- Keep `npm run typecheck`, `npm test` (`tests/*.test.cjs`), `npm run build`, and `npm run test:e2e` passing after every implementation task.
- Keep all local model caches and virtualenvs on `D:\tmp\` (`D:\tmp\zipply-ww-venv`, `D:\tmp\zipply-ww-data\models\stt`) and remove temporary downloads in `scratch/gigaam-v4-research/` once integrated.
- Never replace `isLikelySttNoise` with a hardcoded phrase blocklist that drops real short commands such as `"thank you"`; filter silence hallucinations by acoustic/model confidence (`no_speech_prob` / `avg_logprob`) instead.

---

## Current Baseline (Already Completed by Previous AI)

Verified in the repository at the start of this plan (`npm run typecheck` passes, `npm test` passes 192/192):
1. **Prompt & Wake Stripping Fixes (`wakeword-preferences.ts`, `voice-audio-wakeword.ts`, `SpeechRecognitionService.ts`):**
   - `Zipply` and `Зипли` are always pinned in `buildDictionaryPrompt`.
   - `matchWakePhrase(..., { leadingOnly: true })` prevents stripping `"Зипли"` from inside questions like `"Что такое Зипли?"`.
   - `isLikelySttNoise` only rejects text without letters/digits (`!/[\p{L}\p{N}]/u`).
   - `SpeechRecognitionService` forwards `prompt` / `keyterms` to OpenRouter Grok STT (`x-ai/grok-stt-2.0`) and `chat_input_audio` models (`google/gemini-2.5-flash`).
2. **Explicit Language Preference (`auto | ru | en`):**
   - Added end-to-end across `wakeword-preferences.ts`, `voice-mini-settings.ts`, `src/shared/wakeWord.ts`, `WakeWordIpcHandler.ts`, `voice-audio-wakeword.ts`, `LocalSttService.ts`, `SpeechRecognitionService.ts`, `tests/local-stt-language.test.cjs`, and `tests/e2e/demo-renderer.test.cjs`.
3. **Anti-Alias AudioWorklet Resampler (`src/renderer/public/audio/wakeword-processor.js`):**
   - Added 80 Hz 1st-order high-pass filter, 129-tap windowed-sinc low-pass anti-aliasing filter, block-boundary continuous interpolation, and `tests/audio-resampling.test.cjs`, plus browser `noiseSuppression: true` and `autoGainControl: true` in `voice-audio-wakeword.ts`.
4. **Evaluation Harness (`scripts/voice-quality-eval.cjs`, `tests/voice-quality-eval.test.cjs`, `docs/voice-quality-evaluation.md`):**
   - Computes `wer`, `cer`, `rare_term_recall`, `positive_clip_recall`, `false_events_per_hour`, and `stt_latency` on local WAV manifests and loopback STT endpoints.
5. **Unfinished Work Sitting in `scratch/gigaam-v4-research/`:**
   - Downloaded `istupakov/onnx-asr` commit `0f2e6efc380e4eeef6f63df97fff3f7cc6813cff` (`onnx-asr-0f2e6efc.zip` + extracted `source/`) because installed `onnx-asr==0.12.0` lacks `gigaam_v4` preprocessor and `GigaamV4E2eRnnt`.
   - Downloaded `istupakov/gigaam-v4-onnx` int8 weights (`v4_rnnt_encoder.int8.onnx`, `v4_rnnt_e2e_decoder.int8.onnx`, `v4_rnnt_e2e_joint.int8.onnx`, `v4_rnnt_e2e_vocab.txt`, `config.json`) via `scratch/gigaam-v4-research/fetch_v4.py`.
   - Not yet built into `D:\tmp\zipply-ww-venv`, not yet wired into `localSttModels.ts` / `LocalSttService.ts` / `local-stt-server.py`, and no benchmark has been run yet.

---

### Task 1: Upgrade `onnx-asr` in `D:\tmp\zipply-ww-venv`, Enable CUDA DLL Discovery, and Smoke-Test GigaAM v4

**Files:**
- Modify: `scripts/local-stt-server.py:24-40,132-167,219-238`
- Verify external env: `D:\tmp\zipply-ww-venv` (`onnx-asr` package + optional `onnxruntime-gpu`)

**Interfaces:**
- Consumes: `scratch/gigaam-v4-research/source/onnx-asr-0f2e6efc380e4eeef6f63df97fff3f7cc6813cff/` and `scratch/gigaam-v4-research/models/`
- Produces: `D:\tmp\zipply-ww-venv` capable of `onnx_asr.load_model("gigaam-v4-e2e-rnnt", ...)` with `gigaam_v4` key in `fbanks.npz`

- [ ] **Step 1: Install `onnx-asr` from commit `0f2e6efc` into `D:\tmp\zipply-ww-venv` so `hatch_build.py` builds `fbanks.npz` with `gigaam_v4`**

Note: `pyproject.toml` uses `hatch-vcs`, so installing directly from the extracted zip directory without `.git` fails version lookup unless `SETUPTOOLS_SCM_PRETEND_VERSION` / `HATCH_BUILD_NO_HOOKS` is avoided via git URL or env override. Use `uv pip install` against the pinned commit (or verify `fbanks.npz` contains `gigaam_v4`):

```powershell
$env:UV_CACHE_DIR = "D:\tmp\uv-cache"
uv pip install --python "D:\tmp\zipply-ww-venv\Scripts\python.exe" --reinstall `
  "onnx-asr @ git+https://github.com/istupakov/onnx-asr@0f2e6efc380e4eeef6f63df97fff3f7cc6813cff"
```

Verify `gigaam_v4` preprocessor and `GigaamV4E2eRnnt` load cleanly on the already-downloaded `scratch/gigaam-v4-research/models/`:

```powershell
@'
import numpy as np, soundfile as sf, onnx_asr
from importlib.resources import files
import onnx_asr.preprocessors

with np.load(str(files(onnx_asr.preprocessors).joinpath("data").joinpath("fbanks.npz"))) as fb:
    assert "gigaam_v4" in fb.keys(), f"Missing gigaam_v4 in {list(fb.keys())}"

model = onnx_asr.load_model("gigaam-v4-e2e-rnnt", path="scratch/gigaam-v4-research/models", quantization="int8")
audio, sr = sf.read(r"D:\tmp\zipply-ww-data\test_clips\wake_and_query.wav", dtype="float32")
print("GigaAM v4 result:", model.recognize(audio, sample_rate=sr))
'@ | & "D:\tmp\zipply-ww-venv\Scripts\python.exe" -
```

Expected: prints `"gigaam_v4"` assertion pass and a recognized transcript without `ModelNotSupportedError` or missing `fbanks.npz` key.

- [ ] **Step 2: Call `_add_torch_cuda_dlls()` before loading `onnx-asr` engines too and check `onnxruntime-gpu` compatibility**

Currently `_add_torch_cuda_dlls()` in `scripts/local-stt-server.py:24-34` is only called inside `_load_whisper()`. Update `_load_engine()` in `scripts/local-stt-server.py:132-148`:

```python
def _load_engine(model_id: str, download_root: str):
    _add_torch_cuda_dlls()
    onnx_name = ONNX_ASR_MODELS.get(model_id.strip().lower())
    if onnx_name:
        import onnx_asr  # type: ignore
        import onnxruntime as rt  # type: ignore

        local_dir = os.path.join(download_root, onnx_name)
        if not os.path.isdir(local_dir):
            _download_model(onnx_name, download_root)
        providers = rt.get_available_providers()
        preferred = ["CUDAExecutionProvider", "CPUExecutionProvider"] if "CUDAExecutionProvider" in providers else ["CPUExecutionProvider"]
        device = "cuda" if "CUDAExecutionProvider" in preferred else "cpu"
        model = onnx_asr.load_model(onnx_name, path=local_dir, quantization="int8", providers=preferred)
        return ("onnx-asr", model, device)

    whisper_model, device = _load_whisper(model_id, download_root)
    return ("faster-whisper", whisper_model, device)
```

Optionally test `onnxruntime-gpu` in `D:\tmp\zipply-ww-venv` (`uv pip install --python D:\tmp\zipply-ww-venv\Scripts\python.exe onnxruntime-gpu`) ONLY if `CUDAExecutionProvider` initializes cleanly with `gigaam-v4-e2e-rnnt`; otherwise keep `onnxruntime` CPU `int8` (which already runs GigaAM at ~40-50x real-time on x64).

- [ ] **Step 3: Move the downloaded GigaAM v4 folder into the local STT cache and verify Python server startup**

```powershell
New-Item -ItemType Directory -Force "D:\tmp\zipply-ww-data\models\stt" | Out-Null
Move-Item -Force "scratch\gigaam-v4-research\models" "D:\tmp\zipply-ww-data\models\stt\gigaam-v4-e2e-rnnt"
```

---

### Task 2: Wire `gigaam-v4` into Catalog, LocalSttService, Server, Picker UI, and Tests

**Files:**
- Modify: `src/shared/localSttModels.ts:38-86`
- Modify: `src/shared/models.ts:44-55`
- Modify: `src/main/services/LocalSttService.ts:15-46,160-172`
- Modify: `scripts/local-stt-server.py:15-22,220-225`
- Modify: `src/renderer/src/voice/local-stt-picker.ts:50-61`
- Test: `tests/wakeword.test.cjs:766-805`

**Interfaces:**
- Consumes: `LocalSttModelCatalogEntry` in `src/shared/localSttModels.ts`
- Produces: selectable/downloadable `'gigaam-v4'` catalog entry (`runtimeId: 'gigaam-v4-e2e-rnnt'`, `localFolder: 'gigaam-v4-e2e-rnnt'`) and strict ONNX bundle completeness check in `LocalSttService.isModelInstalled()`

- [ ] **Step 1: Write failing test for `gigaam-v4` alias resolution and multi-file ONNX completeness**

Update `tests/wakeword.test.cjs` inside `'LocalSttService.listModels and isModelInstalled detect Whisper HF cache and ONNX ASR folders'`:

```javascript
assert.equal(resolveLocalWhisperModelId('gigaam-v4'), 'gigaam-v4-e2e-rnnt')
assert.equal(resolveLocalWhisperModelId('istupakov/gigaam-v4-onnx'), 'gigaam-v4-e2e-rnnt')

const partialV4Dir = path.join(modelsDir, 'gigaam-v4-e2e-rnnt')
fs.mkdirSync(partialV4Dir, { recursive: true })
fs.writeFileSync(path.join(partialV4Dir, 'config.json'), '{}')
fs.writeFileSync(path.join(partialV4Dir, 'v4_rnnt_encoder.int8.onnx'), Buffer.alloc(64))
// Incomplete bundle (missing decoder, joint, vocab) must report installed=false
assert.equal(svc.isModelInstalled('gigaam-v4'), false)

fs.writeFileSync(path.join(partialV4Dir, 'v4_rnnt_e2e_decoder.int8.onnx'), Buffer.alloc(32))
fs.writeFileSync(path.join(partialV4Dir, 'v4_rnnt_e2e_joint.int8.onnx'), Buffer.alloc(32))
fs.writeFileSync(path.join(partialV4Dir, 'v4_rnnt_e2e_vocab.txt'), '<unk> 0\n')
assert.equal(svc.isModelInstalled('gigaam-v4'), true)
```

Also update the `gigaDir` (`gigaam-v3`) fixture in that same test so it includes `v3_e2e_rnnt_decoder.int8.onnx`, `v3_e2e_rnnt_joint.int8.onnx`, and `v3_e2e_rnnt_vocab.txt`.

- [ ] **Step 2: Run the test to confirm it fails**

Run: `node --test tests/wakeword.test.cjs`
Expected: FAIL (`resolveLocalWhisperModelId('gigaam-v4')` returns `'gigaam-v4'` instead of `'gigaam-v4-e2e-rnnt'`).

- [ ] **Step 3: Add `gigaam-v4` to shared catalog, aliases, server, and picker**

1. In `src/shared/localSttModels.ts`, add `requiredFiles?: readonly string[]` to `LocalSttModelCatalogEntry`, add the `gigaam-v4` catalog entry, and populate `requiredFiles` for `gigaam-v3` and `parakeet-v3`:
   - `gigaam-v4`: `id: 'gigaam-v4'`, `repoId: 'istupakov/gigaam-v4-onnx'`, `engine: 'onnx-asr'`, `runtimeId: 'gigaam-v4-e2e-rnnt'`, `localFolder: 'gigaam-v4-e2e-rnnt'`, `label: 'GigaAM v4'`, `sizeMb: 250`, `languagesLabel: 'RU + EN'`, `supportsDictionary: false`, `tier: 'primary'`, `requiredFiles: ['config.json', 'v4_rnnt_encoder.int8.onnx', 'v4_rnnt_e2e_decoder.int8.onnx', 'v4_rnnt_e2e_joint.int8.onnx', 'v4_rnnt_e2e_vocab.txt']`
   - `gigaam-v3`: `requiredFiles: ['config.json', 'v3_e2e_rnnt_encoder.int8.onnx', 'v3_e2e_rnnt_decoder.int8.onnx', 'v3_e2e_rnnt_joint.int8.onnx', 'v3_e2e_rnnt_vocab.txt']`
   - `parakeet-v3`: `requiredFiles: ['config.json', 'encoder-model.int8.onnx', 'decoder_joint-model.int8.onnx', 'vocab.txt']`
2. In `src/shared/models.ts`, add `'gigaam-v4'` to `ROUTER_VOICE_MODEL_PRESETS`.
3. In `src/main/services/LocalSttService.ts`:
   - Add `'gigaam-v4': 'gigaam-v4-e2e-rnnt'`, `'gigaam-v4-e2e-rnnt': 'gigaam-v4-e2e-rnnt'`, `'gigaam-v4-e2e-ctc': 'gigaam-v4-e2e-ctc'`, `'istupakov/gigaam-v4-onnx': 'gigaam-v4-e2e-rnnt'` to `ALIAS_MAP`.
   - In `isModelInstalled`, if `entry.requiredFiles?.length`, verify every required file exists in `dir` (`entry.requiredFiles.every((f) => existsSync(path.join(dir, f)))`).
4. In `scripts/local-stt-server.py`:
   - Add `"gigaam-v4": "gigaam-v4-e2e-rnnt"`, `"gigaam-v4-e2e-rnnt": "gigaam-v4-e2e-rnnt"`, `"gigaam-v4-e2e-ctc": "gigaam-v4-e2e-ctc"` to `ONNX_ASR_MODELS`.
   - For `gigaam-v4` in `do_POST`, set `detected_lang = language or None` (do not hardcode `"ru"` for bilingual v4).
5. In `src/renderer/src/voice/local-stt-picker.ts`, format compact metadata for `'gigaam-v4'` (`'RU + EN, пунктуация'`).
6. Remove `scratch/gigaam-v4-research/` once verified.

- [ ] **Step 4: Run tests and typecheck**

Run: `npm run typecheck && node --test tests/wakeword.test.cjs tests/local-stt-language.test.cjs`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add src/shared/localSttModels.ts src/shared/models.ts src/main/services/LocalSttService.ts scripts/local-stt-server.py src/renderer/src/voice/local-stt-picker.ts tests/wakeword.test.cjs
git commit -m "feat(voice): integrate GigaAM v4 ONNX local STT model"
```

---

### Task 3: Collect Real-Mic Eval Set & Run Head-to-Head Benchmark (`gigaam-v3` vs `gigaam-v4` vs `faster-whisper-large-v3-turbo`)

**Files:**
- External (outside repo): `D:\tmp\zipply-voice-eval\manifest.json` + 16 kHz mono PCM16 WAV clips
- Read/Run: `scripts/voice-quality-eval.cjs`, `scripts/local-stt-server.py`
- Potential follow-up update after measurement: `src/shared/localSttModels.ts` (`recommended: true`), `src/shared/models.ts` (`DEFAULT_ROUTER_MODELS.voiceModel`)

- [ ] **Step 1: Smoke-test the eval harness with synthetic clips in `D:\tmp\zipply-ww-data\test_clips`**

Create a temporary `D:\tmp\zipply-voice-eval\smoke-manifest.json` pointing to `D:\tmp\zipply-ww-data\test_clips` (`wake_and_query.wav`, `pos_ru_quiet_fast.wav`, `neg_speech_ru.wav`, `neg_simply.wav`, `neg_room_noise.wav`), launch local servers on loopback ports for `gigaam-v3`, `gigaam-v4`, and `faster-whisper-large-v3-turbo`, and verify the pipeline runs end-to-end:

```powershell
# Terminal 1-3: start local STT servers on 127.0.0.1:8171, 8172, 8173
& "D:\tmp\zipply-ww-venv\Scripts\python.exe" scripts/local-stt-server.py --port 8171 --model gigaam-v3 --download-root D:\tmp\zipply-ww-data\models\stt
& "D:\tmp\zipply-ww-venv\Scripts\python.exe" scripts/local-stt-server.py --port 8172 --model gigaam-v4 --download-root D:\tmp\zipply-ww-data\models\stt
& "D:\tmp\zipply-ww-venv\Scripts\python.exe" scripts/local-stt-server.py --port 8173 --model deepdml/faster-whisper-large-v3-turbo-ct2 --download-root D:\tmp\zipply-ww-data\models\stt
```

- [ ] **Step 2: Record & label 20–30 real microphone WAVs (16 kHz mono PCM16) outside the repo**

Cover:
1. Near-field & off-axis `"Зипли, открой проводник"` / `"Zipply, open terminal"` (`wake: "present"`, `rare_terms: ["Зипли"]` / `["Zipply"]`).
2. Quiet & fast commands (`"Зипли стоп"`, `"Зипли время"`).
3. Wake word **inside** a sentence (`"Что такое Зипли?"`, `wake: "present"` or standalone test).
4. Complex / mixed RU+EN technical phrases (`"Найди баг в TypeScript файле Electron"`, `rare_terms: ["TypeScript", "Electron"]`).
5. Silence clips (`reference: ""`, `wake: "absent"`) and 10–30 minutes of real background speech / YouTube / TV without `"Зипли"` (`wake: "absent"`).

- [ ] **Step 3: Run comparative benchmarks (`--language auto` and `--language ru`, with and without `--prompt`)**

```powershell
node scripts/voice-quality-eval.cjs `
  --manifest "D:\tmp\zipply-voice-eval\manifest.json" `
  --stt "gigaam-v3=http://127.0.0.1:8171/v1/audio/transcriptions" `
  --stt "gigaam-v4=http://127.0.0.1:8172/v1/audio/transcriptions" `
  --stt "whisper-turbo=http://127.0.0.1:8173/v1/audio/transcriptions" `
  --wake balanced --prompt "Zipply, Зипли, TypeScript, Electron." --language auto --details
```

Repeat with `--language ru` and without `--prompt`. Record `wer`, `cer`, `rare_term_recall`, `positive_clip_recall`, `false_events_per_hour`, and `stt_latency.median_ms` / `p95_ms`. Update `recommended: true` in `src/shared/localSttModels.ts` and `DEFAULT_ROUTER_MODELS.voiceModel` in `src/shared/models.ts` based strictly on observed numbers.

---

### Task 4: Dictionary & Phonetic Post-Correction for `"Зипли"` / Custom Terms + Whisper Silence Guard

**Files:**
- Create: `src/renderer/src/voice/dictionary-corrector.ts`
- Modify: `src/renderer/src/voice/voice-audio-wakeword.ts:303-312,461-470`
- Modify: `scripts/local-stt-server.py:225-238`
- Modify: `src/main/services/voice/VoiceQaPipeline.ts:66-76` (optional domain glossary pass-through)
- Test: `tests/wakeword.test.cjs`

**Interfaces:**
- Consumes: `VoiceWakePreferences` (`wakeWords`, `dictionaryWords`) from `wakeword-preferences.ts`
- Produces: `applyDictionaryCorrections(text: string, prefs: Pick<VoiceWakePreferences, 'wakeWords' | 'dictionaryWords'>): string`

- [ ] **Step 1: Write failing unit tests for dictionary post-correction**

Add a test in `tests/wakeword.test.cjs`:

```javascript
test('applyDictionaryCorrections repairs Zipply phonetic slips and custom dictionary terms without touching normal words', () => {
  const { applyDictionaryCorrections } = load('src/renderer/src/voice/dictionary-corrector.ts')
  const prefs = {
    wakeWords: ['Zipply', 'Зипли'],
    dictionaryWords: ['TypeScript', 'Electron', 'GigaAM']
  }

  assert.equal(applyDictionaryCorrections('Что такое зип ли?', prefs), 'Что такое Зипли?')
  assert.equal(applyDictionaryCorrections('расскажи про зиплик и тайпскрипт', prefs), 'расскажи про Зипли и TypeScript')
  assert.equal(applyDictionaryCorrections('открой электрон конфиг', prefs), 'открой Electron конфиг')
  // Must NOT corrupt common Russian words
  assert.equal(applyDictionaryCorrections('на земле сегодня тепло', prefs), 'на земле сегодня тепло')
})
```

- [ ] **Step 2: Run test to verify it fails**

Run: `node --test tests/wakeword.test.cjs`
Expected: FAIL (`Cannot resolve "src/renderer/src/voice/dictionary-corrector.ts"`).

- [ ] **Step 3: Implement `dictionary-corrector.ts`, wire into `voice-audio-wakeword.ts`, and add Whisper silence guard**

1. Extract `transliterateWord` and `editDistance` cleanly into shared exportable helpers in `src/renderer/src/voice/wakeword-preferences.ts` (avoid duplicating them), then create `src/renderer/src/voice/dictionary-corrector.ts`:

```typescript
import { editDistance, transliterateWord, type VoiceWakePreferences } from './wakeword-preferences'

const ZIPPLY_SLIP_RE =
  /(^|[^\p{L}\p{N}])(зип\s+ли|зиплик|зиппли|зеппли|зепли|зипле|zipley|zipli|ziply|zippy)(?=$|[^\p{L}\p{N}])/giu

export function applyDictionaryCorrections(
  text: string,
  prefs: Pick<VoiceWakePreferences, 'wakeWords' | 'dictionaryWords'>
): string {
  const trimmed = text.trim()
  if (!trimmed) return text

  let updated = trimmed.replace(ZIPPLY_SLIP_RE, (_m, lead: string, raw: string) => {
    const isLatin = /^[a-z\s]+$/i.test(raw)
    return `${lead}${isLatin ? 'Zipply' : 'Зипли'}`
  })

  if (!prefs.dictionaryWords.length) return updated

  const entries = prefs.dictionaryWords
    .map((term) => term.trim())
    .filter(Boolean)
    .map((canonical) => {
      const lower = canonical.toLowerCase().replace(/ё/g, 'е')
      const forms = new Set([lower, ...transliterateWord(lower)])
      return { canonical, lower, forms }
    })

  return updated.replace(/[\p{L}\p{N}]+/gu, (token) => {
    const norm = token.toLowerCase().replace(/ё/g, 'е')
    for (const entry of entries) {
      if (entry.forms.has(norm)) return entry.canonical
      if (norm.length >= 6) {
        for (const form of entry.forms) {
          if (form.length >= 6 && editDistance(norm, form) <= 1) {
            return entry.canonical
          }
        }
      }
    }
    return token
  })
}
```

2. Call `applyDictionaryCorrections(..., prefs)` in `voice-audio-wakeword.ts` right after `matchWakePhrase` stripping inside `transcribeQuery()` (lines 461–470) and `recoverFastPostWakeCommand()` (lines 303–310).
3. In [VoiceQaPipeline.ts](../../../src/main/services/voice/VoiceQaPipeline.ts#L66-L76), note inside `VOICE_QA_SYSTEM_PROMPT` that incoming user text originates from speech recognition and may refer to Zipply (`Зипли`) so the model interprets minor ASR slips naturally without changing IPC schemas.
4. In `scripts/local-stt-server.py` (`faster-whisper` branch, lines 225–238), filter silent hallucinations by acoustic confidence instead of text strings:
   ```python
   kept = [
       seg.text.strip()
       for seg in segments
       if seg.text.strip() and not (getattr(seg, "no_speech_prob", 0.0) > 0.78 and getattr(seg, "avg_logprob", 0.0) < -1.0)
   ]
   text = " ".join(kept).strip()
   ```
   Test specifically on silence WAVs + quiet `"thank you"` WAVs via `scripts/voice-quality-eval.cjs`.

- [ ] **Step 4: Run tests and typecheck**

Run: `npm run typecheck && node --test tests/wakeword.test.cjs tests/voice-quality-eval.test.cjs`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add src/renderer/src/voice/dictionary-corrector.ts src/renderer/src/voice/wakeword-preferences.ts src/renderer/src/voice/voice-audio-wakeword.ts scripts/local-stt-server.py tests/wakeword.test.cjs
git commit -m "feat(voice): add dictionary phonetic post-correction and Whisper silence confidence filter"
```

---

### Task 5: Siri-Style Two-Stage Borderline Wake Verification (+ Real-Mic `zipply.onnx` Fine-Tuning if Needed)

**Files:**
- Modify: `src/renderer/src/voice/wakeword-engine.ts:24-38,194-226`
- Modify: `src/renderer/src/voice/voice-audio-wakeword.ts:118-145,235-266,566-630`
- Test: `tests/wakeword.test.cjs`

**Interfaces:**
- Consumes: `WakeWordEngine` score + `SileroVadRunner` probability + `isLocalPassiveEnabled()` + `recorder.adoptContinuousSpeech()`
- Produces: `onBorderline?: (event: WakeWordDetectionEvent) => void` on `WakeWordEngineOptions`

- [ ] **Step 1: Write failing test for borderline wake trigger callback**

Add a test in `tests/wakeword.test.cjs`:

```javascript
test('WakeWordEngine emits onBorderline for sustained mid-confidence speech without firing primary onDetected', async () => {
  const { WakeWordEngine } = load('src/renderer/src/voice/wakeword-engine.ts')
  const detected = []
  const borderline = []
  let idx = 0
  const scores = [0.60, 0.52, 0.58]
  const engine = new WakeWordEngine({
    runner: {
      ready: true,
      async init() {},
      async processFrame() { return scores[idx++] ?? 0 },
      reset() {},
      dispose() {}
    },
    threshold: 0.72,
    borderlineThreshold: 0.45,
    minConsecutiveHits: 2,
    onDetected: (ev) => detected.push(ev),
    onBorderline: (ev) => borderline.push(ev)
  })

  // Frame 1: silence with elevated score must NOT trigger borderline
  await engine.pushAudio(new Float32Array(1280), 0.05)
  // Frames 2-3: active speech scoring in [0.45, 0.72) triggers borderline once
  const speech = new Float32Array(1280).fill(0.08)
  await engine.pushAudio(speech, 0.85)
  await engine.pushAudio(speech, 0.85)

  assert.equal(detected.length, 0)
  assert.equal(borderline.length, 1)
  assert.ok(Math.abs(borderline[0].score - 0.58) < 1e-6)
})
```

- [ ] **Step 2: Run test to verify it fails**

Run: `node --test tests/wakeword.test.cjs`
Expected: FAIL (`onBorderline` never called).

- [ ] **Step 3: Implement `onBorderline` in `WakeWordEngine` and STT confirmation in `voice-audio-wakeword.ts`**

1. In `src/renderer/src/voice/wakeword-engine.ts`:
   - Add `borderlineThreshold?: number` (e.g. `Math.max(0.42, threshold - 0.24)`) and `onBorderline?: (event: WakeWordDetectionEvent) => void` to `WakeWordEngineOptions`.
   - Track `borderlineHits` when `score >= borderlineThreshold && score < threshold && hasSpeechEnergy && !inCooldown` for `>= minConsecutiveHits` (with cooldown so it doesn't spam every frame), invoking `this.onBorderline?.(...)`.
2. In `src/renderer/src/voice/voice-audio-wakeword.ts`:
   - When `onBorderline` fires while `prefs.antiNoiseVerify && !useCustomRunnerOnly && !recorder.isCapturing && !suppressPlaybackAudio()`, slice the last ~20 frames (`1.6s`) from `recentFrames` and verify asynchronously via `transcribe({ ..., preferLocal: true })` + `matchWakePhrase(result.text, prefs.wakeWords)` (reusing the same `adoptContinuousSpeech` seamless handoff as `probeCustomWakeWord`).
   - Do **not** trigger TTS/UI chime until the second stage confirms `"Зипли"` / `"Zipply"`.
3. If Task 3 evaluation shows `< 90%` positive recall on real-mic `"Зипли"` even with borderline check, augment `D:\tmp\zipply-ww-data\train_zipply.py` with held-out user mic recordings (separate train vs eval split!) and re-export `src/renderer/public/models/wakeword/zipply.onnx`.

- [ ] **Step 4: Run tests and typecheck**

Run: `npm run typecheck && node --test tests/wakeword.test.cjs`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add src/renderer/src/voice/wakeword-engine.ts src/renderer/src/voice/voice-audio-wakeword.ts tests/wakeword.test.cjs
git commit -m "feat(voice): add two-stage borderline wake-word verification via local STT"
```

---

### Task 6: Streaming Partial Transcript Preview & Full Release Verification

**Files:**
- Modify: `src/renderer/src/voice/voice-audio-wakeword.ts` (periodic partial snapshot during long `speaking` state >1.5s when local STT is active)
- Modify: `src/renderer/src/voice/voice-view.ts:455-522,626-653` (upsert live user caption preview before final turn start)
- Test: `tests/wakeword.test.cjs`, `tests/voice-assistant.test.cjs`, `tests/e2e/demo-renderer.test.cjs`

**Interfaces:**
- Consumes: `onPartialTranscript?: (text: string) => void` on `VoiceAudioWakeWordOptions`
- Produces: live caption row in `#voice-captions` updated in place before `onTranscript` commits the turn to `VoiceTurnOrchestrator`

- [ ] **Step 1: Write failing test for partial vs final caption lifecycle**

Add a test in `tests/wakeword.test.cjs`:

```javascript
test('voice-audio-wakeword emits partial transcript previews during long speech and commits only on final STT', async () => {
  const { createVoiceAudioWakeWord } = load('src/renderer/src/voice/voice-audio-wakeword.ts')
  // Mock MediaDevices, AudioContext, AudioWorkletNode, and window.api.voice.listSttModels/transcribe
  // Feed 25 speech frames (>2s) then 14 silence frames; assert onPartialTranscript fires >= 1 time
  // before onTranscript fires exactly once with the final utterance.
  const partials = []
  const finals = []
  let transcribeCall = 0
  const previousWindow = global.window
  const previousWorklet = global.AudioWorkletNode
  const navigatorDescriptor = Object.getOwnPropertyDescriptor(global, 'navigator')
  let worklet
  class MockNode { connect() {} disconnect() {} }
  global.AudioWorkletNode = class extends MockNode {
    constructor() { super(); this.port = {}; worklet = this }
  }
  const track = { stop() {} }
  Object.defineProperty(global, 'navigator', { configurable: true, value: { mediaDevices: {
    async getUserMedia() { return { getTracks: () => [track], getAudioTracks: () => [track] } }
  } } })
  global.window = {
    AudioContext: class {
      constructor() { this.audioWorklet = { addModule: async () => {} } }
      createMediaStreamSource() { return new MockNode() }
      createGain() { return Object.assign(new MockNode(), { gain: {} }) }
      async close() {}
    },
    api: {
      voice: {
        listSttModels: async () => [{ id: 'gigaam-v4', installed: true }],
        transcribe: async () => {
          transcribeCall++
          return { text: transcribeCall === 1 ? 'открой' : 'открой настройки проекта', model: 'gigaam-v4', protocol: 'local_whisper' }
        }
      }
    }
  }
  const flush = async () => { for (let i = 0; i < 6; i++) await new Promise(resolve => setImmediate(resolve)) }
  let frame = 0
  const runner = { ready: true, async init() {}, async processFrame() { const n = ++frame; return n === 3 || n === 4 ? 0.99 : 0 }, reset() {}, dispose() {} }
  const adapter = createVoiceAudioWakeWord({
    runner,
    onPartialTranscript: (text) => partials.push(text),
    onTranscript: (res) => finals.push(res.text)
  })
  try {
    adapter.start()
    await flush()
    for (let i = 0; i < 4; i++) worklet.port.onmessage({ data: new Float32Array(1280).fill(0.1) })
    for (let i = 0; i < 24; i++) {
      worklet.port.onmessage({ data: new Float32Array(1280).fill(0.1) })
      await flush()
    }
    for (let i = 0; i < 14; i++) worklet.port.onmessage({ data: new Float32Array(1280) })
    await flush()
    assert.deepEqual(partials, ['открой'])
    assert.deepEqual(finals, ['открой настройки проекта'])
  } finally {
    adapter.dispose()
    global.window = previousWindow
    global.AudioWorkletNode = previousWorklet
    if (navigatorDescriptor) Object.defineProperty(global, 'navigator', navigatorDescriptor)
    else delete global.navigator
  }
})
```

- [ ] **Step 2: Run test to verify it fails**

Run: `node --test tests/wakeword.test.cjs`
Expected: FAIL.

- [ ] **Step 3: Implement `onPartialTranscript` preview and full end-to-end verification**

- During active `speaking` capture longer than ~1.5 s (every ~960 ms while `isLocalPassiveEnabled()` is true and no partial request is in flight), transcribe a snapshot via `preferLocal: true` solely to preview text in `voice-view.ts` captions; cancel any in-flight partial update as soon as `onQueryReady` fires final transcription, and start `VoiceTurnOrchestrator` **only** from final `onTranscript`.
- Run complete verification suite:

```powershell
npm run typecheck
npm test
npm run build
npm run test:e2e
```

And re-run `scripts/voice-quality-eval.cjs` against `D:\tmp\zipply-voice-eval\manifest.json` to verify WER, `rare_term_recall` (`Зипли`), `false_events_per_hour`, and latency before vs after.

- [ ] **Step 4: Commit**

```bash
git add src/renderer/src/voice/voice-audio-wakeword.ts src/renderer/src/voice/voice-view.ts tests/wakeword.test.cjs
git commit -m "feat(voice): stream partial user captions while committing turns on final STT"
```
