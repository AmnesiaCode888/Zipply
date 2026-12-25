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

let cachedBlobUrl: string | null = null
let cachedAvatarVersion = -1
let avatarLoadPromise: Promise<string | null> | null = null
let latestState: ZipplyAuthState | null = null

export function isElectronAuthAvailable(): boolean {
  return typeof window !== 'undefined' && typeof window.api?.auth?.getState === 'function'
}

export function getCachedAuthState(): ZipplyAuthState {
  return latestState ?? { ...DEFAULT_BROWSER_STATE }
}

function publishState(state: ZipplyAuthState): ZipplyAuthState {
  latestState = state
  if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function' && typeof CustomEvent === 'function') {
    window.dispatchEvent(new CustomEvent(AUTH_STATE_CHANGED_EVENT, { detail: state }))
  }
  return state
}

export async function loadAuthState(): Promise<ZipplyAuthState> {
  if (!isElectronAuthAvailable()) return publishState({ ...DEFAULT_BROWSER_STATE })
  const state = await window.api!.auth!.getState()
  return publishState(state)
}

export function subscribeAuthState(callback: (state: ZipplyAuthState) => void): () => void {
  const onWindowEvent = (event: Event): void => {
    const detail = (event as CustomEvent<ZipplyAuthState>).detail
    if (detail) callback(detail)
  }
  if (typeof window !== 'undefined') {
    window.addEventListener(AUTH_STATE_CHANGED_EVENT, onWindowEvent)
  }
  const unsubIpc = isElectronAuthAvailable() && window.api?.auth?.onStateChanged
    ? window.api.auth.onStateChanged(state => {
        publishState(state)
      })
    : () => {}

  return () => {
    unsubIpc()
    if (typeof window !== 'undefined') {
      window.removeEventListener(AUTH_STATE_CHANGED_EVENT, onWindowEvent)
    }
  }
}

export async function resolveAuthAvatarUrl(state: ZipplyAuthState): Promise<string | null> {
  if (!isElectronAuthAvailable() || state.sessionStatus !== 'authenticated') {
    if (cachedBlobUrl) {
      URL.revokeObjectURL(cachedBlobUrl)
      cachedBlobUrl = null
    }
    cachedAvatarVersion = -1
    avatarLoadPromise = null
    return null
  }
  if (cachedBlobUrl && cachedAvatarVersion === state.avatarVersion) {
    return cachedBlobUrl
  }
  if (avatarLoadPromise && cachedAvatarVersion === state.avatarVersion) {
    return avatarLoadPromise
  }
  const targetVersion = state.avatarVersion
  cachedAvatarVersion = targetVersion
  avatarLoadPromise = (async () => {
    const payload = await window.api!.auth!.getAvatar()
    if (!payload?.bytes?.length) {
      if (cachedBlobUrl) {
        URL.revokeObjectURL(cachedBlobUrl)
        cachedBlobUrl = null
      }
      cachedAvatarVersion = targetVersion
      return null
    }
    const nextUrl = URL.createObjectURL(
      new Blob([new Uint8Array(payload.bytes)], { type: payload.mimeType || 'image/png' })
    )
    if (cachedBlobUrl && cachedBlobUrl !== nextUrl) {
      URL.revokeObjectURL(cachedBlobUrl)
    }
    cachedBlobUrl = nextUrl
    cachedAvatarVersion = targetVersion
    return cachedBlobUrl
  })().finally(() => {
    avatarLoadPromise = null
  })
  return avatarLoadPromise
}

export async function startZipplySignIn(): Promise<ZipplyAuthState> {
  if (!isElectronAuthAvailable()) return publishState({ ...DEFAULT_BROWSER_STATE })
  return publishState(await window.api!.auth!.signIn())
}

export async function startZipplyDeviceSignIn(): Promise<ZipplyAuthState> {
  if (!isElectronAuthAvailable() || !window.api?.auth?.signInDevice) {
    return publishState({ ...DEFAULT_BROWSER_STATE })
  }
  return publishState(await window.api.auth.signInDevice())
}

export function cancelZipplySignIn(): void {
  if (!isElectronAuthAvailable()) return
  window.api!.auth!.cancelSignIn()
}

export async function signOutZipply(): Promise<ZipplyAuthState> {
  if (!isElectronAuthAvailable()) return publishState({ ...DEFAULT_BROWSER_STATE })
  return publishState(await window.api!.auth!.signOut())
}

export async function enterGuestMode(): Promise<ZipplyAuthState> {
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
