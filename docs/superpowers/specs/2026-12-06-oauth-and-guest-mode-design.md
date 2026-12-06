# Дизайн: миграция на Zipply OAuth 2.0 + PKCE и гостевой режим со своим API

**Дата:** 2026-12-06  
**Статус:** Утверждено пользователем  
**Спецификация API:** `c:\Users\amnesia\Documents\ChatGPT\ZipplyWeb\docs\oauth-api.md`

---

## 1. Цель и границы задачи

Перевести основную работу настольного клиента Zipply на официальную авторизацию **Zipply OAuth 2.0 + PKCE** (`https://api.zipply.my` / `https://web.zipply.my`) с динамическими моделями, квотами, профилем, встроенным поиском, эмбеддингами и проверкой обновлений, сохранив второй режим — **«Гость со своим API»** (произвольный OpenAI-совместимый сервер по `Base URL` + `API-ключ`, без отдельного провайдера OpenRouter).

### Ключевые решения
- **Точка входа:** экран выбора при первом запуске (`#auth-gate` после `#startup-loader`) с двумя вариантами: **«Войти через Zipply»** и **«Войти как гость со своим API»**. Переключение режима доступно в любой момент из профиля и Настроек.
- **Общие локальные данные:** проекты, чаты, личный промпт, векторные индексы и настройки агента/терминала/оформления общие для обоих режимов и не теряются при входе, выходе или переключении.
- **Только «Свой API» для гостя:** отдельный провайдер OpenRouter и его пресеты удаляются (старые сохранённые настройки `openrouter_settings_v1` мигрируют в гостевой `custom`-профиль с сохранением `baseUrl` и ключей).
- **Только локальный STT:** облачное распознавание речи (`voiceProvider: 'router'`) и списки API-моделей STT полностью удаляются из настроек и `SpeechRecognitionService`; остаются только локальные модели на диске (`LocalSttService`) и опциональная озвучка `Fish Audio TTS`. Голосовые LLM, классификаторы и веб-поиск в голосе работают через активный режим (`zipply` или `guest`).
- **Обновления приложения:** `UpdateService` полностью переводится с GitHub Releases на публичный эндпоинт `GET https://api.zipply.my/api/oauth/apps/zipply-code/update`.

---

## 2. OAuth 2.0 + PKCE и жизненный цикл сессии (`ZipplyAuthService`)

### 2.1. Параметры OAuth-клиента
- **API / OAuth Server:** `https://api.zipply.my`
- **Authorization UI:** `https://web.zipply.my/oauth/authorize`
- **Client ID:** `zipply-code`
- **Scopes:** `profile:read limits:read code:api`
- **PKCE:** `code_challenge_method = "S256"`, `code_verifier` (64 случайных байта в `base64url`), `code_challenge = base64url(SHA-256(code_verifier))`, CSRF `state` (32 байта в `base64url`).
- **Discovery (RFC 8414):** лениво запрашивается и кэшируется `GET https://api.zipply.my/.well-known/oauth-authorization-server` (резервный путь `/api/oauth/.well-known/oauth-authorization-server`) с фолбэком на константы.

### 2.2. Redirect-стратегия и deep-link
1. **Основной redirect:** локальный эфемерный HTTP-сервер на `http://127.0.0.1:<ephemeralPort>/callback` (поднимается только на время попытки входа, таймаут ожидания 300 с, возвращает брендированную HTML-страницу успеха/ошибки, фокусирует окно Electron). Работает на Windows/Linux/macOS и в `electron-vite dev`.
2. **Резервный deep-link (`zipplycode://callback`):**
   - Регистрация схемы `zipplycode` в `electron-builder.yml` (`protocols`) и в `src/main/index.ts` (`app.requestSingleInstanceLock()`, `app.setAsDefaultProtocolClient('zipplycode')`, обработчики `second-instance` и `open-url`).
   - Входящий URL `zipplycode://callback?code=...&state=...` передаётся в `ZipplyAuthService.handleCallbackUrl()`, если активна сессия авторизации с ожиданием deep-link или совпавшим `state`.
