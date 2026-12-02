# Offline Wake Word ("Zipply" / "Зипли") Implementation Plan

**Goal:** Train a custom openWakeWord `zipply.onnx` model locally on `D:\` and integrate real-time offline wake-word detection (`AudioWorklet` + `onnxruntime-web` + `wake-word` IPC + 1.5s cooldown + audio/visual feedback) into Zipply.

**Spec:** [2026-11-30-offline-wakeword-design.md](../specs/2026-11-30-offline-wakeword-design.md)

## Tasks
1. **Verify TTS & Setup Trainer (`D:\tmp\custom-wakeword-trainer`)**: Create Python 3.11 venv on `D:\`, install PyTorch + openWakeWord + Piper TTS dependencies, test EN & RU TTS pronunciation for `"Zipply"` / `"Зипли"` variants.
2. **Train & Validate `zipply.onnx`**: Generate synthetic positives + adversarial negatives + background augmentations, train ONNX classifier, evaluate recall & false-positive rate, and copy `zipply.onnx`, `melspectrogram.onnx`, `embedding_model.onnx` into `src/renderer/public/models/wakeword/`.
3. **Preload & Main IPC + Media Permission**: Add `'wake-word'` IPC channel (`src/shared/wakeWord.ts`, `src/preload/index.ts`, `src/preload/index.d.ts`, `src/main/index.ts`) and media permission handler; add `'wasm-unsafe-eval'` to CSP in `src/renderer/index.html`.
4. **Renderer Detector & AudioWorklet**: Install `onnxruntime-web`, copy WASM binaries to `src/renderer/public/ort/`, build `wakeword-resampler.ts` / `wakeword-worklet.ts`, `wakeword-detector.ts` (1280-sample pipeline + 1.5s cooldown), and `voice-audio-wakeword.ts` (`VoiceAudioAdapter`).
5. **Voice UI Feedback & Tests**: Wire wake-word hit sound + `lineWipe` feedback + status badge in `voice-view.ts`, write unit tests (`tests/wakeword.test.cjs`), and verify `npm run typecheck`, `electron-vite build`, and E2E tests.
