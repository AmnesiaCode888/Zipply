# Дизайн: Системный трей, фоновый Джарвис и фоновые кодинг-агенты

**Дата:** 2026-12-06
**Статус:** Утверждено пользователем (Вариант A)

## 1. Цель и требования

Обеспечить качественную, стабильную и управляемую работу в системном трее одновременно для **Джарвиса** (голосовой ассистент + wake-word + оверлей + TTS) и **кодинг-агентов** (чаты, субагенты, подтверждения, отложенные задачи):

1. **Системный трей и жизненный цикл окна:**
   - Нажатие `×` (`window:close` / системное закрытие) скрывает окно в системный трей (`mainWindow.hide()`), а не завершает приложение, пока включён `closeToTray` (по умолчанию `true`).
   - Сворачивание (`—`) остаётся на панели задач по умолчанию, с опцией `minimizeToTray` (`false` по умолчанию).
   - Полный выход из приложения выполняется из меню трея («Выход из Zipply») или при системном завершении сеанса, корректно завершая `processManager`, `terminalSessionManager`, `ScheduledTaskStore` и `TrayManager`.
   - Поддержка автозапуска с системой сразу в трей (`launchAtStartup`, флаг `--tray`, без показа главного окна при автостарте).
   - Повторный запуск (`second-instance`), OAuth callback (`focusWindow`), клик по трею или уведомлению поднимают скрытое окно (`showMainWindow()`).

2. **Фоновый Джарвис:**
   - Жизненный цикл голосового контроллера отделяется от видимости вкладки `#sidebar-voice` в `section-switcher.ts`.
   - После прохождения экрана входа (`auth-gate`) и при наличии локальной STT-модели Джарвис автоматически слушает в фоне при активной настройке `backgroundVoiceEnabled` (по умолчанию `true`) — как при скрытом в трей окне, так и при работе в чатах/настройках.
   - В фоновом запуске подавляются модалки онбординга (`devNotice`, авто-открытие `miniSettings`, окно калибровки голоса); они открываются только при переходе на вкладку голоса.
   - `VoiceOverlayWindow` отображается не только при скрытом/неактивном окне, но и когда открыта вкладка `workspace` или `settings` (прямо поверх, не забирая фокус), и скрывается на самой вкладке `voice`.
   - Двусторонняя синхронизация состояния микрофона (`micMuted`) и `backgroundVoiceEnabled` между треем, голосовым UI и настройками.
   - Устойчивость аудио 24/7: при `document.hidden` останавливаются `requestAnimationFrame`-циклы, но сохраняются `AudioContext`/`AudioWorklet`/ONNX/TTS; добавляется восстановление захвата при `powerMonitor.resume`, смене аудиоустройств (`devicechange`) и завершении аудиотрека (`onended`).

3. **Кодинг-агенты в фоне и уведомления:**
   - Главное окно остаётся живым (`backgroundThrottling: false`), поэтому `AgentRunService`, `chat-live.ts`, `ScheduledTaskStore` и `chat-sessions.ts` продолжают выполнять задачи, сохранять историю и чекпоинты.
   - В main-процессе `TrayCoordinator` агрегирует живое состояние активных/ожидающих/завершённых чатов от `AgentRunService`, `AgentInteractionBroker` и рендерера (`tray:syncState`).
   - Системные уведомления (`Electron Notification`) отправляются (если `agentTrayNotifications === true` и окно скрыто/не в фокусе или событие произошло в неактивном чате) при:
     - запросе подтверждения (`approval_request`);
     - вопросе агента (`question_request`);
     - завершении задачи (`done`);
     - ошибке (`error`);
     - срабатывании напоминания (`reminder`).
   - Клик по уведомлению или пункту чата в меню трея открывает главное окно и переключается на нужный чат (`tray:openChat`).

4. **Голосовой мост «Джарвис ↔ Кодинг-агенты»:**
   - Новый тулкит `'coding_agents'` в `VoiceFastClassifier` и `VoiceTurnOrchestrator` + `VoiceCodingBridge`.
   - Голосом из трея, чата или вкладки голоса можно:
     - узнать статус активных/ожидающих/недавних кодинг-агентов и проектов (`status`);
     - отправить новую задачу в активный/указанный проект или чат (`dispatch`);
     - добавить уточнение работающему агенту (`steer`);
     - остановить работающего агента (`stop`);
     - открыть окно на нужном чате, например там, где агент ждёт подтверждения (`open_chat`).
   - Задачи маршрутизируются в реальные чат-сессии через `composer.ts` / `AgentRunService`, сохраняя права доступа (`accessMode`), доверенные папки, журнал и чекпоинты.