3. Повторный вызов `startSignIn()` отменяет предыдущую незавершённую попытку входа (закрывает старый loopback-сервер и отклоняет её promise как отменённую).

### 2.3. Хранение, single-flight ротация refresh-токена и отзыв
- **Хранение секретов:** только в `main`-процессе в `SecretStore` (Electron `safeStorage`) под ключом `zipply_oauth_tokens_v1`:
  ```ts
  interface StoredOAuthTokens {
    accessToken: string
    refreshToken: string
    expiresAt: number // epoch ms
    scope: string
  }
  ```
  Токены **никогда** не отправляются в renderer и не добавляются в `RendererSecretIpc`.
- **Single-flight обновление (`refreshSession`):**
  - `POST https://api.zipply.my/api/oauth/token` (`Content-Type: application/x-www-form-urlencoded`) с `grant_type=refresh_token`, `client_id=zipply-code`, `refresh_token`.
  - Так как сервер при каждом refresh **ротирует `refresh_token` и аннулирует старый**, все одновременные вызовы (`getValidAccessToken()` при остатке `< 5 мин` и `refreshOnUnauthorized()` после `HTTP 401`) разделяют один активный `refreshPromise`.
  - При успешном ответе новая пара `{ access_token, refresh_token, expires_in, scope }` атомарно сохраняется в `SecretStore`.
  - При ответе `400`/`401` (`invalid_grant`, отозванная или истёкшая сессия) токены удаляются из `SecretStore`, состояние сессии переходит в `'expired'`, а подписчики уведомляются через событие `auth:stateChanged`.
- **Прозрачный транспорт (`createAuthorizedFetch`):** обёртка над `fetch`, которая:
  1. Получает свежий `accessToken` через `getValidAccessToken()`;
  2. Подставляет `Authorization: Bearer <accessToken>`;
  3. При получении `401` один раз вызывает `refreshSession(failedAccessToken)` (сравнение с использованным токеном защищает от повторного refresh, если соседний запрос уже обновил токен) и повторяет запрос с новым токеном; при отмене `AbortSignal` повторять запрос запрещено.
- **Выход (`signOut`):** вызывает `POST https://api.zipply.my/api/oauth/revoke` для `refresh_token` и `access_token` (best-effort с коротким таймаутом, чтобы оффлайн не блокировал выход), очищает `SecretStore` и кэш профиля/лимитов/моделей.

### 2.4. Профиль, аватар, лимиты и управление веб-сессиями
- `GET /api/auth/me` (`scope: profile:read`) — возвращает `UserDto`:
  - `id`, `email`, `isAdmin`, `sessionChannel`, `hasGoogleLinked`, `hasTelegramLinked`
  - `telegramProfile`: `{ telegramUserId, username, firstName, lastName, displayName, avatarUrl }` (где `avatarUrl` обычно `"/api/auth/me/avatar"`).
- `GET /api/auth/me/avatar` (`scope: profile:read`) — бинарный файл аватара (или `404`, если аватара нет). Так как `<img>` не может передать `Authorization: Bearer` к API напрямую, `ZipplyAuthService` скачивает аватар через `authorizedFetch`, кэширует на диск (`<userData>/oauth-avatar.bin` + `.meta.json`) и отдаёт в renderer `{ bytes: Uint8Array, mimeType: string }`, где UI создаёт `blob:` URL (совместимо с текущим CSP `img-src 'self' https: blob:`).
- `GET /api/auth/me/limits` (`scope: limits:read`) — возвращает `UsageLimits`:
  - `fiveHours`: `{ spent, reserved, limit, resetsAt, remainingApprox? }`
  - `week`: `{ spent, reserved, limit, resetsAt, remainingApprox? }`
  - `active?`: `{ planId, ... }` (активная подписка, если оформлена)
  - `averageCostPerRequest?`, `requiresTelegramLink`: boolean (если бесплатные лимиты требуют привязки Telegram на `web.zipply.my`).
