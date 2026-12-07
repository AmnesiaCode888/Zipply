import { setChatLiveStatus } from './services/chatStatusStore'
import { createDemoStages, type DemoAction } from './chat-demo-scenario'
import type { UserTurnPayloadOptions } from './chat-live'
import {
  appendChatEntry,
  bubble,
  createActionRow,
  createReplyStream,
  createStageView,
  createTime,
  createUserMessageView
} from './chat-timeline'

export interface SeedStage {
  complete: string
  actions: readonly DemoAction[]
  timestamp?: Date
}

export interface SeedTurn {
  userMessages: readonly string[]
  stages?: readonly SeedStage[]
  reply?: string
  replyTimestamp?: Date
}

const demoReply = 'Демо завершено. Разобрал путь сообщения от поля ввода до ленты и проверил, как раскрываются карточки. Подробности каждого этапа можно посмотреть в карточках выше.'
const [firstReplyWord, ...remainingReplyWords] = demoReply.match(/\s*\S+/gu) ?? [demoReply]

function wait(delayMs: number): Promise<void> {
  return new Promise(resolve => window.setTimeout(resolve, delayMs))
}

export function appendSeedTurn(list: Element, seed: SeedTurn): void {
  const turn = document.createElement('article')
  turn.className = 'chat-turn'
  turn.dataset.settled = ''
  for (const text of seed.userMessages) {
    appendChatEntry(turn, bubble(text, 'user'))
  }
  for (const stage of seed.stages ?? []) {
    const view = createStageView(stage.complete, 'done', stage.timestamp)
    for (const action of stage.actions) {
      view.actions.append(createActionRow(action, `icon-${action.tool}`).element)
    }
    view.counter.setCount(view.actions.childElementCount)
    view.entry = appendChatEntry(turn, view.stageItem, view.stamp)
  }
  if (seed.reply) {
    const reply = document.createElement('div')
    reply.className = 'chat-reply'
    const stamp = createTime(seed.replyTimestamp)
    reply.append(bubble(seed.reply, 'assistant'), stamp)
    appendChatEntry(turn, reply, stamp)
  }
  list.append(turn)
}

export function addDemoTurn(
  list: Element,
  text: string,
  sessionId: string,
  options?: UserTurnPayloadOptions
): {
  addToWork: (text: string, options?: UserTurnPayloadOptions) => boolean
  finished: Promise<void>
} {
  const turn = document.createElement('article')
  turn.className = 'chat-turn'
  appendChatEntry(turn, createUserMessageView(text, {
    attachments: options?.attachments,
    segments: options?.segments,
    folderPath: options?.folderPath,
    previewUrls: options?.previewUrls
  }))
  list.append(turn)
  setChatLiveStatus(sessionId, true, 'Работает…')
  let settled = false
  return {
    addToWork: (nextText, workOptions) => {
      if (settled) return false
      appendChatEntry(turn, createUserMessageView(nextText, {
        attachments: workOptions?.attachments,
        segments: workOptions?.segments,
        folderPath: workOptions?.folderPath ?? options?.folderPath,
        previewUrls: workOptions?.previewUrls
      }))
      return true
    },
    finished: playDemo(turn, sessionId).finally(() => {
      settled = true
      setChatLiveStatus(sessionId, false, 'Зипли отдыхает')
    })
  }
}

async function playDemo(turn: HTMLElement, sessionId: string): Promise<void> {
  let firstToolRow: ReturnType<typeof createActionRow> | undefined = createActionRow({ label: 'Думаю' }, 'icon-thinking')

  for (const stage of createDemoStages()) {
    const view = createStageView(stage.active, 'working')
    if (firstToolRow) view.actions.append(firstToolRow.element)
    view.entry = appendChatEntry(turn, view.stageItem, view.stamp)

    for (const action of stage.actions) {
      await wait(action.delayMs)
      const iconClass = `icon-${action.tool}`
      if (firstToolRow) {
        await firstToolRow.rewrite(action, iconClass)
        firstToolRow = undefined
        view.message.setIcon(iconClass)
        view.counter.setCount(view.actions.childElementCount)
      } else {
        view.addAction(action, iconClass)
      }
    }

    await wait(stage.handoffDelayMs)
    await view.rewrite(stage.complete, 'done', new Date())
  }

  setChatLiveStatus(sessionId, true, 'Печатает…')
  const stream = createReplyStream(turn, firstReplyWord)
  try {
    for (const word of remainingReplyWords) {
      await wait(45 + Math.floor(Math.random() * 35))
      stream.appendToken(word)
    }
  } finally {
    stream.finish()
  }
}
