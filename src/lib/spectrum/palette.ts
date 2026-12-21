import { rgb } from './gl'

export interface SpectrumGradient {
  stops: { offset: number; color: string }[]
  direction: 'horizontal' | 'vertical'
  angle: number
}

export function makeGradient(colors: string[]): SpectrumGradient {
  return {
    stops: colors.map((color, i) => ({ offset: i / (colors.length - 1), color })),
    direction: 'horizontal',
    angle: 0
  }
}

export function isRadial(shape: string) {
  return ['circle', 'ripples', 'neon-ring', 'point-halo', 'record-ring'].includes(shape)
}

export function gradientPaint(ctx: CanvasRenderingContext2D, color: string, gradient: SpectrumGradient | undefined,
  x: number, y: number, width: number, height: number, radial = false) {
  if (!gradient) return color
  const g = radial ? ctx.createConicGradient((gradient.angle / 180 - 0.5) * Math.PI, x, y) :
    gradient.direction === 'vertical' ? ctx.createLinearGradient(x, y - height / 2, x, y + height / 2) :
      ctx.createLinearGradient(x - width / 2, y, x + width / 2, y)
  for (const stop of gradient.stops) g.addColorStop(stop.offset, stop.color)
  return g
}

export function paletteSampler(color: string, gradient?: SpectrumGradient) {
  if (!gradient) return () => color
  const stops = gradient.stops.map(stop => ({ ...stop, rgb: rgb(stop.color) }))
  return (value: number) => {
    const index = stops.findIndex(stop => stop.offset >= value)
    if (index < 0) return stops[stops.length - 1].color
    if (index === 0) return stops[0].color
    const a = stops[index - 1], b = stops[index]
    const mix = (value - a.offset) / Math.max(0.00001, b.offset - a.offset)
    const channels = a.rgb.map((start, i) => Math.round((start + (b.rgb[i] - start) * mix) * 255))
    return `rgb(${channels.join(',')})`
  }
}

// Shared color-stop interpolation for the GPU presets.
export const paletteShader = `
uniform vec3 color;
uniform vec4 stops[5];
uniform int stopCount;
uniform bool verticalPalette;
vec3 spectrumColor(vec2 uv) {
  if (stopCount == 0) return color;
  float t = verticalPalette ? 1.0 - uv.y : uv.x;
  vec4 a = stops[0];
  if (t <= a.w) return a.rgb;
  for (int i = 1; i < 5; ++i) {
    if (i >= stopCount) break;
    vec4 b = stops[i];
    if (t <= b.w) return mix(a.rgb, b.rgb, (t - a.w) / max(0.00001, b.w - a.w));
    a = b;
  }
  return a.rgb;
}`

export function gpuPalette(gl: WebGL2RenderingContext, program: WebGLProgram) {
  const tint = gl.getUniformLocation(program, 'color')
  const count = gl.getUniformLocation(program, 'stopCount')
  const colors = gl.getUniformLocation(program, 'stops[0]')
  const vertical = gl.getUniformLocation(program, 'verticalPalette')
  return (color: string, gradient?: SpectrumGradient) => {
    gl.uniform3fv(tint, rgb(color))
    gl.uniform1i(count, gradient?.stops.length ?? 0)
    gl.uniform1i(vertical, Number(gradient?.direction === 'vertical'))
    if (gradient) gl.uniform4fv(colors, gradient.stops.flatMap(stop => [...rgb(stop.color), stop.offset]))
  }
}