- Профиль и лимиты кэшируются локально в `AppStorage` (без секретов) для мгновенного отображения на старте и фоново обновляются после инициализации окна и по кнопке «Обновить».
- Эндпоинты `POST /api/oauth/authorize`, `GET /api/oauth/sessions`, `DELETE /api/oauth/sessions/{id}` в API отмечены как `(Web session only)` — клиент их не вызывает с OAuth-токеном; для управления сессиями в браузере открывается `https://web.zipply.my`.

---

## 3. Контракты режимов, маршрутизация API и сервисы (`main` и `shared`)

### 3.1. Общие типы (`src/shared/provider.ts`, `src/shared/auth.ts`, `src/shared/models.ts`)
- `AuthMode = 'unselected' | 'zipply' | 'guest'`
- `ZipplySessionStatus = 'signed_out' | 'authorizing' | 'authenticated' | 'expired'`
- `ZipplyCodeModel` (элемент массива `data` в ответе `{ object: "list", data: [...] }` от `GET /api/code/models`):
  ```ts
  export type ZipplyModelCategory = 'chat' | 'classifier' | 'embeddings'

  export interface ZipplyCodeModel {
    id: string
    display_name: string
    description?: string | null
    category: ZipplyModelCategory
    context_length: number
    is_cybersecurity?: boolean
    icon_key?: string | null
    icon_url?: string | null
    is_default?: boolean
    reasoning_levels?: string[]
    default_reasoning_effort?: string | null
  }
  ```
- `ZipplyUserProfile`, `ZipplyLimitsSnapshot`, `ZipplyAuthState`:
  - `ZipplyUserProfile`: `{ id: string; displayName: string; username?: string | null; email?: string | null; hasTelegramLinked: boolean; hasGoogleLinked: boolean; avatarUrl?: string | null }`.
  - `ZipplyLimitsSnapshot`: `{ fiveHours: UsageWindowSnapshot; week: UsageWindowSnapshot; activePlanId?: string | null; activeExpiresAt?: string | null; averageCostPerRequest?: number | null; requiresTelegramLink: boolean }` (где `UsageWindowSnapshot = { spent: number; reserved: number; limit: number; resetsAt?: string | null; remainingApprox?: number | null }`).
  - `ZipplyAuthState`: `{ authMode: AuthMode; sessionStatus: ZipplySessionStatus; profile: ZipplyUserProfile | null; avatarVersion: number; limits: ZipplyLimitsSnapshot | null; models: ZipplyCodeModel[]; modelsFetchedAt: number | null; lastError: string | null }`. Бинарные данные аватара запрашиваются отдельно через `auth:getAvatar()` по `avatarVersion`, чтобы события `auth:stateChanged` оставались лёгкими.
- `ProviderStatus` очищается от `router: 'openrouter' | 'custom'` и `voiceProvider`:
  ```ts
  export interface ProviderStatus {
    authMode: AuthMode
    baseUrl: string            // В zipply: https://api.zipply.my/api/code; в guest: пользовательский URL
    apiMode: ApiMode           // В zipply всегда 'chat_completions'; в guest: 'chat_completions' | 'responses'
    model: string
    reasoningEffort: string    // Активное усилие мышления для текущей модели
    reasoningByModel: Record<string, string>
    fastModel: string
    classifierModel: string
    embeddingModel: string
    voiceModel: string         // Только ID локальной STT-модели
    hasKey: boolean            // В zipply: наличие валидной OAuth-сессии; в guest: наличие apiKey
    hasTavilyKey: boolean      // Актуально только в guest
    hasFishAudioKey: boolean
    fishAudioVoiceId: string
    fishAudioEnabled: boolean
  }
  ```

