import * as ort from 'onnxruntime-web'

export function resolveVoiceAssetUrl(relativePath: string): string {
  if (typeof window !== 'undefined' && window.location?.href) {
    return new URL(relativePath, window.location.href).href
  }
  return relativePath
}

export function configureOrtWasm(wasmPaths: string): void {
  ort.env.wasm.wasmPaths = wasmPaths
  ort.env.wasm.numThreads = 1
  ort.env.wasm.proxy = false
}

export async function releaseOrtSessions(
  ...sessions: Array<ort.InferenceSession | null | undefined>
): Promise<void> {
  await Promise.all(
    sessions.map((session) =>
      session && typeof (session as unknown as { release?: () => Promise<void> }).release === 'function'
        ? (session as unknown as { release: () => Promise<void> }).release().catch(() => {})
        : Promise.resolve()
    )
  )
}
