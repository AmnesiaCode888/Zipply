import type { ZipplyAuthState } from '../../../shared/auth'

export const AUTH_STATE_CHANGED_EVENT = 'zipply:auth-state-changed'

const DEFAULT_BROWSER_STATE: ZipplyAuthState = {
  authMode: 'guest',
  sessionStatus: 'signed_out',
  profile: null,
  avatarVersion: 0,
  limits: null,
  history: null,
  models: [],
  modelsFetchedAt: null,
  lastError: null
}

interface AvatarCache {
  key: string
  url?: string
  loading?: Promise<string | null>
}
let avatarCache: AvatarCache | undefined
let ipcSubscribers = 0
let stopAuthEvents: (() => void) | undefined
let latestState: ZipplyAuthState | null = null
let signInAttempt = 0
let stateRevision = 0

export function isElectronAuthAvailable(): boolean {
  return typeof window !== 'undefined' && typeof window.api?.auth?.getState === 'function'
}

export function getCachedAuthState(): ZipplyAuthState {
  return latestState ?? { ...DEFAULT_BROWSER_STATE }
}

function publishState(state: ZipplyAuthState): ZipplyAuthState {
  stateRevision++
  latestState = state
  if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function' && typeof CustomEvent === 'function') {
    window.dispatchEvent(new CustomEvent(AUTH_STATE_CHANGED_EVENT, { detail: state }))
  }
  return state
}

export async function loadAuthState(): Promise<ZipplyAuthState> {
  if (!isElectronAuthAvailable()) return publishState({ ...DEFAULT_BROWSER_STATE })
  const before = stateRevision
  const state = await window.api!.auth!.getState()
  return before === stateRevision ? publishState(state) : getCachedAuthState()
}

export function subscribeAuthState(callback: (state: ZipplyAuthState) => void): () => void {
  const onWindowEvent = (event: Event): void => {
    const detail = (event as CustomEvent<ZipplyAuthState>).detail
    if (detail) callback(detail)
  }
  if (typeof window !== 'undefined') {
    window.addEventListener(AUTH_STATE_CHANGED_EVENT, onWindowEvent)
  }
  if (!stopAuthEvents && isElectronAuthAvailable() && window.api?.auth?.onStateChanged) {
    stopAuthEvents = window.api.auth.onStateChanged(publishState)
  }
  ipcSubscribers++
  let subscribed = true
  return () => {
    if (!subscribed) return
    subscribed = false
    if (--ipcSubscribers === 0) {
      stopAuthEvents?.()
      stopAuthEvents = undefined
    }
    if (typeof window !== 'undefined') {
      window.removeEventListener(AUTH_STATE_CHANGED_EVENT, onWindowEvent)
    }
  }
}

function avatarKey(state: ZipplyAuthState): string {
  if (!isElectronAuthAvailable() || state.authMode !== 'zipply' || state.sessionStatus !== 'authenticated' ||
      !state.profile?.id || !state.profile.avatarUrl) return ''
  return JSON.stringify([state.profile.id, state.avatarVersion, state.profile.avatarUrl])
}

export async function resolveAuthAvatarUrl(state: ZipplyAuthState): Promise<string | null> {
  const key = avatarKey(state)
  if (avatarCache?.key !== key) {
    if (avatarCache?.url) URL.revokeObjectURL(avatarCache.url)
    avatarCache = key ? { key } : undefined
  }
  const entry = avatarCache
  if (!entry) return null
  if (entry.url) return entry.url
  if (entry.loading) return entry.loading
  entry.loading = (async () => {
    const payload = await window.api!.auth!.getAvatar()
    if (entry !== avatarCache || !payload?.bytes?.length || payload.profileId !== state.profile?.id) return null
    entry.url = URL.createObjectURL(
      new Blob([new Uint8Array(payload.bytes)], { type: payload.mimeType || 'image/png' })
    )
    return entry.url
  })().catch(() => null).finally(() => { entry.loading = undefined })
  return entry.loading
}

/** Retain the bundled neutral image as a fallback, including while changing accounts. */
export function bindAuthAvatar(img: HTMLImageElement | null): (state: ZipplyAuthState) => void {
  if (!img) return () => {}
  const fallback = img.src
  let sequence = 0
  let key = ''
  const reset = (): void => {
    if (img.src !== fallback) img.src = fallback
  }
  img.addEventListener('error', reset)
  return state => {
    const current = ++sequence
    const nextKey = avatarKey(state)
    if (key !== nextKey) reset()
    key = nextKey
    void resolveAuthAvatarUrl(state).then(url => {
      if (current !== sequence) return
      if (!url) reset()
      else if (img.src !== url) img.src = url
    })
  }
}

async function resolveSignIn(run: () => Promise<ZipplyAuthState>): Promise<ZipplyAuthState> {
  const attempt = ++signInAttempt
  try {
    const result = await run()
    return attempt === signInAttempt ? publishState(result) : getCachedAuthState()
  } catch (error) {
    if (attempt !== signInAttempt) return getCachedAuthState()
    throw error
  }
}

export async function startZipplySignIn(): Promise<ZipplyAuthState> {
  if (!isElectronAuthAvailable()) return publishState({ ...DEFAULT_BROWSER_STATE })
  return resolveSignIn(() => window.api!.auth!.signIn())
}

export async function startZipplyDeviceSignIn(): Promise<ZipplyAuthState> {
  if (!isElectronAuthAvailable() || !window.api?.auth?.signInDevice) {
    return publishState({ ...DEFAULT_BROWSER_STATE })
  }
  return resolveSignIn(() => window.api!.auth!.signInDevice!())
}

export function cancelZipplySignIn(): void {
  if (!isElectronAuthAvailable()) return
  signInAttempt++
  window.api!.auth!.cancelSignIn()
}

export async function signOutZipply(): Promise<ZipplyAuthState> {
  signInAttempt++
  if (!isElectronAuthAvailable()) return publishState({ ...DEFAULT_BROWSER_STATE })
  return publishState(await window.api!.auth!.signOut())
}

export async function enterGuestMode(): Promise<ZipplyAuthState> {
  signInAttempt++
  if (!isElectronAuthAvailable()) return publishState({ ...DEFAULT_BROWSER_STATE })
  return publishState(await window.api!.auth!.enterGuestMode())
}

export async function refreshProfileAndLimits(): Promise<ZipplyAuthState> {
  if (!isElectronAuthAvailable()) return publishState({ ...DEFAULT_BROWSER_STATE })
  return publishState(await window.api!.auth!.refreshProfileAndLimits())
}

export async function refreshZipplyModels(): Promise<ZipplyAuthState> {
  if (!isElectronAuthAvailable()) return publishState({ ...DEFAULT_BROWSER_STATE })
  return publishState(await window.api!.auth!.refreshModels())
}

export async function openZipplySessionsWeb(): Promise<void> {
  if (!isElectronAuthAvailable()) return
  await window.api!.auth!.openSessionsWeb()
}