### 3.2. `ProviderSettings` (замена `OpenRouterSettings.ts`)
- Файл `src/main/services/ProviderSettings.ts` (класс `ProviderSettings`; `OpenRouterSettings.ts` удаляется после перевода всех импортов на `ProviderSettings`).
- Хранит в `SecretStore` раздельно:
  - общие настройки и выбор моделей для `zipply`-режима (`zipplyModel`, `zipplyFastModel`, `zipplyClassifierModel`, `zipplyEmbeddingModel`, `reasoningByModel`, `voiceModel`, `fishAudioVoiceId`, `fishAudioEnabled`);
  - настройки гостевого режима (`guestBaseUrl`, `guestApiMode`, `guestApiKey`, `guestModel`, `guestFastModel`, `guestClassifierModel`, `guestEmbeddingModel`, `tavilyApiKey`).
- **Миграция legacy-конфига (`openrouter_settings_v1`):**
  - Если новый ключ `provider_settings_v2` отсутствует, читается `openrouter_settings_v1`.
  - Если там был сохранён `apiKey` или явный `router === 'custom'` с `baseUrl` — переносится в `authMode: 'guest'` (`guestBaseUrl = router === 'custom' ? baseUrl : 'https://openrouter.ai/api/v1'`, сохраняются ключ, модели, `tavilyApiKey`, `fishAudio`).
  - Иначе `authMode` ставится `'zipply'`, если уже есть `zipply_oauth_tokens_v1`, либо `'unselected'` для показа `#auth-gate`.
- **Разрешение моделей в `getChatConfig()`:**
  - Для `authMode === 'zipply'`:
    - требует активную OAuth-сессию (`authService.hasTokens()`), иначе бросает понятную ошибку авторизации;
    - `baseUrl: 'https://api.zipply.my/api/code'`, `apiMode: 'chat_completions'`, `requestTransport: authService.createAuthorizedFetch()`;
    - сопоставляет `model` с категорией `'chat'` из кэша `/api/code/models` (если модель больше недоступна в тарифе или не выбрана — выбирает `is_default` или первую `chat`-модель); `contextLength` берёт из `model.context_length`;
    - `reasoningEffort` валидирует по `model.reasoning_levels` (дефолт `model.default_reasoning_effort || 'default'`);
    - `classifierModel` берёт из настройки или `is_default` среди `'classifier'` (`liquid/d1.3-ultra`), fallback на `fastModel` / `model`;
    - `embeddingModel` берёт из настройки или `is_default` среди `'embeddings'` (`mongodb/voyage-code-4`);
    - `fastModel` берёт из настройки или лёгкую/дефолтную `'chat'`-модель.
  - Для `authMode === 'guest'`:
    - требует заполненный `guestBaseUrl` и `guestModel` (локальные серверы вроде Ollama могут работать без `apiKey`, как и сейчас);
    - передаёт `baseUrl`, `apiMode`, `apiKey`, `tavilyKey`, выбранные модели и `reasoningEffort`.
- **Отдельные узкоспециализированные методы:**
  - `setActiveModel(model: string, reasoningEffort?: string): ProviderStatus` — быстрое сохранение из `#model-picker` без риска перезатереть гостевые поля или провалиться на валидации чужого режима;
  - `setVoiceModel(voiceModel: string): ProviderStatus` — безопасное сохранение локальной STT-модели из голосового экрана;
  - `getSpeechConfig()` возвращает только `{ voiceModel }` (без `voiceProvider` / `baseUrl` / `apiKey`).

### 3.3. Интеграция сервисов с `authMode`
1. **Чат и агент (`ChatService.ts`, `AgentRunService.ts`, `AgentRunner.ts`):**
   - `AgentRunService` берёт `provider.getChatConfig()` (включая `model`, `reasoningEffort`, `contextLength`, `authMode`, `requestTransport`) — выбор из `#model-picker` начинает реально работать в запросах агента.
   - В `ChatService.ts` удаляется `X-OpenRouter-Title` для `zipply`/`custom` запросов; заголовок `Authorization` не затирается, если запрос идёт через `authorizedFetch` (или передаётся пустой `apiKey`, а `authorizedFetch` сам проставляет актуальный Bearer-токен и обрабатывает `401` retry).
   - Если `AgentRunner` получает от `authorizedFetch` ошибку истёкшей/отозванной OAuth-сессии, он завершает запуск с типизированным кодом/сообщением, позволяющим UI показать кнопку «Войти снова».
