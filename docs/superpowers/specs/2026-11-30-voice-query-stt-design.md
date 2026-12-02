# Voice Query Speech Recognition Design

## Goal
Allow users to configure a dedicated speech recognition model (`voiceModel`) in Router Settings, capture spoken user queries after `"Zipply"` wake word (or during Push-to-Talk), transcribe via the configured model, and display the recognized query in Voice Mode without auto-sending to the coding agent yet.

## Components
1. **Router Model Role (`voiceModel`):**
   - Added to `RouterModelRoles`, `ProviderSettingsInput`, `ChatConfig`, `OpenRouterSettings` (`SecretStore`), `settingsService.ts`, and `#settings-dialog` (`#settings-model-voice` + `#router-voice-models` datalist).
   - Default: `google/gemini-2.5-flash`.
2. **Main STT Service (`SpeechRecognitionService`) & IPC (`voice:transcribe`):**
   - Auto-selects protocol from `voiceModel`:
     - Specialized STT (`whisper*`, `*transcribe*`, `faster-whisper*`, `distil-whisper*`) -> `POST <baseUrl>/audio/transcriptions` (`multipart/form-data` WAV).
     - Multimodal audio chat models (OpenRouter `google/gemini-2.5-flash`, `openai/gpt-4o-audio-preview`, etc.) -> `POST <baseUrl>/chat/completions` with `type: 'input_audio'` (base64 WAV).
3. **Renderer Speech Capture & WAV Encoding:**
   - Reuses the single `AudioWorklet` 16 kHz mono 1280-sample stream (`VoiceAudioWakeWord`) without opening a duplicate `MediaRecorder`.
   - `SpeechQueryRecorder`: 5-frame (~400 ms) pre-buffer, adaptive RMS VAD endpointing (6 s speech-start timeout, ~1.2 s trailing silence stop, 15 s max duration), plus Push-to-Talk hold/release capture.
   - `encodePcm16Wav`: encodes PCM16 16 kHz mono WAV.
4. **Voice Mode UI (`voice-view.ts`):**
   - Displays capture/transcription states (`Слушаю запрос…`, `Распознаю…`) and renders the recognized user speech in `#voice-transcript` (plus updates `.voice-captions-text`).
