# Voice Agent UI & Zero-Idle Architecture Design

**Date:** 2026-11-30  
**Scope:** Design stubs for the Voice Agent mode in Zipply with minimal runtime overhead.

## 1. Navigation & Section Isolation
- `.sidebar-sections` keeps 3 buttons:
  1. `#sidebar-workspace` — Workspace / Chats (default active, `aria-current="page"`).
  2. `#sidebar-voice` — Voice Agent (replaces the disabled "Запланированное" stub, uses `Audio.svg`).
  3. Plugins button — remains a disabled stub.
- Switching to `#sidebar-voice` sets `body[data-section="voice"]`, closes/hides chat sidebars and right workspace panels (remembering open state for restoration on return), hides `.chat-status`, `#window-workspace`, `.chat-feed`, and `.composer` (`hidden` + `inert` + `content-visibility: hidden`), and pauses background chat welcome timers/animations.
- Only `.sidebar-sections` (top-left), `.sidebar-profile` (bottom-left), and the 3 window buttons (`minimize`, `maximize`, `close`, top-right) remain visible alongside `#voice-workspace`.

## 2. Voice Workspace & Controls (Design Stubs)
- `#voice-workspace` hosts:
  - `#voice-widgets-layer` — isolated layer reserved for future floating voice widgets and the live-captions preview stub.
  - `.voice-hero` — centered `zipply.svg` emblem + live state headline (`Привет, я zipply` / `Микрофон выключен` / `Режим рации` / etc.).
  - `.voice-dock` -> `.voice-pill` — compact bottom-center capsule (`#242424`, `0.4px` `--control-outline`, pill radius) with 2 primary buttons:
    - Left (`#voice-secondary-toggle`): opens an anchored popover (`.voice-popover`) above the pill with design stubs for **Субтитры**, **Звук агента**, **Режим ввода (Свободно / Рация)**, and **Сбросить / Пауза**.
    - Right (`#voice-mic-toggle`): circular `40×40` microphone mute/unmute toggle (`--accent` active state, muted `#ff453a` slash state).

## 3. Low-Load Architecture
- **Lazy bundle:** `section-switcher.ts` dynamically imports `./voice/voice-view` only on the first click on `#sidebar-voice`. Zero voice DOM/CSS animations/JS initialize on app startup.
- **Zero idle cost:** Leaving voice mode sets `#voice-workspace` to `hidden` + `inert`, stops any stub timers/animations, and invokes `VoiceAudioAdapter.stop()`. Leaving workspace pauses `chat-welcome.ts` greeting timers.
- **Clean boundaries:** `voice-types.ts` (contracts) → `voice-state.ts` (pure state store) & `voice-audio-stub.ts` (future `AudioWorklet` adapter boundary) → `voice-view.ts` (DOM presentation).