2. **Эмбеддинги (`EmbeddingProvider.ts`, `CodeContextService.ts`):**
   - `ChatService.embed` использует `https://api.zipply.my/api/code/embeddings` и `config.requestTransport` (`authorizedFetch`) в режиме `zipply`.
   - `EmbeddingProvider.getUnavailableReason` проверяет `config.authMode === 'zipply'` (достаточно валидной сессии и `embeddingModel` без `apiKey`) и обновляет статус векторизации после входа/выхода или смены режима.
3. **Веб-поиск (`WebSearchClient.ts`, `TavilySearchTool.ts`, `VoiceQaPipeline.ts`):**
   - Общий модуль `src/main/services/WebSearchClient.ts` инкапсулирует поиск:
     - при `authMode === 'zipply'`: отправляет `POST https://api.zipply.my/api/code/tools/search` с JSON `{ query }` через `config.requestTransport` (`authorizedFetch`). Парсит официальный формат ответа `{ query, sources: Array<{ title, url, domain }>, snippets }` (и резервно поддерживает `{ answer, results }`). При `429` прокидывает понятное сообщение о лимитах/привязке Telegram.
     - при `authMode === 'guest'`: использует `https://api.tavily.com/search` + `tavilyApiKey` / `.tavily`.
   - Имя инструмента для LLM остаётся `web_search` (`TavilySearchTool` делегирует в `WebSearchClient`, а `VoiceQaPipeline.searchWeb` переиспользует его же — без дублирования).
4. **Распознавание речи (`SpeechRecognitionService.ts`):**
   - Удаляются облачные протоколы `transcriptions` / `openrouter_transcriptions` / `chat_input_audio`, `buildSpeechEndpoint` и ветка `voiceProvider === 'router'`.
   - `SpeechRecognitionService` всегда работает через `LocalSttService` (Whisper / GigaAM / Parakeet).
5. **Обновления (`UpdateService.ts`, `src/shared/updates.ts`):**
   - Удаляется `ZIPPLY_RELEASES_API_URL` (`api.github.com/...`).
   - Вводится `ZIPPLY_UPDATE_API_URL = 'https://api.zipply.my/api/oauth/apps/zipply-code/update'`.
   - `UpdateService.performCheck` запрашивает `${updateUrl}?currentVersion=${encodeURIComponent(currentVersion)}`, проверяет `hasUpdate` и `isUpdateAvailable`, валидирует `downloadUrl` (`https://`), сохраняет `releaseNotes` и `releaseName = displayName` в `UpdateState`.

---

## 4. IPC, Preload и Renderer UI

### 4.1. IPC-каналы и Preload (`src/main/ipc/AuthIpcHandler.ts`, `src/preload/index.ts`)
- `auth:getState` -> `ZipplyAuthState`
- `auth:getAvatar` -> `Promise<{ bytes: Uint8Array; mimeType: string } | null>`
- `auth:signIn` -> `Promise<ZipplyAuthState>` (запуск PKCE в системном браузере)
- `auth:cancelSignIn` -> `void`
- `auth:signOut` -> `Promise<ZipplyAuthState>` (отзыв токена + сброс сессии)
- `auth:refreshProfileAndLimits` -> `Promise<ZipplyAuthState>`
- `auth:refreshModels` -> `Promise<ZipplyAuthState>`
- `auth:enterGuestMode` -> `Promise<ZipplyAuthState>`
- `auth:openSessionsWeb` -> `Promise<void>` (`https://web.zipply.my`)
- Событие `auth:stateChanged` (`onStateChanged`) для синхронного обновления сайдбара, `#auth-gate`, `#model-picker` и Настроек.
- В `provider` IPC добавляется `provider:setActiveModel` (`{ model, reasoningEffort? }`) и `provider:setVoiceModel` (`{ voiceModel }`).

