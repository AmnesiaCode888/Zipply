<div align="center">

  <p>
    <a href="README.md">English</a> &nbsp;|&nbsp; <strong>Русский</strong>
  </p>

  <img src="resources/icon.png" width="108" height="108" alt="Логотип Zipply" />

  # Zipply

  **ИИ-агент для программирования на Windows и Linux**

  [![Website](https://img.shields.io/badge/Сайт-zipply.my-2563EB?style=flat-square&logo=googlechrome&logoColor=white)](https://zipply.my/ru?utm_source=github&utm_medium=referral&utm_campaign=readme_ru)
  [![Version](https://img.shields.io/github/v/release/AmnesiaCode888/Zipply?color=1E293B&style=flat-square&logo=github&logoColor=white)](https://github.com/AmnesiaCode888/Zipply/releases)
  [![Telegram](https://img.shields.io/badge/Telegram-@zipplyai-229ED9?style=flat-square&logo=telegram&logoColor=white)](https://t.me/zipplyai)
  [![TypeScript](https://img.shields.io/badge/TypeScript-5.9-3178C6?style=flat-square&logo=typescript&logoColor=white)](https://www.typescriptlang.org/)
  [![Electron](https://img.shields.io/badge/Electron-33-1E293B?style=flat-square&logo=electron&logoColor=white)](https://www.electronjs.org/)

  <p>
    Откройте папку проекта, поручите агенту правку и проверьте изменения по строкам.<br/>Запускайте тесты в терминале, подключайте OpenRouter и управляйте задачами через Telegram.
  </p>

  <p>
    <a href="https://zipply.my/ru?utm_source=github&amp;utm_medium=referral&amp;utm_campaign=readme_ru">
      <img src="https://img.shields.io/badge/Скачать_на-zipply.my-2563EB?style=for-the-badge&logo=windows&logoColor=white" alt="Скачать на zipply.my" />
    </a>
    &nbsp;
    <a href="https://github.com/AmnesiaCode888/Zipply/releases">
      <img src="https://img.shields.io/badge/GitHub-Релизы-1E293B?style=for-the-badge&logo=github&logoColor=white" alt="GitHub Релизы" />
    </a>
  </p>

</div>

---

## Первая правка с Zipply

1. Установите [Zipply Desktop](https://zipply.my/ru?utm_source=github&utm_medium=referral&utm_campaign=readme_ru), выберите модель и откройте копию папки [examples/first-edit](examples/first-edit). Для проверки нужен Node.js 22.
2. Отправьте агенту задание «В greeting.mjs убери пробелы по краям имени. Для пустого имени используй Guest. Добавь тест для строки из пробелов и запусти node --test».
3. В панели изменений проверьте правку и новый тест. Все тесты должны пройти. Чтобы вернуться к исходному примеру, откатите изменения только этих двух файлов.

[Telegram](https://zipply.my/ru/guides/telegram-coding-agent?utm_source=github&utm_medium=referral&utm_campaign=readme_ru) · [OpenRouter](https://zipply.my/ru/guides/openrouter-coding-agent?utm_source=github&utm_medium=referral&utm_campaign=readme_ru) · [MCP](https://zipply.my/ru/guides/mcp?utm_source=github&utm_medium=referral&utm_campaign=readme_ru)

[Последний релиз](https://github.com/AmnesiaCode888/Zipply/releases/latest)

<details>
<summary>Предыдущие обновления</summary>

## Что нового в v0.2.2

- Сохранение предыдущих сообщений при сжатии длинных диалогов и правильное восстановление сжатой истории.
- Изображения не передаются как текст в запросе на резюмирование; при ошибке показывается её причина.

## Что нового в v0.2.1

- **Управление через Telegram.** Подключите бота в настройках, привяжите аккаунт и работайте с чатами и проектами Zipply удалённо.
- **Стабильность потоковых ответов.** Завершённый ответ сохраняется при обрыве соединения после признака завершения модели.

## Что нового в v0.2.0

- **Голосовой ввод.** Выберите язык и локальную модель. При включённой вычитке ИИ получает только расшифровку. Ctrl+Z возвращает исходный текст.
- **MCP и раздел плагинов.** Подключение и управление MCP-серверами прямо из интерфейса плагинов с поиском инструментов и политиками доверия.
- **Протокол Anthropic и пресеты API.** Нативная поддержка Anthropic API наряду с OpenRouter и OpenAI-compatible серверами, а также готовые пресеты подключения.
- **Контекст кода и векторизация.** Гибридный поиск (BM25 + векторный + AST-чанкинг) и память проекта для быстрой и экономичной работы с кодовой базой.
- **Встроенные просмотрщики файлов и чекпоинты.** Просмотр PDF, DOCX, PPTX, XLSX/CSV, ZIP-архивов, Jupyter-ноутбуков, аудио, SVG и SQLite прямо в приложении, а также чекпоинты рабочей папки и откат изменений.
- **Обновлённый интерфейс и настройки.** Переработанный лёгкий интерфейс на TypeScript + CSS, полноэкранные настройки с поиском, темы оформления, live steer, сетки вложений и баннер обновлений.

</details>

## Возможности

- **Чаты и модели.** Zipply подключается к Zipply Cloud, OpenRouter, Anthropic и совместимым с OpenAI серверам. В настройках доступны основная и быстрая модели, пресеты и формат API.
- **Работа с проектом.** Агент читает, ищет и правит файлы, запускает команды, запрашивает уточнения и учитывает выбранный режим доступа. Встроенный поиск использует Tavily при наличии ключа.
- **Панель рабочей папки.** Дерево файлов, предпросмотр, диагностика, сводка изменений и вкладки терминала.
- **Локальные данные.** Каждый чат хранится в отдельном файле. Журнал агента позволяет возобновить прерванный запуск, а ключи провайдеров хранятся через системный `safeStorage`.
- **Отложенные задачи и напоминания.** Попросите в чате «Через 30 минут напомни проверить сборку». Напоминание появится в этом чате напрямую. Если поручить агенту проверить сборку через 30 минут, он выполнит задачу в том же чате. Ожидающие задачи сохраняются локально, дожидаются открытия Zipply и свободного чата. Посмотреть или отменить их можно в исходном чате.
- **Звук в фоне.** Когда вы смотрите другой чат или окно Zipply не в фокусе, приложение проигрывает разные короткие сигналы для напоминаний и готовых ответов. Точное время напоминания видно в конце подтверждения.

---

## Скачивание

Готовые сборки для **Windows** (установщик `.exe` NSIS) и **Linux** (`.AppImage`, `.deb`, `.pkg.tar.zst`) доступны на официальных страницах:

* **Официальный сайт**: [zipply.my](https://zipply.my/ru?utm_source=github&utm_medium=referral&utm_campaign=readme_ru)
* **GitHub Releases**: [github.com/AmnesiaCode888/Zipply/releases](https://github.com/AmnesiaCode888/Zipply/releases)

> [!NOTE]
> Ранние сборки `v0.5.0-beta` из предыдущей кодовой базы отмечены как pre-release на странице [Релизов](https://github.com/AmnesiaCode888/Zipply/releases).

---

## Разработка и сборка

### Требования
* **Node.js** >= 18.0.0
* **npm** >= 9.0.0
* **Git**

### Быстрый старт
```bash
# Клонирование репозитория
git clone https://github.com/AmnesiaCode888/Zipply.git
cd Zipply

# Установка зависимостей и запуск в режиме разработки
npm install
npm run dev
```

### Сборка
```bash
npm run typecheck       # Проверка типов TypeScript (Node + Web)
npm run build           # Проверка типов и сборка Main, Preload и Renderer
npm run start           # Предпросмотр собранного Electron-приложения
```

### Тестирование
```bash
npm test                # Запуск unit- и интеграционных тестов
npm run test:e2e        # Сборка и запуск E2E-тестов (Playwright)
```

---

## Сообщество и контакты

* **Сайт**: [zipply.my](https://zipply.my/ru?utm_source=github&utm_medium=referral&utm_campaign=readme_ru)
* **Telegram**: [@zipplyai](https://t.me/zipplyai)
* **Email**: [support@zipply.my](mailto:support@zipply.my)

---

## Лицензия

Проект распространяется по лицензии **Business Source License 1.1 (BSL 1.1)** (см. [LICENSE](LICENSE)):
* **Некоммерческое и ознакомительное использование**: бесплатно для личных целей, обучения и тестирования.
* **Коммерческое использование**: применение в коммерческих организациях, продакшене или SaaS требует письменной коммерческой лицензии от автора (`support@zipply.my` / [@zipplyai](https://t.me/zipplyai)).
