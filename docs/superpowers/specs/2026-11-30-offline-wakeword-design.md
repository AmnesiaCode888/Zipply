# Offline Wake Word ("Zipply" / "Зипли") Design Specification

**Date:** 2026-11-30  
**Scope:** Local openWakeWord ONNX training + Electron renderer inference via `onnxruntime-web` + Web Audio capture + `wake-word` IPC + Voice Mode feedback.

## 1. Model Training (Offline, Local on `D:\`)
- **Workspace:** `D:\tmp\zipply-wakeword-trainer` (keeps `C:\` free; RTX 4060 CUDA + Python 3.11 via `uv`).
- **TTS Pronunciation Check:** Synthesize candidate spellings with local Piper TTS (`en_US` + `ru_RU`, e.g., `"Zipply"`, `"Zip-lee"`, `"Ziply"`, `"Зипли"`) and verify phonetic output/transcripts before generating the training dataset.
- **Training & Export:** Train a custom openWakeWord classifier head (`zipply.onnx`) using positive TTS variations, background noise / RIR augmentations, and adversarial negative words (`simply`, `zipper`, `зима`, `земля`, etc.), validated against clean negative speech.
- **Bundled Assets:** Copy `zipply.onnx`, `melspectrogram.onnx`, and `embedding_model.onnx` into `src/renderer/public/models/wakeword/`.

## 2. Electron Renderer, Preload & Main Architecture
- **CSP & Permissions:**
  - `src/renderer/index.html`: allow `'wasm-unsafe-eval'` in `script-src` alongside `'self'` so `onnxruntime-web` WASM executes offline with zero external CDN requests.
  - `src/main/index.ts` / `WindowManager.ts`: allow `'media'` permission checks/requests cleanly for the main window origin.
- **Audio Capture (`src/renderer/src/voice/wakeword-worklet.ts` / processor):**
  - Web Audio `AudioWorkletProcessor` (or AudioWorklet blob URL under `'self'` / bundled module URL) resamples input stream to **16 kHz mono float32**, accumulating **1280-sample (80 ms)** frames off the UI thread.
- **ONNX Inference (`src/renderer/src/voice/wakeword-detector.ts`):**
  - Runs `melspectrogram.onnx` → sliding melspectrogram window → `embedding_model.onnx` → sliding 16×96 embedding window → `zipply.onnx` probability score.
  - Local WASM binaries served from `src/renderer/public/ort/` (`ort.env.wasm.wasmPaths = './ort/'`).
  - Cooldown **1500 ms** (`1.5s`) after each trigger so repeated triggers are suppressed.
- **Lifecycle (`src/renderer/src/voice/voice-audio-wakeword.ts`):**
  - Implements `VoiceAudioAdapter` cleanly, replacing `createVoiceAudioStub()` in `voice-view.ts` (or selected via capability check when `navigator.mediaDevices` is available, keeping unit/E2E tests safe).
  - Starts microphone & detector ONLY when Voice Mode is active AND mic is unmuted (`!micMuted`); stops tracks and suspends `AudioContext` immediately on mute or leaving Voice Mode.
- **IPC (`src/preload/index.ts`, `src/preload/index.d.ts`, `src/main/index.ts`):**
  - `window.api.voice.sendWakeWord(payload)` → `ipcRenderer.send('wake-word', payload)` → `ipcMain.on('wake-word', ...)` validated with `requireMainFrame(event)`.
- **Feedback UI:**
  - Plays `reply-ready.wav` (unless `speakerMuted`) and updates `#voice-headline` via `lineWipe` (`«Слушаю вас!»`) + shows a subtle confidence/status pill in `#voice-widgets-layer` for easy verification.