### 4.2. Экран входа `#auth-gate` (`src/renderer/index.html`, `src/renderer/src/auth-gate.ts`)
- Показывается поверх рабочей области (скрывая чат, но сохраняя безрамочную шапку управления окном `#window-minimize` / `#window-maximize` / `#window-close`), когда `window.api?.auth` доступен и `authMode === 'unselected'`.
- Автономный браузерный demo-режим (без `window.api`) продолжает запускаться сразу без `#auth-gate`, сохраняя работоспособность `demo-renderer.test.cjs`.
- Элементы карточки в стиле [DESIGN.md](../../../DESIGN.md):
  - Эмблема Zipply, заголовок «Добро пожаловать в Zipply».
  - Первичная кнопка «Войти через Zipply» (при ожидании показывает спиннер/статус «Завершите вход в браузере…», ссылку-кнопку «Открыть снова» и «Отмена»).
  - Вторичная кнопка «Войти как гость со своим API» — плавно раскрывает встроенную форму быстрого старта (`Base URL`, `Формат API`, `API-ключ`, `Основная модель`) и кнопку «Продолжить как гость» (или вход без немедленного ввода ключа с последующей настройкой в Настройках).

### 4.3. Сайдбар (`#sidebar-profile`) и динамический `#model-picker`
- **`#sidebar-profile`:**
  - Убирается захардкоженное имя `Amnesia`; в режиме `zipply` показывается имя/ник пользователя и аватар из `/api/auth/me` (с фолбэком на стандартную иконку/инициалы); в режиме `guest` — `Гость`.
  - При остатке лимита ≤ 15% (или ошибке `expired`) на кнопке профиля появляется аккуратный цветовой индикатор.
- **`#model-picker` (`src/renderer/src/model-picker.ts`):**
  - В режиме `zipply`: динамически строит сгруппированный список из `models.filter(m => m.category === 'chat')`, маппит `icon_key` на локальные SVG (`zipply`, `openai`, `claude`, `gemini`, `deepseek`, `zai`, `hunyuan`, `minimax`, `kimi`) или `icon_url`, отображает бейдж `Cyber` для `is_cybersecurity`, обновляет триггер `#composer-model` и синхронизирует ползунок мышления под `reasoning_levels` текущей модели (если уровней `<= 1`, ползунок фиксируется/скрывается).
  - В режиме `guest`: отображает текущую модель из `ProviderStatus` (или список пользовательских моделей, если настроено), поддерживает ползунок `Low / Pro / Max` (`low`, `medium`, `high`).
  - Каждое изменение модели или уровня мышления сразу вызывает `window.api.provider.setActiveModel(...)`.

### 4.4. Настройки (`#settings-workspace`)
1. **Новая вкладка «Аккаунт» (`#settings-panel-account`):**
   - Режим `zipply`: карточка профиля (аватар, имя, email, тариф/подписка), карточка лимитов из `/api/auth/me/limits` (прогресс-бары, сброс квот, кнопка «Обновить»), кнопка «Управлять сессиями на сайте», «Переключиться на гостя (свой API)» и «Выйти из аккаунта».
   - Режим `guest`: карточка «Гостевой режим (свой API)» и кнопка «Войти через Zipply».
2. **Вкладка «Провайдер и модели» (`#settings-panel-providers`):**
   - В режиме `zipply`: карточка статуса «Zipply OAuth (`https://api.zipply.my/api/code`)» + кнопка «Обновить список моделей»; поля `Основная`, `Быстрая`, `Классификатор`, `Эмбеддинги` используют combobox из реальных моделей `/api/code/models` по соответствующим категориям + кнопка «По умолчанию сервера»; секция `Tavily` скрыта.
   - В режиме `guest`: карточка «Свой API» (`Base URL`, `Формат API: Chat Completions / Responses`, `API-ключ`), ручные поля для 4 ролей моделей и карточка «Веб-поиск (`Tavily API-ключ`)». Все упоминания и сегмент `OpenRouter` удалены.
