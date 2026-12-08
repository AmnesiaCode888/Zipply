/**
 * Telegram Bot API custom emoji IDs used on InlineKeyboardButton.icon_custom_emoji_id.
 * TelegramBotClient automatically strips icon_custom_emoji_id if the bot lacks custom-emoji privileges,
 * preserving button colors (`style: 'primary' | 'success' | 'danger'`).
 */
export const TELEGRAM_BUTTON_ICONS = {
  projects: '5357315181649076022',
  chats: '5443038326535759644',
  newChat: '5397916757333654639',
  newProject: '5397916757333654639',
  status: '5231200819986047254',
  toolkit: '5361837567463139072',
  stop: '5465226866321268133',
  approve: '5206607081334906820',
  reject: '5210952531676504517',
  trust: '5357315181649076022',
  back: '5258236805890710909',
  active: '5206607081334906820'
} as const
