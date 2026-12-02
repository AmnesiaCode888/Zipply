type DemoTool =
  | 'folder' | 'document' | 'search' | 'settings' | 'branch' | 'plan'
  | 'code' | 'link' | 'data' | 'asset' | 'edit' | 'palette' | 'patch' | 'diff' | 'format'
  | 'preview' | 'layout' | 'keyboard' | 'image' | 'chart'
  | 'terminal' | 'types' | 'lint' | 'test' | 'build' | 'log' | 'complete'

export interface DemoAction {
  tool: DemoTool
  label: string
  target?: string
}

interface StageExample {
  active: string
  complete: string
  count: readonly [number, number]
  actions: readonly DemoAction[]
  optional?: boolean
}

interface DemoStage {
  active: string
  complete: string
  actions: Array<DemoAction & { delayMs: number }>
  handoffDelayMs: number
}

const stageExamples: readonly StageExample[] = [
  {
    active: 'Начну со структуры проекта. Посмотрю, где собирается окно и какие правила есть у интерфейса.',
    complete: 'Нашёл, откуда собирается окно.',
    count: [4, 6],
    actions: [
      { tool: 'folder', label: 'Открыл рабочую папку', target: 'src/renderer' },
      { tool: 'document', label: 'Прочитал инструкции', target: 'AGENTS.md' },
      { tool: 'document', label: 'Сверил правила интерфейса', target: 'DESIGN.md' },
      { tool: 'search', label: 'Нашёл файлы переписки' },
      { tool: 'settings', label: 'Посмотрел настройки сборки', target: 'electron.vite.config.ts' },
      { tool: 'branch', label: 'Проверил состояние Git' },
      { tool: 'plan', label: 'Наметил план работы' }
    ]
  },
  {
    active: 'Прослежу, как текст из поля ввода попадает в переписку.',
    complete: 'Проследил путь сообщения от формы до ленты. Теперь понятно, где обновлять карточку этапа, где менять список действий и как удерживать прокрутку у конца переписки.',
    count: [3, 5],
    actions: [
      { tool: 'code', label: 'Открыл логику переписки', target: 'chat-demo.ts' },
      { tool: 'link', label: 'Проследил связь формы и ленты', target: 'composer.ts' },
      { tool: 'search', label: 'Нашёл правила появления', target: 'chat.css' },
      { tool: 'data', label: 'Проверил формат событий этапа' },
      { tool: 'branch', label: 'Посмотрел историю правок' },
      { tool: 'asset', label: 'Проверил набор иконок', target: 'openai-icons' },
      { tool: 'code', label: 'Сверил разметку окна', target: 'index.html' }
    ]
  },
  {
    active: 'Перехожу к карточкам. Подготовлю изменения в тексте, иконках и движении списка.',
    complete: 'Подготовил правки для карточек и переписки.',
    count: [4, 6],
    actions: [
      { tool: 'edit', label: 'Обновил разметку карточек' },
      { tool: 'palette', label: 'Подстроил скорость анимации', target: 'chat.css' },
      { tool: 'patch', label: 'Применил правки к списку действий' },
      { tool: 'code', label: 'Уточнил обработку прокрутки' },
      { tool: 'asset', label: 'Подобрал иконки инструментов' },
      { tool: 'format', label: 'Выровнял форматирование' },
      { tool: 'diff', label: 'Просмотрел изменения по строкам' }
    ]
  },
  {
    active: 'Открываю предпросмотр. Посмотрю, как выглядит карточка при раскрытии.',
    complete: 'Посмотрел, как обновлённая карточка ведёт себя в предпросмотре.',
    count: [3, 4],
    optional: true,
    actions: [
      { tool: 'preview', label: 'Открыл предпросмотр', target: 'Electron' },
      { tool: 'layout', label: 'Посмотрел вид в узком окне' },
      { tool: 'keyboard', label: 'Открыл карточку с клавиатуры' },
      { tool: 'image', label: 'Сделал снимок раскрытой карточки' },
      { tool: 'chart', label: 'Проверил плавность по кадрам' }
    ]
  },
  {
    active: 'Проверю изменения перед итоговым сообщением.',
    complete: 'Закончил проверки и сверил результаты по изменённым частям проекта.',
    count: [4, 6],
    actions: [
      { tool: 'terminal', label: 'Проверил локальное окружение' },
      { tool: 'types', label: 'Сверил типы', target: 'TypeScript' },
      { tool: 'lint', label: 'Проверил стиль кода' },
      { tool: 'test', label: 'Прогнал проверки чата' },
      { tool: 'build', label: 'Собрал приложение', target: 'Electron' },
      { tool: 'log', label: 'Посмотрел вывод сборки' },
      { tool: 'complete', label: 'Сверил результаты проверок' }
    ]
  },
  {
    active: 'Собираю итог. Коротко опишу, что менялось и что удалось проверить.',
    complete: 'Подготовил итог работы.',
    count: [2, 3],
    optional: true,
    actions: [
      { tool: 'diff', label: 'Сверил итоговый список правок' },
      { tool: 'document', label: 'Собрал список затронутых файлов' },
      { tool: 'log', label: 'Просмотрел журнал выполнения' },
      { tool: 'plan', label: 'Сверил выполненные пункты плана' },
      { tool: 'edit', label: 'Составил короткое резюме' }
    ]
  }
]

function randomInt(min: number, max: number): number {
  return min + Math.floor(Math.random() * (max - min + 1))
}

export function createDemoStages(): DemoStage[] {
  return stageExamples
    .filter(stage => !stage.optional || Math.random() < 0.5)
    .map(({ active, complete, count, actions }) => {
      const selected = [...actions]
      const actionCount = randomInt(...count)

      // Sample without duplicates and keep the order of the work.
      while (selected.length > actionCount) {
        selected.splice(randomInt(0, selected.length - 1), 1)
      }

      return {
        active,
        complete,
        actions: selected.map(action => ({ ...action, delayMs: randomInt(3_000, 10_000) })),
        handoffDelayMs: randomInt(180, 320)
      }
    })
}