3. **Вкладка «Голос» (`#settings-panel-voice`):**
   - Удалены сегмент `Источник распознавания речи (Локально / Через API)` и поле `#settings-model-voice` с облачными пресетами; остаётся только `LocalSttPicker` (скачивание и выбор локальной STT-модели) и блок `Fish Audio TTS`.
4. **Вкладка «Система» (`#settings-panel-data`):**
   - Блок обновлений отображает `latestVersion`, `releaseNotes` и кнопку перехода на `downloadUrl` из `/api/oauth/apps/zipply-code/update`.

---

## 5. Обработка ошибок и стратегия тестирования

### 5.1. Обработка граничных случаев и ошибок
- **Истёкший/отозванный токен во время работы:** `ZipplyAuthService` переходит в `sessionStatus: 'expired'`, чат и голос возвращают явную ошибку «Сессия Zipply истекла — войдите снова или переключитесь на свой API» с быстрыми действиями перехода в Настройки / повторного входа; открытые чаты и несохранённый ввод сохраняются.
- **Оффлайн при старте:** наличие кэшированных токенов + кэшированного профиля/моделей в `AppStorage` позволяет открыть рабочую область мгновенно; сетевые ошибки фонового обновления `/me`, `/limits`, `/models` не сбрасывают авторизацию (сброс происходит только при `400`/`401` на `/api/oauth/token` или явном выходе).
- **Превышение лимитов (`402`/`429`) или `requiresTelegramLink`:** сообщение об ошибке в чате предлагает открыть вкладку «Аккаунт» в Настройках и обновить лимиты (а при `requiresTelegramLink: true` — привязать Telegram или оформить подписку на `https://web.zipply.my`).
- **Смена тарифа / исчезновение выбранной модели:** при обновлении `/api/code/models` отсутствующая модель мягко заменяется на `is_default` без падения запуска.

### 5.2. Тестирование
- **Unit-тесты (`node --test tests/*.test.cjs`):**
  - `tests/zipply-auth.test.cjs`: PKCE (`S256`), discovery кэш и фолбэк, loopback callback + `state` проверка + отмена старой попытки, single-flight ротация `refresh_token` при 5 параллельных запросах и `401` retry, отзыв при `invalid_grant`, `signOut` с `/api/oauth/revoke`, `/me`, `/limits`, `/models`.
  - `tests/provider-settings.test.cjs` (обновление/замена `openrouter-settings.test.cjs`): миграция `openrouter_settings_v1` -> `guest`, работа `zipply` vs `guest`, удаление `voiceProvider: 'router'`, валидация `setActiveModel` и `setVoiceModel`.
  - `tests/web-search.test.cjs` (расширение `tavily-search-tool.test.cjs`): маршрутизация `web_search` и `VoiceQaPipeline.searchWeb` на `POST /api/code/tools/search` в режиме `zipply` и на Tavily в режиме `guest`.
  - `tests/embedding-provider.test.cjs`: работа `EmbeddingProvider` и `ChatService.embed` в режиме `zipply` без `apiKey`.
  - `tests/update-service.test.cjs`: проверка `GET /api/oauth/apps/zipply-code/update`, `hasUpdate`, `releaseNotes`, валидация `https://` `downloadUrl`.
  - `tests/wakeword.test.cjs`: обновление тестов `SpeechRecognitionService` под local-only STT.
- **E2E-тесты (`tests/e2e/`):**
  - проверка `#auth-gate` (вход через mock OAuth / переход в гостевой режим), скрытия/отображения `#sidebar-profile`, переключения вкладок «Аккаунт» / «Провайдер и модели» / «Голос» и динамического `#model-picker`, а также сохранение работоспособности `demo-renderer.test.cjs` в браузерном режиме.
