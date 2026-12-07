export const WAKE_WORD_SAMPLE_RATE = 16000
export const WAKE_WORD_CHUNK_SAMPLES = 1280

export function computeFrameRms(frame: Float32Array): number {
  if (frame.length === 0) return 0
  let sumSq = 0
  for (let i = 0; i < frame.length; i++) {
    const s = frame[i]
    sumSq += s * s
  }
  return Math.sqrt(sumSq / frame.length)
}

export function computeHighBandRms(frame: Float32Array): number {
  if (frame.length < 2) return 0
  let sumSq = 0
  for (let i = 1; i < frame.length; i++) {
    const diff = frame[i] - 0.97 * frame[i - 1]
    sumSq += diff * diff
  }
  return Math.sqrt(sumSq / (frame.length - 1))
}

export function computeZeroCrossingRate(frame: Float32Array): number {
  if (frame.length < 2) return 0
  let crossings = 0
  let prev = frame[0]
  for (let i = 1; i < frame.length; i++) {
    const cur = frame[i]
    if ((prev >= 0 && cur < 0) || (prev < 0 && cur >= 0)) crossings++
    prev = cur
  }
  return crossings / (frame.length - 1)
}

export function cosineSimilarity(a: ArrayLike<number>, b: ArrayLike<number>): number {
  const len = Math.min(a.length, b.length)
  if (len === 0) return 0
  let dot = 0
  let normA = 0
  let normB = 0
  for (let i = 0; i < len; i++) {
    const va = a[i]
    const vb = b[i]
    dot += va * vb
    normA += va * va
    normB += vb * vb
  }
  const denom = Math.sqrt(normA * normB)
  return denom > 1e-8 ? dot / denom : 0
}

export function normalizeAudioSliceForStt(
  frames: readonly Float32Array[],
  targetRms = 0.045,
  maxGain = 6.5
): Float32Array[] {
  if (frames.length === 0) return []
  let sumSq = 0
  let count = 0
  let peakAbs = 0
  for (const f of frames) {
    for (let i = 0; i < f.length; i++) {
      const s = f[i]
      const abs = Math.abs(s)
      if (abs > peakAbs) peakAbs = abs
      sumSq += s * s
      count++
    }
  }
  if (count === 0 || peakAbs < 1e-5) return frames.slice()
  const rms = Math.sqrt(sumSq / count)
  if (rms >= targetRms * 0.7) return frames.slice()
  const desiredGain = Math.min(maxGain, targetRms / Math.max(1e-4, rms))
  const clipSafeGain = Math.min(desiredGain, 0.92 / peakAbs)
  if (clipSafeGain <= 1.15) return frames.slice()
  return frames.map((f) => {
    const out = new Float32Array(f.length)
    for (let i = 0; i < f.length; i++) {
      out[i] = Math.max(-0.96, Math.min(0.96, f[i] * clipSafeGain))
    }
    return out
  })
}

export function isLikelyNonVoiceBurst(
  frame: Float32Array,
  rms: number,
  peakAbs: number,
  vadProb?: number
): boolean {
  const crestFactor = peakAbs / Math.max(1e-5, rms)
  if (crestFactor >= 7.2 && (vadProb === undefined || vadProb < 0.45)) {
    return true
  }
  if (vadProb !== undefined && vadProb < 0.28 && rms >= 0.025) {
    return true
  }
  if (vadProb !== undefined && vadProb < 0.22 && computeZeroCrossingRate(frame) >= 0.48 && rms >= 0.008) {
    return true
  }
  if (vadProb !== undefined && vadProb < 0.40 && rms >= 0.006 && frame.length >= 320) {
    const subLen = 160 // 10 ms @ 16 kHz
    let totalEnergy = 0
    let maxSubEnergy = 0
    for (let start = 0; start + subLen <= frame.length; start += subLen) {
      let subEnergy = 0
      for (let i = start; i < start + subLen; i++) {
        const s = frame[i]
        subEnergy += s * s
      }
      totalEnergy += subEnergy
      if (subEnergy > maxSubEnergy) maxSubEnergy = subEnergy
    }
    if (totalEnergy > 1e-8 && maxSubEnergy / totalEnergy >= 0.85) {
      return true
    }
  }
  return false
}
