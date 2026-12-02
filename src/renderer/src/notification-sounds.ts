import reminder from './assets/sounds/reminder.wav?url'
import replyReady from './assets/sounds/reply-ready.wav?url'
import type { NotificationSound } from '../../shared/notificationSounds'

const sources = { reminder, 'reply-ready': replyReady } satisfies Record<NotificationSound, string>
const sounds = Object.fromEntries(
  Object.entries(sources).map(([name, source]) => {
    const audio = new Audio(source)
    audio.preload = 'auto'
    audio.load()
    return [name, audio]
  })
) as Record<NotificationSound, HTMLAudioElement>
let playing: NotificationSound | undefined

for (const [name, audio] of Object.entries(sounds)) {
  const release = () => {
    if (playing === name) playing = undefined
  }
  audio.addEventListener('ended', release)
  audio.addEventListener('error', release)
}

window.api?.agent?.onNotificationSound?.(sound => {
  if (playing && (playing === 'reminder' || playing === sound)) return
  if (playing) sounds[playing].pause()
  const audio = sounds[sound]
  audio.currentTime = 0
  playing = sound
  void audio.play().catch(() => {
    if (playing === sound) playing = undefined
  })
})
