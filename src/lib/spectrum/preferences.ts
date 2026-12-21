import type { WallpaperSpectrum } from '../ipc'
import { makeGradient } from './palette'
import type { SceneShape, SpectrumShape } from './audio'
import settings from '../../../electron/wallpaper/spectrum-presets.json'

export const palettes = Object.entries(settings.palettes).map(([label, colors]) => ({ label, colors }))
export const maxSensitivity = settings.maxSensitivity

export function spectrumDefaults(shape: SpectrumShape, enabled: boolean): WallpaperSpectrum {
  const scene = Object.hasOwn(settings.defaults, shape) ? settings.defaults[shape as SceneShape] : undefined
  return {
    shape, enabled,
    colorMode: scene ? 'gradient' : 'fixed',
    color: '#8bd5ff',
    x: scene?.x ?? 0.5,
    y: scene?.y ?? (shape === 'bars' ? 0.82 : 0.5),
    size: scene?.size ?? 0.37,
    sensitivity: 1,
    gradient: makeGradient(settings.palettes[(scene?.palette ?? '冰川') as keyof typeof settings.palettes]),
    auxiliaryEnabled: !!scene,
    auxiliaryStrength: 0.55,
    title: '',
    subtitle: ''
  }
}

export function spectrumDraft(saved: WallpaperSpectrum, enabled = saved.enabled): WallpaperSpectrum {
  const options = { ...spectrumDefaults(saved.shape, enabled), ...saved, enabled }
  options.gradient = { ...options.gradient, stops: options.gradient.stops.map(stop => ({ ...stop })) }
  return options
}
