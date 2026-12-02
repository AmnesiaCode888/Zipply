# Zipply First-Word Wake Detector & GigaAM Fix Plan

> **For agentic workers:** Follow TDD (`test-driven-development`) for all TypeScript/Python behavior changes, verify every check directly with fresh tool output (`verification-before-completion`), and keep UI changes aligned with `DESIGN.md`.

**Goal:** Make addressing Zipply by its wake word (`"Zipply"` / `"Зипли"`) fast, consistent, and reliable as the first word of a request, on par with or better than custom words like `"Jarvis"`.

**Root Causes Identified:**
1. `zipply.onnx` was trained (`D:\tmp\zipply-ww-data\train_zipply.py`) only on 4 Piper voices inside a single fixed silence-centered slice (`embed_fixed_windows`), with zero co-articulated `"<wake>, <command>"` examples, zero room/mic acoustics, and a rigid flattened linear layer (`dmitri speed=1.15 + command` dropped to `0.016`).
2. `WakeWordOnnxRunner.reset()` wipes 16 frames (`1.28 s`) of continuous audio history after every query/cancel (`validEmbeddings = 0`), leaving the detector deaf for 1.28 s, while initial cold frames with `ones` padding falsely spiked `0.8286` on `neg_speech_ru.wav`.
3. `getCustomWakeWords` in `wakeword-preferences.ts` excluded `'Zipply'` and `'Зипли'`, preventing passive local STT probing (`probeCustomWakeWord`) from verifying `'Zipply'`/`'Зипли'` even when fast local `onnx-asr` (`gigaam-v4`) was active — unlike `"Jarvis"`.
4. `GigaAM v4` greedy RNN-T decoding sometimes dropped weak `'Зипли'` (`'Спасибо за.'`) or mapped it to `'Zibli'` / `'Сипри'` because `"Зипли"` is out-of-vocabulary without shallow hotword prefix boosting.
5. There is no personal voice calibration flow for a user's own microphone, room acoustics, and pronunciation.

---

### Task 1: Overhaul & Retrain `zipply.onnx` (`D:\tmp\zipply-ww-data\train_zipply.py` -> `src/renderer/public/models/wakeword/zipply.onnx`)
- Synthesize positive clips across Piper EN (`libritts_r`, `lessac`), Piper RU (`dmitri`, `irina`), and Windows SAPI (`Microsoft Irina`, `Microsoft David`, `Microsoft Zira`), plus VTLP/formant-warped speakers and synthetic RIR + mic EQ.
- Include both standalone `"Зипли"`/`"Zipply"` AND spliced co-articulated `"<wake>, <command>"` examples with sliding-window multi-frame positives (`[t_end-1, t_end, t_end+1, t_end+2]`).
- Add `baselineEmbedding`-seeded (`ones(76, 32)`) early-onset negative windows into `train_neg` to eliminate startup speech false spikes (`neg_speech_ru.wav`).
- Replace the flat positional `Linear(1536, 128)` input with a shift-tolerant multi-scale 1D-Conv + pooling + LayerNorm + residual MLP head preserving exact ONNX signature `input: (1, 16, 96) -> probability: (1, 1)`.
- Benchmark on held-out speed sweeps (`0.80x..1.25x`), co-articulated `"Зипли, какая сегодня погода?"`, and early-frame noise/speech checks via `scripts/voice-quality-eval.cjs`.

### Task 2: Remove Post-Query Reset Blindness & Reduce Cold Warmup (`wakeword-onnx-runner.ts`, `wakeword-engine.ts`, `voice-audio-wakeword.ts`)
- TDD first in `tests/wakeword.test.cjs`:
  - `engine.reset()` preserves live continuous runner audio buffer (`resetRunnerStream = false` default), clearing only debounce/hit streaks/cooldown.
  - Explicit `engine.reset(false, true)` / cold start resets `WakeWordOnnxRunner` buffers cleanly and warms up in `6` real frames (`~0.48 s`) instead of `16` (`1.28 s`) once verified safe against early-frame spikes.
- Update `voice-audio-wakeword.ts` callers so `transcribeQuery`, `onQueryCancelled`, `onDetected`, and `triggerManualCapture` preserve rolling audio continuity, while `teardownAudio`, `setInputMode`, and `setAssistantSpeaking` perform a clean buffer reset.

### Task 3: Fast Local STT Passive Check for `'Zipply'`/`'Зипли'` & RNN-T Hotword Beam Booster (`voice-audio-wakeword.ts`, `wakeword-preferences.ts`, `scripts/local-stt-server.py`)
- Keep `getCustomWakeWords` unchanged for existing API contracts; add `getPassiveSttWakeWords` and update `voice-audio-wakeword.ts` so when `prefs.customWordsAssist` is enabled and fast local `onnx-asr` (`gigaam-v4`/`gigaam-v3`/`parakeet-v3`) is installed, passive STT probing covers **all** `prefs.wakeWords` including `'Zipply'` and `'Зипли'`.
- Implement a verified `HotwordRnntBooster` in `scripts/local-stt-server.py` (proper RNN-T `step`/`<blank>` semantics, beam=4, completion-only sequence bonus for hotwords parsed from `prompt`, bounded so non-hotword sentences are untouched) and add Python/Node unit tests covering missed `'Зипли'` recovery without false positives on `'Simply'` / `'Спасибо за помощь...'`.

### Task 4: Personal Voice Calibration ("Настроить под мой голос") (`personal-wake-calibrator.ts`, `wakeword-onnx-runner.ts`, `voice-mini-settings.ts`, `voice-view.ts`, `voice-workspace.css`)
- Design & benchmark a discriminative lightweight personal adapter over `featureBuffer` (`16 x 96`) in Python (regularized logistic / centered prototype scorer comparing user's 4 recorded `"Зипли"`/`"Zipply"` takes against negative speech statistics) to ensure wide separation (`>= 0.75` vs `< 0.15` same-speaker negatives).
- Add `personal-wake-calibrator.ts` (storage + scoring + live mic capture calibration helper using existing `melspectrogram.onnx` + `embedding_model.onnx`), integrate into `WakeWordOnnxRunner`, and add a compact dark-themed calibration control inside `VoiceMiniSettings -> Слова и шум` following `DESIGN.md`.

### Task 5: Full Verification
- Re-run `scripts/voice-quality-eval.cjs` across baseline and co-articulated clips + verify `HotwordRnntBooster` Python tests.
- Run `npm run typecheck`, `npm test`, `.\node_modules\.bin\electron-vite.cmd build`, and `node --test --test-concurrency=1 tests/e2e/*.test.cjs`.
