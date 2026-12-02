import type { SeedTurn } from './chat-demo'

export interface DemoSeedChat {
  id: string
  title: string
  turns: readonly SeedTurn[]
}

function minutesAgo(now: Date, minutes: number): Date {
  return new Date(now.getTime() - minutes * 60_000)
}

export function createDemoSeedChats(now = new Date()): DemoSeedChat[] {
  return [
    {
      id: 'seed-tabs',
      title: 'Подсветка вкладок и крестик',
      turns: [
        {
          userMessages: ['Поправь подсветку вкладок в правой панели и сделай аккуратную кнопку закрытия'],
          stages: [
            {
              complete: 'Обновил форму капсул, контраст состояний и кнопку закрытия вкладок.',
              timestamp: minutesAgo(now, 48),
              actions: [
                { tool: 'document', label: 'Сверил правила интерфейса', target: 'DESIGN.md' },
                { tool: 'palette', label: 'Выровнял подсветку вкладок', target: 'workspace-panel.css' },
                { tool: 'code', label: 'Уточнил фокус при кликах', target: 'workspace-tabs.ts' }
              ]
            }
          ],
          reply: 'Перевёл вкладки на мягкие капсулы с отступом 4 px, выровнял подсветку выбранных и невыбранных состояний и сделал круглую кнопку закрытия 20×20 px.',
          replyTimestamp: minutesAgo(now, 47)
        }
      ]
    },
    {
      id: 'seed-sidebar',
      title: 'Тёмный фон списка чатов',
      turns: [
        {
          userMessages: ['Сделай глубокий фон у левой панели чатов и убери лишнее выделение, когда панель закрыта'],
          stages: [
            {
              complete: 'Выровнял оттенок панели чатов и состояние кнопки раздела.',
              timestamp: minutesAgo(now, 31),
              actions: [
                { tool: 'palette', label: 'Настроил фон панели', target: 'sidebar.css' },
                { tool: 'edit', label: 'Убрал рамку у «Новый чат»', target: 'sidebar.css' },
                { tool: 'test', label: 'Добавил проверку панели', target: 'demo-renderer.test.cjs' }
              ]
            }
          ],
          reply: 'Панель чатов теперь использует глубокий #171717, как правые карточки, а иконка папки подсвечивается только при раскрытом списке.',
          replyTimestamp: minutesAgo(now, 30)
        }
      ]
    },
    {
      id: 'seed-stages',
      title: 'Анимация карточек этапов',
      turns: [
        {
          userMessages: ['Проверь, как раскрывается список действий и считается счётчик инструментов'],
          stages: [
            {
              complete: 'Проверил переходы карточки этапа, счётчик и группировку времени.',
              timestamp: minutesAgo(now, 19),
              actions: [
                { tool: 'code', label: 'Просмотрел смену сообщений', target: 'activity-message.ts' },
                { tool: 'code', label: 'Проверил прокрутку счётчика', target: 'activity-counter.ts' },
                { tool: 'search', label: 'Сверил тайминги раскрытия', target: 'chat.css' },
                { tool: 'complete', label: 'Подтвердил группировку минут', target: 'chat-demo.ts' }
              ]
            }
          ],
          reply: 'Список действий раскрывается за 170 мс, цифры счётчика плавно прокручиваются вверх, а после завершения этапа в шапке остаётся только итоговый текст.',
          replyTimestamp: minutesAgo(now, 18)
        }
      ]
    },
    {
      id: 'seed-narrow',
      title: 'Проверка узкого окна',
      turns: [
        {
          userMessages: ['Глянь, не ломается ли раскладка при ширине 400 px'],
          stages: [
            {
              complete: 'Проверил адаптивную сетку шапки и ограничения ширины панелей.',
              timestamp: minutesAgo(now, 8),
              actions: [
                { tool: 'layout', label: 'Проверил перенос пути проекта', target: 'window.css' },
                { tool: 'preview', label: 'Прогнал узкий вьюпорт', target: 'panel-resize.ts' }
              ]
            }
          ],
          reply: 'На узком окне путь проекта переходит на вторую строку, вкладки переносятся под кнопки окна, а левая панель открывается поверх чата.',
          replyTimestamp: minutesAgo(now, 7)
        }
      ]
    }
  ]
}
