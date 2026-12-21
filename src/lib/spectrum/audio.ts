export type SceneShape = 'cover-wave' | 'neon-ring' | 'point-halo' | 'edge-spectrum' | 'record-ring'
export type SpectrumShape = 'bars' | 'circle' | 'mirror' | 'ripples' | 'terrain' | 'kaleidoscope' | SceneShape
export function needsWaveform(shape: SpectrumShape) {
  return shape === 'kaleidoscope' || shape === 'cover-wave'
}
export interface SpectrumAudio {
  bands: number[]
  waveform?: string | null
  waveformPeak?: number
  generation: number
  accent?: string
}

export const silence: SpectrumAudio = { bands: Array<number>(32).fill(0), generation: -1 }
export const spectrumFrameInterval = 28
const spectrumAudioTimeout = 180

export function createLiveSpectrumInput() {
  let latest = silence
  let receivedAt = -Infinity
  let peaks: number[] | undefined

  return {
    push(frame: SpectrumAudio, now: number) {
      if (!peaks || frame.generation !== latest.generation || now - receivedAt >= spectrumAudioTimeout) {
        peaks = frame.bands.slice()
      } else {
        for (let i = 0; i < peaks.length; i++) peaks[i] = Math.max(peaks[i], frame.bands[i])
      }
      latest = frame
      receivedAt = now
    },
    read(now: number): SpectrumAudio {
      const bands = peaks
      peaks = undefined
      if (now - receivedAt >= spectrumAudioTimeout) return { ...silence, generation: latest.generation, accent: latest.accent }
      return bands ? { ...latest, bands } : latest
    },
    reset() {
      peaks = undefined
      latest = silence
      receivedAt = -Infinity
    }
  }
}

export function responseLevel(value: number, sensitivity: number) {
  const amplified = value * sensitivity
  const mix = Math.min(1, Math.max(0, sensitivity - 1))
  if (amplified <= 0.7 || !mix) return Math.min(1, amplified)
  const compressed = 1 - 0.345 / (1.15 + amplified - 0.7)
  return Math.min(1, amplified) * (1 - mix) + compressed * mix
}

export function motionRange(sensitivity: number) {
  return 1 + Math.log2(Math.max(1, sensitivity)) * 0.25
}

// Eight-second repeatable preview: isolated kicks, bass sustain, voice-like
// harmonics, high notes, then a short arrangement with all three.
export function sampleAudio(seconds: number, stereo = false): SpectrumAudio {
  const loop = seconds % 8
  const kickAge = loop % 0.56
  const kick = loop < 2.25 || loop > 6.1 ? Math.exp(-kickAge * 14) : 0
  const bass = loop >= 2.25 && loop < 3.3 ? 0.58 : kick
  const voice = loop >= 3.3 && loop < 4.8 || loop > 6 ? (0.6 + 0.4 * Math.sin(loop * 14)) : 0
  const highs = loop >= 4.8 && loop < 6.1 || loop > 6.1 ? Math.exp(-(loop % 0.19) * 23) : 0
  const bands = silence.bands.map((_, index) => Math.min(1,
    bass * Math.exp(-index * 0.38) +
    voice * (0.62 * Math.exp(-((index - 13) ** 2) / 25) + 0.25 * Math.exp(-((index - 18) ** 2) / 8)) +
    highs * 0.72 * Math.exp(-((index - 25) ** 2) / 22)))
  if (!stereo) return { bands, generation: 0 }
  let wave = ''
  for (let channel = 0; channel < 2; channel++) {
    for (let i = 0; i < 1024; i++) {
      const t = seconds + (i - 1024) / 48000
      const sample = bass * 0.48 * Math.sin(t * 2 * Math.PI * 68 + channel * 0.21)
        + voice * 0.24 * Math.sin(t * 2 * Math.PI * 405 + channel * 0.35)
        + highs * 0.12 * Math.sin(t * 2 * Math.PI * 3100 + channel * 0.54)
      wave += String.fromCharCode(Math.round(128 + sample * 127))
    }
  }
  return { bands, waveform: btoa(wave), generation: 0 }
}
