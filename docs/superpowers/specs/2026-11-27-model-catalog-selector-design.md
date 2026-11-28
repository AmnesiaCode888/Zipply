# Дизайн каталога моделей и морфинг-селектора (OAuth + Zipply)

## 1. Контекст и цель
Сейчас в `ModeSelector` доступны только локально зашитые модели Zipply (`Zipply Pro`, `Zipply Lite`, `Zipply Ultra`) с фиксированными четырьмя уровнями мощности (`off`, `low`, `high`, `max`). Согласно `OAUTH.md` и серверной реализации (`CodeChatController` / `CodeChatEndpoints`), авторизованный клиент получает через `GET /api/code/models` единый каталог, включающий:
- модели **Zipply** (`deepseek-v4-1-flash-1017-uncensored`, `glm-5-3-flash-uncensored`) — **без цензуры**;
- онлайн-модели **сторонних компаний** через Venice (`openai-gpt-62-*`, `claude-*`, `gemini-4-*`, `kimi-k3-*`, `z-ai-glm-5-*`) — **обычные (с цензурой)**.

Цель — реализовать синхронизацию каталога по OAuth, чёткое визуальное разделение «Без цензуры» vs «С цензурой», иконки для всех компаний/моделей, группировку по компаниям и плавно морфирующий компактный поповер вместо длинного списка.

## 2. Архитектура и потоки данных
### 2.1. Единый реестр метаданных (`src/shared/models.ts`)
- Вводятся типы `ModelCensorship = 'uncensored' | 'censored'`, `ModelCompanyId = 'zipply' | 'openai' | 'anthropic' | 'google' | 'moonshot' | 'zai' | 'other'` и `CatalogModelOption`.
- `ZIPPLY_FALLBACK_MODELS` содержит локальные определения `Zipply Pro` (`isAvailable: true`), `Zipply Lite` (`isAvailable: true`) и `Zipply Ultra` (`isAvailable: false`, «Скоро появится») с `censorship: 'uncensored'`.
- Функция нормализации преобразует сырые записи `GET /api/code/models` в `CatalogModelOption`:
  - определяет `companyId` и `companyName` по `id` (`openai-` -> OpenAI, `claude-` -> Anthropic, `gemini-` -> Google, `kimi-` -> Moonshot, `z-ai-` -> Z.ai, Zipply-модели -> Zipply);
  - нормализует `reasoning_levels` (`none`/`disabled` -> `off`), сохраняет `default_reasoning_effort`;
  - генерирует аккуратное `shortName` для триггер-кнопки;
  - сохраняет порядок компаний: `openai`, `anthropic`, `google`, `moonshot`, `zai` (и скрывает компании, у которых на сервере сейчас 0 онлайн-моделей).
- `getModelContextLength` дополняется правилами для `gemini-4-*` (`1_000_000`), `openai-gpt-6*`, `kimi-k3*`, `z-ai-glm-5*` (`200_000`, как и `claude-*`).

### 2.2. Main-процесс (`ModelCatalogService`, `ModelsIpcHandler`, `preload`)
- `ModelCatalogService` (`src/main/services/ModelCatalogService.ts`) использует `authService.authorizedFetch('/api/code/models')` и кэширует каталог на **5 минут**.
- Параллельные вызовы `refresh()` дедуплицируются через общий `inFlight` promise.
- Подписка на `authService.on('stateChanged')`: при входе обновляет каталог в фоне; при выходе сбрасывает динамический кэш компаний, оставляя локальный fallback Zipply.
- При ошибке (`503`, сеть) с готовым кэшем возвращает последний удачный список с флагом `stale: true`; без кэша — локальный список Zipply + понятную ошибку для UI, не ломая работу Zipply.
- IPC-каналы: `models:get`, `models:refresh`, событие `models:updated`; проброс в `window.api.models`.