## 2. Ключевые модули

- **Shared:**
  - `src/shared/tray.ts` — контракты состояния трея, агентов, голосового статуса, настроек и команд.
  - `src/shared/voiceAssistant.ts` — тулкит `'coding_agents'` и структурированное намерение `VoiceCodingAgentAction`.
- **Main process:**
  - `src/main/services/WindowManager.ts` — `isQuitting`, перехват `close`/`minimize`, `showMainWindow()`, `startHidden`.
  - `src/main/services/TrayManager.ts` — нативный `Tray`, отрисовка/бейдж иконки статуса, динамическое меню и tooltip.
  - `src/main/services/TrayCoordinator.ts` — единая агрегация состояния Джарвиса и кодинг-агентов, `Notification`, маршрутизация команд трей ↔ рендерер и `app.setLoginItemSettings`.
  - `src/main/services/voice/VoiceCodingBridge.ts` — исполнение голосовых команд к кодинг-агентам (`status`, `dispatch`, `steer`, `stop`, `open_chat`).
  - `src/main/services/voice/VoiceFastClassifier.ts`, `VoiceTurnOrchestrator.ts`, `VoiceOverlayWindow.ts` — поддержка `coding_agents` и показ оверлея вне вкладки `voice`.
  - `src/main/services/AgentRunService.ts`, `src/main/ipc/AgentInteractionBroker.ts`, `src/main/ipc/AgentIpcHandler.ts` — хуки жизненного цикла запусков и взаимодействий.
  - `src/main/ipc/TrayIpcHandler.ts`, `src/main/index.ts` — IPC-каналы, `powerMonitor` resume-уведомление в рендерер, `--tray` старт.
- **Preload & Renderer:**
  - `src/preload/index.ts`, `src/preload/index.d.ts` — `window.api.tray` и события `powerResume`.
  - `src/renderer/src/services/settingsService.ts`, `src/renderer/index.html`, `src/renderer/src/settings-view.ts` — настройки трея и фона.
  - `src/renderer/src/section-switcher.ts`, `src/renderer/src/voice/voice-view.ts`, `src/renderer/src/voice/voice-audio-wakeword.ts`, `src/renderer/src/voice/voice-tts-player.ts` — непрерывный фоновый Джарвис и автовосстановление аудио.
  - `src/renderer/src/composer.ts`, `src/renderer/src/chat-sessions.ts`, `src/renderer/src/chat-timeline.ts`, `src/renderer/src/tray-bridge.ts` — синхронизация статусов чатов в трей, выполнение команд из трея/Джарвиса, безопасный рендер при скрытии окна.

## 3. Тестирование и защита среды

- В `ZIPPLY_E2E_ROOT` (без `ZIPPLY_ENABLE_TRAY_E2E=1`) и `NODE_ENV === 'test'` трей-иконка, `closeToTray`, ОС-уведомления и `setLoginItemSettings` отключены, чтобы не ломать существующие E2E-тесты и системный автозапуск.
- Unit-тесты:
  - `tests/tray-coordinator.test.cjs` — агрегация статусов агентов и Джарвиса, логика уведомлений, фильтрация, настройки.
  - `tests/voice-coding-bridge.test.cjs` — классификация `coding_agents` в `VoiceFastClassifier` и работа `VoiceCodingBridge` + `VoiceTurnOrchestrator`.
  - Обновление/прогон `tests/voice-assistant.test.cjs`, `tests/voice-state.test.cjs`, `tests/scheduled-tasks.test.cjs`.
- E2E-тест:
  - `tests/e2e/electron-tray-lifecycle.test.cjs` (`ZIPPLY_ENABLE_TRAY_E2E=1`) — закрытие окна скрывает в трей вместо выхода, агент в скрытом окне доходит до конца, повторный показ восстанавливает окно, а выход через команду трея завершает процесс.