### 2.3. Валидация `reasoningEffort` и протокол чата
- Серверный прокси `CodeChatEndpoints` возвращает `400`, если отправить неподдерживаемый `reasoning_effort` или передать его модели с `reasoning_levels: []`.
- Добавляется helper `resolveSupportedReasoningEffort(model, preferredEffort)`:
  - если `model.reasoningLevels.length === 0`, возвращает `null` (и в `ChatConfig` поле `reasoningEffort` не передаётся / опускается в `completionsProtocol.ts`);
  - если `preferredEffort` входит в `model.reasoningLevels`, возвращает его;
  - иначе выбирает `model.defaultReasoningEffort` (если валиден), либо ближайший эквивалент (`medium`/`high`, `xhigh`/`max`), либо первый элемент.
- Настройки хранят `defaultModel`, `reasoningEffort` и `modelReasoningEfforts?: Record<string, string>`, чтобы переключение на модель без настраиваемого мышления не затирало выбранный уровень для других моделей.
- `AgentIpcHandler` перед запуском агента дополнительно сверяет `reasoningEffort` с `modelCatalog.resolveReasoningEffortForModel(modelId)`.

## 3. UI/UX и дизайн-система (`AGENTS.md`)
- **Кнопка триггера (`ModeTriggerButton`):** отображает иконку активной компании/модели + `shortName` (+ `· ${effort}`, если модель поддерживает уровни мощности) + `ChevronDown`.
- **Иконки (`ModelCompanyIcon`):** чистые векторные SVG-иконки (`currentColor` / фирменный монохромный штрих) для Zipply, OpenAI, Anthropic (Claude), Google (Gemini), Moonshot (Kimi) и Z.ai (GLM).
- **Морфирующий `ModePopover`:**
  - строго по `AGENTS.md`: `shadow-none`, скруглённые углы (`rounded-[23px]`, `rounded-[18px]`, `rounded-full`), без резких белых обводок (`border-[0.5px] border-hairline` только на внешнем контейнере поповера, внутри `border-none`).
  - **Начальный экран при открытии:** если активна Zipply-модель — экран `zipply` («Без цензуры»); если активна обычная модель компании — экран `companies` («С цензурой») с выбранной компанией активной модели.
  - **Экран `zipply`:** динамический слайдер «Мощность» + кнопка сброса; заголовок с бейджем **`Без цензуры`**; список Zipply Pro / Zipply Lite / Zipply Ultra с иконкой Zipply; кнопка внизу **`Обычные модели · С цензурой ›`** со стеком мини-иконок компаний.
  - **Экран `companies`:** верхняя панель с кнопкой возврата **`‹ Zipply · Без цензуры`**, бейджем **`С цензурой`** и кнопкой обновления каталога; адаптивный слайдер «Мощность» (или компактная строка «Мышление не настраивается» при `reasoningLevels: []`); горизонтальные вкладки-чипсы компаний с иконками; список 1–3 моделей выбранной компании с иконками и описанием; аккуратные состояния загрузки / отсутствия входа / ошибки с кнопкой «Повторить».
  - Плавная смена экранов внутри единого контейнера поповера без отдельного огромного выпадающего меню.

## 4. Тестирование и проверка
- Unit-тесты `tests/model-catalog-shared.test.cjs`: парсинг `/api/code/models`, маппинг всех 11 Venice-моделей на компании, группировка, `censorship`, `getModelContextLength`, `resolveSupportedReasoningEffort`.
- Unit-тесты `tests/model-catalog-service.test.cjs`: кэш 5 минут, дедупликация, обработка `503`/офлайна и stale-кэша, сброс при logout.
- Обновление `tests/model-selector.test.cjs`: проверка рендера экранов `zipply` («Без цензуры») и `companies` («С цензурой»), вкладок компаний, иконок, динамических уровней слайдера, пропуска `reasoning_effort` в `ChatService` при `undefined`/`default`.
- Прогон `npm run typecheck`, `npm test`, `npm run build`.
